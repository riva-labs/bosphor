import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ethers } from 'ethers';
import { Interval } from '@nestjs/schedule';
import { EvmService } from '../chain/evm/evm.service';
import { SuiService, SuiLzEvent } from '../chain/sui/sui.service';
import { SuiCheckpointService } from '../chain/sui/sui-checkpoint.service';
import { SuiLzService } from '../chain/sui/sui-lz.service';
import { WALRUS_MIN_EPOCHS } from '../walrus/store-epochs';
import { SolanaService } from '../chain/solana/solana.service';
import { WalrusService, WalrusUnavailableError } from '../walrus/walrus.service';
import { WalTopUpService } from '../walrus/wal-topup.service';
import { MetricsService } from '../metrics/metrics.service';
import { IntentLifecycleStore } from '../lifecycle/intent-lifecycle.store';
import { IntentCommitment } from '../lifecycle/intent-lifecycle.types';
import { HopDetails, IntentHop } from '../lifecycle/intent-lifecycle.types';
import { ErrorReporter } from '../observability/error-reporter';
import { StagedIntentStore } from '../staged/staged-intent.store';
import { StagedIntentRow } from '../staged/staged-intent.types';
import { IntentIngest } from '../ingest/intent-ingest.service';
import { blobIdMatches, fieldToWalrusBlobId, walrusBlobIdToField } from '../common/walrus-blob-id';
import { BYTES_RECOVERY_INTERVAL_MS, CLAIM_INTERVAL_MS } from '../common/constants';
import { StoreQueueWaker } from '../common/store-queue-waker';
import { IoClock } from './io-clock';
import { classifyFundingFault } from './funding-fault';
import { BreakEvenGuardService } from '../settlement/break-even-guard.service';
import { SettlementReconciler } from '../settlement/settlement-reconciler.service';
import { EscrowReader, ESCROW_READER } from '../settlement/escrow-reader';
import { BreakEvenDecision } from '../pricing/break-even-guard';
// ALREADY_RECORDED: marker stored in store_digest when execute_store aborts with
// EIntentAlreadyExecuted (a prior attempt recorded this intent on Sui). It lets a
// retry skip the re-record without a real digest, and keeps the column non-null
// so the idempotency guard fires. Shared with the ops ledger, which maps it to a
// null digest.
import { ALREADY_RECORDED, StorageOpLedger } from '../ledger/storage-op-ledger.service';

/**
 * Drives the durable store queue.
 *
 *   Sui IntentReceived (checkpoint)  ->  staged_intent.markReceived()
 *   POST /blob (ingest)              ->  staged_intent.upsertBytes()
 *   this loop (@CLAIM_INTERVAL_MS)   ->  drainDue() -> store() each ready row
 *
 * Single-writer is enforced by the store, not by deployment discipline:
 * drainDue() atomically claims the rows it returns (claimed_by + lease,
 * FOR UPDATE SKIP LOCKED), so concurrent relayer processes get disjoint rows
 * and this loop only ever sees rows leased to this process. `inProcess` stays
 * as an in-memory fast path so the loop never double-starts the same intent
 * within this process, but it is no longer the correctness boundary.
 *
 * store() is per-step idempotent: the persisted walrus_object_id / store_digest
 * make a crash or retry re-run only the unfinished steps, so a slow or restarted
 * store never re-uploads (no double WAL spend) or re-records. Bytes are freed
 * once the blob is safe on Walrus and recorded on Sui.
 *
 * Durable-only: without DATABASE_URL the queue is disabled (staged is null) and
 * this loop is inert; the relayer needs Postgres to process intents.
 */
@Injectable()
export class IntentProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IntentProcessor.name);
  /** Intents being stored right now in this process (double-start guard). */
  private readonly inProcess = new Set<string>();
  private readonly evmDstEid: number;
  private readonly solanaSrcEid: number;
  private readonly storeConcurrency: number;
  private readonly batchSize: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly walrusOutageBackoffMs: number;
  private readonly maxStoreAttempts: number;
  private readonly returnMaxAttempts: number;
  private readonly attemptTimeoutMs: number;
  private readonly shutdownDrainMs: number;
  private readonly bytesRecoveryGraceMs: number;
  private readonly bytesRecoveryBackoffMs: number;
  private recovering = false;
  private stopped = false;
  // Epoch ms when the current tick started, or null when idle. A timestamp, not
  // a boolean, so a tick that hangs forever (a zombie query holding a pool
  // connection) cannot wedge the loop permanently: once it has been in flight
  // longer than the watchdog, the next tick proceeds anyway. This is safe
  // because drainDue claims rows under a DB lease (claimed_by + FOR UPDATE SKIP
  // LOCKED) and inProcess guards the same-process set, so overlapping ticks get
  // disjoint rows and never double-store.
  private tickStartedAt: number | null = null;
  private readonly tickWatchdogMs: number;
  // Coalesces event-driven wakes so a burst triggers at most one extra drain.
  private wakePending = false;
  private unsubscribeWake: (() => void) | null = null;
  // Never-lose-money gate config.
  private readonly breakEvenEnabled: boolean;
  private readonly guardReturnLzFeeMist: bigint;
  private readonly guardSuiGasMist: bigint;

  constructor(
    private readonly evm: EvmService,
    private readonly sui: SuiService,
    private readonly suiCheckpoint: SuiCheckpointService,
    private readonly suiLz: SuiLzService,
    private readonly solana: SolanaService,
    private readonly walrus: WalrusService,
    private readonly walTopUp: WalTopUpService,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly lifecycle: IntentLifecycleStore,
    private readonly errorReporter: ErrorReporter,
    // The durable queue. Null without DATABASE_URL; the loop then stays inert.
    // Explicit @Inject because the `| null` union erases DI type metadata.
    @Optional() @Inject(StagedIntentStore) private readonly staged: StagedIntentStore | null = null,
    @Optional() @Inject(IntentIngest) private readonly ingest: IntentIngest | null = null,
    // Event-driven wake for the store queue. Optional: without it the fixed poll
    // still drains the queue, so behaviour degrades to polling, never breaks.
    @Optional() @Inject(StoreQueueWaker) private readonly waker: StoreQueueWaker | null = null,
    // Never-lose-money gate + P&L. All optional and gated by BREAK_EVEN_GUARD_ENABLED;
    // inert until the escrow contracts are live (#395), so the current flow is
    // unchanged when they are absent or the escrow reader returns null.
    @Optional()
    @Inject(BreakEvenGuardService)
    private readonly breakEven: BreakEvenGuardService | null = null,
    @Optional()
    @Inject(SettlementReconciler)
    private readonly reconciler: SettlementReconciler | null = null,
    @Optional() @Inject(ESCROW_READER) private readonly escrowReader: EscrowReader | null = null,
    // Durable ops ledger writer. Optional: without it (no DATABASE_URL, tests)
    // the store pipeline runs unchanged, it just records no KPI evidence.
    @Optional() @Inject(StorageOpLedger) private readonly ledger: StorageOpLedger | null = null,
  ) {
    this.evmDstEid = this.config.getOrThrow<number>('EVM_DST_EID');
    // Network-preset values: always set by the config schema (see
    // config/network-presets.ts), so there is no code-level testnet fallback.
    this.solanaSrcEid = this.config.getOrThrow<number>('SOLANA_SRC_EID');
    this.storeConcurrency = this.config.get<number>('STORE_CONCURRENCY') ?? 4;
    this.batchSize = this.config.get<number>('STORE_BATCH_SIZE') ?? 20;
    this.backoffBaseMs = this.config.get<number>('STORE_BACKOFF_BASE_MS') ?? 2000;
    this.backoffCapMs = this.config.get<number>('STORE_BACKOFF_CAP_MS') ?? 300000;
    this.maxStoreAttempts = this.config.get<number>('MAX_STORE_ATTEMPTS') ?? 8;
    this.walrusOutageBackoffMs = this.config.get<number>('STORE_WALRUS_OUTAGE_BACKOFF_MS') ?? 60000;
    this.returnMaxAttempts = this.config.get<number>('RETURN_MAX_ATTEMPTS') ?? 20;
    this.attemptTimeoutMs = this.config.get<number>('STORE_ATTEMPT_TIMEOUT_MS') ?? 120000;
    // A tick is presumed hung once it exceeds one full store attempt plus a
    // margin; after that the next tick is allowed to proceed so the loop
    // self-heals from a wedged (never-resolving) await.
    this.tickWatchdogMs = this.attemptTimeoutMs * 2;
    this.shutdownDrainMs = this.config.get<number>('SHUTDOWN_DRAIN_MS') ?? 30000;
    // Give the client's normal blob delivery a head start before self-healing.
    this.bytesRecoveryGraceMs = this.config.get<number>('BYTES_RECOVERY_GRACE_MS') ?? 45000;
    this.bytesRecoveryBackoffMs = this.config.get<number>('BYTES_RECOVERY_BACKOFF_MS') ?? 60000;
    // Never-lose-money gate. Off by default on testnet, on by default on mainnet
    // (NETWORK preset). The return-leg + Sui-gas cost used for the live
    // break-even recompute mirror the QuoteService estimates.
    this.breakEvenEnabled = this.config.getOrThrow<string>('BREAK_EVEN_GUARD_ENABLED') === 'true';
    this.guardReturnLzFeeMist = BigInt(this.config.getOrThrow<string>('QUOTE_RETURN_LZ_FEE_MIST'));
    this.guardSuiGasMist = BigInt(this.config.get<string>('QUOTE_SUI_GAS_MIST', '30000000'));
  }

  async onModuleInit(): Promise<void> {
    // Bootstrap probe with transient retry: an RPC blip here must not reject,
    // because a rejection escaping onModuleInit kills the process.
    const block = await this.evm.bootstrapBlockNumber();
    this.logger.log(`EVM connected at block ${block}`);
    this.logger.log(`Sui relayer: ${this.sui.getAddress()}`);
    this.logger.log(`LZ package: ${this.sui.getLzPackageId() || '(not configured)'}`);

    if (!this.staged) {
      this.logger.warn(
        'Durable store queue disabled (DATABASE_URL not set) - intents will NOT be processed',
      );
    } else {
      this.logger.log('Fulfilling intents from the durable store queue (staged_intent)');
    }

    // Drain promptly when a producer (ingest or receive) signals new ready work,
    // instead of waiting out the poll interval. The poll remains the backstop.
    if (this.waker) this.unsubscribeWake = this.waker.onWake(() => this.scheduleWake());

    // Register the checkpoint callback before streaming so backfill events are
    // not dropped. The callback only durably records the event; storage is done
    // by the claim loop.
    this.suiCheckpoint.setOnEventCallback((event) => this.onReceived(event));
    this.suiCheckpoint.startStreaming();
  }

  /**
   * Schedule an out-of-band drain on the next tick of the event loop. Coalesced
   * (at most one pending wake) so a burst of signals triggers a single drain, and
   * a no-op while stopped or without a durable queue. The claimed-row DB lease
   * makes a wake-driven tick safe to overlap with the interval tick.
   */
  private scheduleWake(): void {
    if (this.stopped || !this.staged || this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => {
      this.wakePending = false;
      void this.tick();
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Shutting down intent processor...');
    this.stopped = true;
    if (this.unsubscribeWake) this.unsubscribeWake();
    this.suiCheckpoint.stop();
    // Bounded graceful drain: give in-flight stores up to SHUTDOWN_DRAIN_MS to
    // settle so none is cut mid-flight, but never block shutdown past the budget.
    // Any row still active on exit resumes idempotently on next boot (the
    // persisted per-step results mean no re-upload / re-record).
    const deadline = Date.now() + this.shutdownDrainMs;
    while (this.inProcess.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.inProcess.size > 0) {
      this.logger.warn(
        `Shutdown drain timed out after ${this.shutdownDrainMs}ms with ` +
          `${this.inProcess.size} store(s) in flight; they resume on next boot`,
      );
    }
    this.logger.log('Intent processor stopped');
  }

  /**
   * Sui IntentReceived: durably flag the row so the claim loop can store it once
   * its bytes and committed sender are available. Order-independent - the bytes
   * may arrive before or after this event.
   */
  async onReceived(event: SuiLzEvent): Promise<void> {
    if (!this.staged) return;
    try {
      const outcome = await this.staged.markReceived(event.intentId, {
        srcEid: event.srcEid,
        committedBlobId: u256ToHex(event.committedBlobId),
        deadline: Number(event.deadline) * 1000, // seconds -> ms
        deliveryDigest: event.deliveryDigest || undefined,
        storageEpochs: event.storageEpochs,
      });
      if (!outcome.recorded) {
        // The row is terminal, so the event is a no-op. On `expired` the forward
        // delivery landed after the orphan TTL: the store will never run and the
        // dApp stepper stays stuck, so say so loudly (#494). A `done` row is a
        // backfilled duplicate and only counted.
        this.metrics.recordLateReceived(outcome.state);
        if (outcome.state === 'expired') {
          this.logger.warn(
            `[${event.intentId}] IntentReceived arrived after the staged row expired ` +
              `(src_eid ${event.srcEid}); the intent will not be stored`,
          );
        }
        return;
      }
      this.logger.log(`[${event.intentId}] IntentReceived recorded (src_eid ${event.srcEid})`);
      // The row may now be ready (bytes already ingested): drain without waiting
      // for the poll. If bytes are not in yet, the drain is a cheap no-op and the
      // later ingest wake (or the poll) picks it up.
      this.scheduleWake();
    } catch (err) {
      this.logger.error(`[${event.intentId}] Failed to record IntentReceived: ${err}`);
      this.errorReporter.captureException(err, { intentId: event.intentId });
    }
  }

  /**
   * Claim loop: drain due rows, store the ready ones with bounded concurrency.
   * A single non-reentrant tick (guarded by `tickStartedAt` + watchdog) - a long
   * store carries over ticks via `inProcess`, it does not stack.
   */
  @Interval(CLAIM_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.stopped || !this.staged) return;
    // Skip only while a recent tick is still in flight. A tick that has run
    // longer than the watchdog is presumed hung (a zombie await), so let this
    // one proceed; the DB lease makes overlapping ticks safe.
    const now = Date.now();
    if (this.tickStartedAt !== null && now - this.tickStartedAt < this.tickWatchdogMs) return;
    if (this.tickStartedAt !== null) {
      this.logger.warn(
        `Previous claim tick still in flight after ${now - this.tickStartedAt}ms; proceeding (presumed hung)`,
      );
    }
    this.tickStartedAt = now;
    try {
      const rows = await this.staged.drainDue(now, this.batchSize);
      const ready: { row: StagedIntentRow; sender: string; commitment: IntentCommitment | null }[] =
        [];
      for (const row of rows) {
        if (ready.length >= this.storeConcurrency) break;
        if (this.inProcess.has(row.intentId)) continue;
        // Needs its bytes to upload; an already uploaded row (bytes freed after
        // execute_store) only resumes the remaining steps, e.g. a return retry.
        if (!row.received || (!row.hasBytes && !row.walrusObjectId)) continue;
        // Past-deadline rows are left for the reaper to expire.
        if (row.deadline != null && now >= row.deadline) continue;
        // original_sender for execute_store comes from the EVM/Solana commitment
        // (single source of truth in the lifecycle store), not duplicated here.
        const commitment = await this.lifecycle.getCommitment(row.intentId);
        const sender = commitment?.sender;
        if (!sender) continue;
        ready.push({ row, sender, commitment });
      }
      await Promise.allSettled(ready.map((r) => this.runStore(r.row, r.sender, r.commitment)));
    } catch (err) {
      this.logger.error(`Claim tick failed: ${err}`);
      this.errorReporter.captureException(err);
    } finally {
      // Only clear if this tick still owns the slot. If the watchdog let a newer
      // tick start (this one was presumed hung), that newer tick owns tickStartedAt
      // and must not be cleared by this straggler finishing late.
      if (this.tickStartedAt === now) this.tickStartedAt = null;
    }
  }

  /**
   * Byte-recovery sweep: self-heal rows that are IntentReceived but never got
   * their bytes (the client crashed / reloaded before delivering). The committed
   * blob is already on Walrus - the client uploaded it before submitting - so we
   * re-fetch it by the commitment and feed it through the same ingest path, which
   * re-verifies size + blob id against the commitment before staging. Once staged,
   * the normal claim loop stores it. This removes the client from the critical
   * path entirely: a store completes even if the browser is long gone.
   */
  @Interval(BYTES_RECOVERY_INTERVAL_MS)
  async recoverMissingBytes(): Promise<void> {
    if (this.stopped || !this.staged || !this.ingest || this.recovering) return;
    this.recovering = true;
    try {
      const now = Date.now();
      const candidates = await this.staged.claimForByteRecovery(
        now,
        this.bytesRecoveryGraceMs,
        this.batchSize,
      );
      for (const c of candidates) {
        // Back off first, so a persistent failure (blob genuinely absent) can't
        // hot-loop and a concurrent client delivery still wins the row.
        await this.staged.rescheduleByteRecovery(
          c.intentId,
          Date.now() + this.bytesRecoveryBackoffMs,
        );
        try {
          const blobId = fieldToWalrusBlobId(c.committedBlobId);
          const bytes = await this.walrus.fetchBlobFromAggregator(blobId);
          const result = await this.ingest.ingest(c.intentId, bytes);
          if (result.ok) {
            this.logger.log(
              `[${c.intentId}] Recovered ${bytes.length} bytes from Walrus (client never delivered); staged for store`,
            );
          } else {
            this.logger.warn(
              `[${c.intentId}] Byte recovery ingest rejected (${result.reason}): ${result.message}`,
            );
          }
        } catch (err) {
          // Blob not on the aggregator yet, or a transient fetch error - the
          // backoff already set means we retry on a later sweep until the deadline.
          this.logger.warn(`[${c.intentId}] Byte recovery attempt failed: ${err}`);
        }
      }
    } catch (err) {
      this.logger.error(`Byte-recovery sweep failed: ${err}`);
      this.errorReporter.captureException(err);
    } finally {
      this.recovering = false;
    }
  }

  /**
   * Claim the in-process slot, store with a per-attempt timeout, and on failure
   * classify + retry. Two failure domains, deliberately not conflated:
   *   pre-store  (blob not yet on Walrus+Sui): bounded; dead-letter at MAX.
   *   post-store (return leg; blob already safe): never dead-letters storage,
   *              retries with a generous budget and alerts past it.
   * Per-step idempotency makes every retry cheap (no re-upload, no re-record).
   */
  private async runStore(
    row: StagedIntentRow,
    sender: string,
    commitment: IntentCommitment | null,
  ): Promise<void> {
    const intentId = row.intentId;
    const startedAt = Date.now();
    // Accumulates external chain/Walrus/LZ I/O time so compute latency (the <3s
    // KPI) can be derived as the store span minus that I/O. See IoClock.
    const io = new IoClock();
    this.inProcess.add(intentId);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        this.inProcess.delete(intentId);
      }
    };
    // The store settling always releases the slot, even if a timeout already
    // returned control below - so a timed-out-but-still-running store is never
    // re-picked concurrently (which could double-upload).
    const work = this.store(row, sender, commitment, io).finally(release);

    try {
      await withTimeout(work, this.attemptTimeoutMs);
      // End-to-end store latency (observe -> work-complete): I/O-bound, reported
      // openly as an honest gauge, NOT the <3s KPI.
      const elapsedMs = Date.now() - startedAt;
      this.metrics.observeProcessingLatency(elapsedMs / 1000);
      // Compute latency = end-to-end minus external I/O. This is the relayer's
      // own reaction time and the metric the <3s deliverable is measured against.
      this.metrics.observeComputeLatency(Math.max(0, elapsedMs - io.totalMs) / 1000);
      this.metrics.recordIntentProcessed('sui_lz', 'success');
      this.logger.log(`[${intentId}] Intent fulfilled`);
      return;
    } catch (err) {
      // Only release now if the store itself settled (not a still-running
      // timeout, whose .finally(release) fires when the work actually ends).
      if (!(err instanceof TimeoutError)) release();
      this.metrics.recordIntentProcessed('sui_lz', 'failure');
      this.errorReporter.captureException(err, { intentId });

      const attempts = row.attempts + 1;
      const backoff = Math.min(this.backoffBaseMs * 2 ** attempts, this.backoffCapMs);
      const nextAt = Date.now() + backoff;

      // Operator funding fault (relayer wallet out of SUI gas or WAL): not the
      // intent's fault, so never consume an attempt or dead-letter (which would
      // drop the user's bytes). Keep the row, back off, and page via the metric.
      // Nothing was submitted on-chain, so a retry cannot mint an extra nonce.
      const fundingFault = classifyFundingFault(err);
      if (fundingFault) {
        await this.staged!.reschedule(intentId, row.attempts, nextAt, String(err));
        this.metrics.recordStoreBlocked(fundingFault);
        this.logger.warn(
          `[${intentId}] Store blocked by relayer funding (${fundingFault}); ` +
            `not counted as an attempt, retrying in ${backoff}ms. ` +
            `Fund the relayer Sui address (SUI for gas, WAL for storage): ${err}`,
        );
        return;
      }

      // Walrus itself is down (upload relay timing out, storage nodes refusing
      // slivers). Not the intent's fault either: keep the row and its bytes, do
      // not count the attempt, and retry on a fixed delay until Walrus recovers
      // or the deadline passes (the reaper expires it; the escrow refunds). The
      // registered blob is checkpointed, so a retry pays nothing again (#568).
      if (err instanceof WalrusUnavailableError) {
        const retryAt = Date.now() + this.walrusOutageBackoffMs;
        await this.staged!.reschedule(intentId, row.attempts, retryAt, String(err));
        this.metrics.recordStoreBlocked('walrus_unavailable');
        this.logger.warn(
          `[${intentId}] Store blocked by a Walrus outage; not counted as an attempt, ` +
            `retrying in ${this.walrusOutageBackoffMs}ms: ${err}`,
        );
        return;
      }

      if (err instanceof StoreError && err.phase === 'post') {
        // The blob is safe on Walrus + Sui. Retry the return leg, but CAP it:
        // retrying forever risks minting a fresh LZ outbound nonce on every
        // attempt (a send can land on-chain even when the client errors), and
        // those orphaned return packets accumulate and wedge the gapless return
        // channel. Past the cap we stop and dead-letter the RETURN only; storage
        // is never lost and the origin escrow refunds on its deadline, so the
        // never-lose-money invariant holds.
        if (attempts >= this.returnMaxAttempts) {
          await this.staged!.markDead(
            intentId,
            `return proof undelivered after ${attempts} attempts (capped): ${err}`,
          );
          this.metrics.recordDeadLetter('return');
          this.logger.error(
            `[${intentId}] Return leg capped after ${attempts} attempts; ` +
              `blob is stored, escrow refunds on deadline: ${err}`,
          );
        } else {
          await this.staged!.reschedule(intentId, attempts, nextAt, String(err));
          this.logger.warn(`[${intentId}] Return leg failed (attempt ${attempts}): ${err}`);
        }
        return;
      }

      // Pre-store (or timeout): bounded, dead-letter once attempts are exhausted.
      if (attempts >= this.maxStoreAttempts) {
        await this.staged!.markDead(intentId, `pre-store attempts exhausted (${attempts}): ${err}`);
        this.metrics.recordDeadLetter('pre_store');
        this.logger.error(`[${intentId}] Dead-lettered after ${attempts} attempts: ${err}`);
      } else {
        await this.staged!.reschedule(intentId, attempts, nextAt, String(err));
        this.logger.error(`[${intentId}] Store failed (attempt ${attempts}): ${err}`);
      }
    }
  }

  /**
   * Per-step idempotent store pipeline. Each step persists its result before the
   * next, so a crash/retry resumes without repeating work or double-paying WAL.
   */
  private async store(
    row: StagedIntentRow,
    sender: string,
    commitment: IntentCommitment | null,
    io: IoClock,
  ): Promise<void> {
    const staged = this.staged!;
    const intentId = row.intentId;

    // 1. Re-verify the recomputed blob id equals the commitment BEFORE any spend.
    // A mismatch is terminal (the buffered bytes are not what was committed).
    const committedRef =
      commitment?.committedBlobId ?? row.committedBlobId ?? '0x' + '00'.repeat(32);
    if (!blobIdMatches(row.blobId ?? '', committedRef)) {
      await staged.markDead(
        intentId,
        `blob id ${row.blobId} does not match committed reference ${committedRef}`,
      );
      this.logger.warn(`[${intentId}] Dead-lettered: blob id mismatch`);
      return;
    }

    // 1a. Storage duration: store for the epochs the user COMMITTED (and paid for),
    // never a global setting. execute_store aborts unless the blob covers
    // current_epoch + committed epochs, so a shorter store would burn WAL for
    // nothing. A commitment above the cap (WALRUS_MAX_EPOCHS or Walrus's own
    // max_epochs_ahead) is dead-lettered here, BEFORE any spend, and never
    // silently shortened: the origin escrow refunds on its deadline, the same
    // outcome as a break-even skip. Only a legacy row with no committed epochs
    // falls back to WALRUS_STORE_EPOCHS, and that fallback is logged.
    // Skipped once the blob is uploaded (retry): the duration is already fixed.
    // Rows recorded before the epochs were persisted carry NULL: read the
    // committed value from Sui so they are not stored for the legacy default
    // (which execute_store would reject after the WAL was spent). Only when that
    // read fails does the logged legacy fallback apply.
    let committedEpochs = row.storageEpochs;
    if (committedEpochs == null) {
      try {
        committedEpochs = await io.time(() => this.suiLz.readCommittedStorageEpochs(intentId));
      } catch (err) {
        this.logger.warn(`[${intentId}] Could not read committed storage epochs from Sui: ${err}`);
      }
    }
    // Resolved on every attempt (also a retry after upload), so the guard below
    // prices the same duration the store bought.
    let storeEpochs: number;
    {
      const resolution = await io.time(() => this.walrus.resolveStoreEpochs(committedEpochs));
      if (!resolution.ok && row.walrusObjectId) {
        // Already uploaded on an earlier attempt: the duration is fixed on-chain,
        // so a cap that moved since must not dead-letter it. Price what was bought.
        storeEpochs = Math.max(committedEpochs ?? 0, WALRUS_MIN_EPOCHS);
      } else if (!resolution.ok) {
        await staged.markDead(intentId, `storage epochs rejected: ${resolution.reason}`);
        this.reconciler?.recordSkip(intentId, resolution.reason);
        this.logger.warn(
          `[${intentId}] Not stored (no WAL spent, escrow refunds on deadline): ${resolution.reason}`,
        );
        return;
      } else {
        if (resolution.source === 'legacy_default') {
          this.logger.warn(
            `[${intentId}] Commitment carries no storage epochs (legacy); ` +
              `falling back to WALRUS_STORE_EPOCHS=${resolution.epochs}`,
          );
        }
        storeEpochs = resolution.epochs;
      }
    }

    // 1b. Never-lose-money gate: BEFORE any WAL spend, recompute the actual cost at
    // live prices and only proceed if the on-chain escrow covers cost + margin.
    // Skipping spends nothing; the user is refunded on-chain by the escrow deadline.
    // Inert unless enabled AND the escrow reader returns terms for this intent.
    let guardDecision: BreakEvenDecision | null = null;
    // Only before the spend: once the blob is uploaded the WAL is sunk, and
    // skipping now would forfeit the escrow release for work already paid for.
    if (this.breakEvenEnabled && this.breakEven && this.escrowReader && !row.walrusObjectId) {
      const escrow = await io.time(() => this.escrowReader!.getEscrow(intentId, row.srcEid));
      if (escrow) {
        guardDecision = await io.time(() =>
          this.breakEven!.check({
            escrowNative: escrow.escrowNative,
            originToken: escrow.originToken,
            sizeBytes: row.size ?? 0,
            // Price the SAME duration the store will buy, so the guard's cost
            // (and the P&L the reconciler books from it) matches the real spend.
            epochs: storeEpochs,
            returnLzFeeMist: this.guardReturnLzFeeMist,
            suiGasMist: this.guardSuiGasMist,
          }),
        );
        if (!guardDecision.proceed) {
          await staged.markDead(intentId, `break-even guard skip: ${guardDecision.reason}`);
          this.reconciler?.recordSkip(intentId, guardDecision.reason);
          this.logger.warn(
            `[${intentId}] Skipped by break-even guard (no WAL spent): ${guardDecision.reason}`,
          );
          return;
        }
      }
    }

    // 0. Ensure the relayer holds enough WAL to pay for storage.
    await io.time(() => this.walTopUp.ensureWal());
    await this.trackHop(intentId, 'received', { sender, txHash: row.deliveryDigest });

    // 2. Upload to Walrus (idempotent: skip if a prior attempt already uploaded).
    let walrusBlobId: string;
    let walrusObjectId: string;
    let endEpoch: number;
    if (!row.walrusObjectId) {
      const bytes = await staged.fetchBytes(intentId);
      if (!bytes) throw new Error('ready row has no bytes to upload');
      this.logger.log(`[${intentId}] Uploading ingested bytes to Walrus...`);
      const uploadStart = Date.now();
      const info = await io.time(() =>
        this.walrus.upload(bytes, storeEpochs, {
          resume: row.walrusResume,
          save: (resume) => staged.persistWalrusResume(intentId, resume),
        }),
      );
      this.metrics.observeWalrusUpload((Date.now() - uploadStart) / 1000);
      await staged.persistUpload(intentId, {
        walrusObjectId: info.suiObjectId,
        walrusBlobId: info.blobId,
        endEpoch: info.endEpoch,
      });
      if (info.walCostMist !== undefined) {
        this.metrics.recordWalStorageCost(Number(info.walCostMist));
      }
      walrusBlobId = info.blobId;
      walrusObjectId = info.suiObjectId;
      endEpoch = info.endEpoch;
      this.logger.log(`[${intentId}] Walrus blobId: ${walrusBlobId} (object ${walrusObjectId})`);
    } else {
      walrusBlobId = row.walrusBlobId!;
      walrusObjectId = row.walrusObjectId;
      endEpoch = row.endEpoch!;
      this.logger.log(`[${intentId}] Reusing prior Walrus upload ${walrusObjectId} (no re-spend)`);
    }
    await this.trackHop(intentId, 'stored_walrus', {
      blobId: walrusBlobId,
      suiObjectId: walrusObjectId,
      endEpoch,
    });

    // 3. Record on Sui (idempotent: skip if a prior attempt already recorded).
    let storeDigest = row.storeDigest;
    if (!storeDigest) {
      const deadlineMs = BigInt(row.deadline ?? Number(commitment?.deadline ?? 0));
      try {
        storeDigest = await io.time(async () => {
          const digest = await this.sui.executeStore(intentId, sender, walrusObjectId, deadlineMs);
          await this.sui.getClient().core.waitForTransaction({ digest });
          return digest;
        });
      } catch (err) {
        const msg = String(err);
        // EIntentAlreadyExecuted (abort code 2): a prior attempt recorded it.
        if (
          msg.includes('execute_store') &&
          (msg.includes(', 2)') || msg.includes('abort code: 2'))
        ) {
          this.logger.log(`[${intentId}] execute_store already done, proceeding`);
          storeDigest = ALREADY_RECORDED;
        } else {
          throw err;
        }
      }
      await staged.persistStore(intentId, storeDigest);
    }
    await this.trackHop(intentId, 'recorded_sui', {
      txHash: storeDigest === ALREADY_RECORDED ? undefined : storeDigest,
    });

    // 3b. The store is complete: record it in the durable ops ledger, exactly
    // once per intent (idempotent insert + the row's `ledgered` flag, so a
    // return-leg retry re-running this step is a no-op). Never throws: a ledger
    // failure is logged + counted and the backfill sweep retries it, so KPI
    // bookkeeping can never fail or block the store.
    if (!row.ledgered && this.ledger) {
      await this.ledger.recordCompletedStore({
        row,
        sender,
        committedBlobId: commitment?.committedBlobId ?? row.committedBlobId,
        walrusBlobId,
        walrusObjectId,
        endEpoch,
        storeDigest,
      });
    }

    // 4. Blob is safe on Walrus + recorded on Sui: free the bytes.
    await staged.freeBytes(intentId);

    // 5. Return leg (idempotent: skip if already returned). A failure here is
    // POST-store: the blob is safe and WAL is spent, so the retry never
    // re-uploads or re-records and never dead-letters the storage. Marked with a
    // StoreError phase so runStore classifies it correctly.
    if (!row.returned) {
      try {
        if (row.srcEid === this.solanaSrcEid) {
          await this.returnToSolana(intentId, walrusBlobId, endEpoch, io);
        } else {
          await this.returnToEvm(intentId, walrusBlobId, endEpoch, io);
        }
      } catch (retErr) {
        throw new StoreError(String(retErr), 'post');
      }
      await staged.markReturned(intentId);
    }

    // 6. Settle.
    await staged.markDone(intentId);

    // Book the per-intent P&L: the escrow reimbursed us (collected) against the
    // recomputed spend, proving the never-lose-money invariant per completed intent.
    if (guardDecision) {
      this.reconciler?.recordCompletion(intentId, {
        collectedUsd: guardDecision.escrowUsd,
        spentUsd: guardDecision.costUsd,
      });
    }
  }

  /**
   * EVM-origin return leg: deliver the execution proof back over LayerZero. The
   * quoted fee is authoritative (never a fabricated fallback). If the LZ send
   * path is unavailable, fall back to the owner-gated confirmExecution hybrid so
   * the EVM intent still gets marked executed with identical proof bytes.
   */
  private async returnToEvm(
    intentId: string,
    walrusBlobId: string,
    endEpoch: number,
    io: IoClock,
  ): Promise<void> {
    try {
      const quotedFee = await io.time(() =>
        this.suiLz.quoteLzFee(intentId, walrusBlobId, endEpoch, this.evmDstEid),
      );
      // 10% buffer for price drift between quote and send.
      const feeAmount = (quotedFee * 11n) / 10n;
      this.logger.log(`[${intentId}] LZ fee quote: ${quotedFee} MIST (using ${feeAmount})`);
      this.logger.log(`[${intentId}] Sending LZ proof to EVM (dstEid: ${this.evmDstEid})...`);
      const lzDigest = await io.time(() =>
        this.suiLz.lzSendProof(intentId, walrusBlobId, endEpoch, this.evmDstEid, feeAmount),
      );
      this.metrics.recordLzSend('success');
      this.metrics.recordReturnMode('proof');
      this.logger.log(`[${intentId}] LZ proof sent: ${lzDigest}`);
      await this.trackHop(intentId, 'proof_sent', { txHash: lzDigest });
    } catch (lzErr) {
      this.metrics.recordLzSend('failure');
      this.logger.warn(
        `[${intentId}] LZ send-proof unavailable (${(lzErr as Error).message}); ` +
          `falling back to owner confirmExecution`,
      );
      // Same proof the LZ return would deliver: abi.encode(blobId, endEpoch) with
      // the canonical big-endian blob id, so IntentExecuted decodes identically.
      const canonicalBlobIdHex = '0x' + walrusBlobIdToField(walrusBlobId).toString('hex');
      const proof = ethers.AbiCoder.defaultAbiCoder().encode(
        ['bytes32', 'uint256'],
        [canonicalBlobIdHex, BigInt(endEpoch)],
      );
      const evmDigest = await io.time(() => this.evm.confirmExecution(intentId, proof));
      this.metrics.recordReturnMode('fallback');
      this.logger.log(`[${intentId}] Return confirmed via confirmExecution: ${evmDigest}`);
      await this.trackHop(intentId, 'proof_sent', { txHash: evmDigest });
    }
  }

  /**
   * Solana-origin return leg. Mirror the EVM path: deliver the execution proof
   * over a genuine LayerZero send (Sui -> Solana, dstEid = solanaSrcEid).
   * Our self-operated solana-return worker (scripts/solana) then verifies +
   * commitVerification + runs lz_receive on Solana, which RELEASES the escrow.
   * If the LZ send path is unavailable, fall back to the owner-gated
   * confirm_execution, which marks the intent executed for observability but is
   * NON-releasing (the escrow then only refunds on its deadline), the same trust
   * model as the EVM confirmExecution fallback.
   */
  private async returnToSolana(
    intentId: string,
    walrusBlobId: string,
    endEpoch: number,
    io: IoClock,
  ): Promise<void> {
    try {
      const quotedFee = await io.time(() =>
        this.suiLz.quoteLzFee(intentId, walrusBlobId, endEpoch, this.solanaSrcEid),
      );
      // 10% buffer for price drift between quote and send.
      const feeAmount = (quotedFee * 11n) / 10n;
      this.logger.log(`[${intentId}] LZ fee quote: ${quotedFee} MIST (using ${feeAmount})`);
      this.logger.log(`[${intentId}] Sending LZ proof to Solana (dstEid: ${this.solanaSrcEid})...`);
      const lzDigest = await io.time(() =>
        this.suiLz.lzSendProof(intentId, walrusBlobId, endEpoch, this.solanaSrcEid, feeAmount),
      );
      this.metrics.recordLzSend('success');
      this.metrics.recordReturnMode('proof');
      this.logger.log(`[${intentId}] LZ proof sent to Solana: ${lzDigest}`);
      // The escrow release + intent.executed happen when our self-operated
      // solana-return worker verifies+commits+lz_receive on Solana (out-of-band,
      // like dvn-evm-return on EVM). There is no Solana lifecycle watcher here, so
      // record proof_sent only; the worker completes the release.
      await this.trackHop(intentId, 'proof_sent', { txHash: lzDigest });
    } catch (lzErr) {
      this.metrics.recordLzSend('failure');
      this.logger.warn(
        `[${intentId}] Solana LZ send-proof unavailable (${(lzErr as Error).message}); ` +
          `falling back to owner confirm_execution (NON-releasing)`,
      );
      if (!this.solana.canConfirm()) {
        throw new Error(
          `[${intentId}] Solana-origin return leg requires a Solana signer ` +
            `(set SOLANA_RELAYER_KEYPAIR); cannot confirm_execution`,
          { cause: lzErr },
        );
      }
      // Same proof bytes the LZ return would carry: the canonical big-endian blob id.
      const canonicalBlobIdHex = '0x' + walrusBlobIdToField(walrusBlobId).toString('hex');
      const sig = await io.time(() =>
        this.solana.confirmExecution(intentId, canonicalBlobIdHex, BigInt(endEpoch)),
      );
      this.metrics.recordReturnMode('fallback');
      this.logger.log(
        `[${intentId}] Solana return confirmed via confirm_execution (non-releasing): ${sig}`,
      );
      // No Solana watcher: record both hops here so the feed does not stall.
      await this.trackHop(intentId, 'proof_sent', { txHash: sig });
      await this.trackHop(intentId, 'confirmed', { txHash: sig });
    }
  }

  /**
   * Record a lifecycle hop for the public feed. Best-effort: a store failure is
   * logged but never propagates, so feed persistence can never break fulfillment.
   */
  private async trackHop(intentId: string, hop: IntentHop, details?: HopDetails): Promise<void> {
    try {
      await this.lifecycle.recordHop(intentId, hop, details);
    } catch (err) {
      this.logger.warn(`[${intentId}] Failed to record ${hop} hop: ${err}`);
    }
  }
}

/** A store failure tagged with the phase it occurred in, for retry classification. */
class StoreError extends Error {
  constructor(
    message: string,
    readonly phase: 'pre' | 'post',
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

/** Raised when a store attempt exceeds its per-attempt timeout. */
class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * Reject with a TimeoutError if `promise` does not settle within `ms`. The
 * underlying work keeps running (JS has no cancellation); the caller keeps the
 * in-process slot until it truly settles so it is never re-driven concurrently.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`store attempt exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * Convert a big-endian u256 (decimal string from the on-chain event) into a
 * 0x-prefixed 32-byte hex string, so it can be compared to a recomputed blob id
 * the same way the EVM commitment is.
 */
function u256ToHex(decimal: string): string {
  try {
    const hex = BigInt(decimal).toString(16).padStart(64, '0');
    return '0x' + hex;
  } catch {
    return '0x' + '00'.repeat(32);
  }
}
