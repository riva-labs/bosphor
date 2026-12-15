import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

type Result = 'success' | 'failure';
type IntentPath = 'evm' | 'sui_lz';
type ReturnMode = 'proof' | 'fallback';

/** Cap on distinct app_id label values for the ledger counter (cardinality guard). */
export const MAX_APP_LABELS = 100;

@Injectable()
export class MetricsService {
  private readonly registry = new Registry();

  private readonly intentsProcessed = new Counter({
    name: 'bosphor_relayer_intents_processed_total',
    help: 'Intents processed by the relayer, by source path and result',
    labelNames: ['result', 'path'] as const,
    registers: [this.registry],
  });

  private readonly lzSend = new Counter({
    name: 'bosphor_relayer_lz_send_total',
    help: 'LayerZero proof sends from the relayer, by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  // How each return leg actually settled: `proof` for the canonical LayerZero
  // lz_send_proof path, `fallback` for the owner-gated confirmExecution hybrid.
  // The fallback share is the proof-path degradation signal: until #337 lands
  // the proof path is known-broken, so fallback sits at 100% by design.
  private readonly returnMode = new Counter({
    name: 'bosphor_relayer_return_mode_total',
    help: 'Return legs settled by mode (proof = LayerZero, fallback = confirmExecution)',
    labelNames: ['mode'] as const,
    registers: [this.registry],
  });

  private readonly checkpointCursorLag = new Gauge({
    name: 'bosphor_relayer_checkpoint_cursor_lag',
    help: 'Latest Sui checkpoint minus the processed cursor',
    registers: [this.registry],
  });

  private readonly walrusUpload = new Histogram({
    name: 'bosphor_relayer_walrus_upload_seconds',
    help: 'Walrus upload duration in seconds',
    buckets: [0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [this.registry],
  });

  private readonly walBalance = new Gauge({
    name: 'bosphor_relayer_wal_balance_wal',
    help: 'Relayer WAL balance in WAL (the Walrus storage token)',
    registers: [this.registry],
  });

  private readonly suiBalance = new Gauge({
    name: 'bosphor_relayer_sui_balance_sui',
    help: 'Relayer SUI balance in SUI (gas + WAL swap funding)',
    registers: [this.registry],
  });

  private readonly walTopUp = new Counter({
    name: 'bosphor_relayer_wal_topup_total',
    help: 'WAL auto top-up attempts by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  // Per-intent WAL storage cost, in MIST. Metering hook for the Milestone 4
  // user-pays model: today the relayer absorbs this cost, so tracking it per
  // fulfilled intent is what M4 will turn into a charge without reworking the
  // fulfillment path. The running total is exposed for cost dashboards.
  private readonly walStorageCost = new Counter({
    name: 'bosphor_relayer_wal_storage_cost_mist_total',
    help: 'Total WAL spent on blob storage across fulfilled intents, in MIST',
    registers: [this.registry],
  });

  // Dead-letter / undelivered events on the durable store queue. `pre_store`
  // means the blob never stored (attempts exhausted or terminal) and is settled
  // dead; `return` means the blob stored but its proof could not be delivered
  // within the return-leg budget (storage is safe, alert to redeliver). The
  // Grafana panel + alert for these land with the metrics slice.
  private readonly storeDeadLetter = new Counter({
    name: 'bosphor_relayer_store_dead_letter_total',
    help: 'Durable-queue intents that dead-lettered or exceeded the return budget',
    labelNames: ['phase'] as const,
    registers: [this.registry],
  });

  // Stores held back by an operator funding fault (relayer Sui wallet out of
  // SUI for gas or WAL for storage). These never consume an attempt or
  // dead-letter: the row waits until the wallet is funded. Any increase pages.
  private readonly storeBlocked = new Counter({
    name: 'bosphor_relayer_store_blocked_total',
    help: 'Store attempts blocked by an operator funding fault or a Walrus outage (row kept, retried)',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  // Durable store queue depth. `active` is rows still in play (crude queue
  // length), `bytes` the total committed size still held in BYTEA (backpressure
  // headroom vs MAX_STAGED_BYTES), `dead` the count dead-lettered. Set
  // periodically by the reaper from a single aggregate scan.
  private readonly stagedActive = new Gauge({
    name: 'bosphor_relayer_staged_intent_active',
    help: 'Durable-queue rows still active (not yet done/dead/expired)',
    registers: [this.registry],
  });

  private readonly stagedBytes = new Gauge({
    name: 'bosphor_relayer_staged_bytes',
    help: 'Total committed bytes still held in the durable queue (backpressure headroom)',
    registers: [this.registry],
  });

  private readonly stagedDead = new Gauge({
    name: 'bosphor_relayer_staged_dead',
    help: 'Durable-queue rows that dead-lettered (pre-store attempts exhausted)',
    registers: [this.registry],
  });

  // Forward deliveries the queue could not use (#494). `orphanExpired` counts
  // rows expired because their Sui IntentReceived never arrived (a lost or
  // skipped forward delivery); `lateReceived` counts IntentReceived events that
  // landed on a terminal row, by that row's state (`expired` = arrived after the
  // orphan TTL; `done` = a backfilled duplicate, benign).
  private readonly stagedOrphanExpired = new Counter({
    name: 'bosphor_relayer_staged_orphan_expired_total',
    help: 'Durable-queue rows expired because their Sui IntentReceived never arrived',
    registers: [this.registry],
  });

  private readonly stagedLateReceived = new Counter({
    name: 'bosphor_relayer_staged_late_received_total',
    help: 'Sui IntentReceived events that landed on a terminal durable-queue row',
    labelNames: ['state'] as const,
    registers: [this.registry],
  });

  // Never-lose-money accounting (M4). `intentNetMargin` is the net USD margin of
  // the most recently settled intent (collected - spent); `intentSettled` counts
  // settlements by result (completed vs skipped-by-guard); `negativeMargin` is the
  // alert series that MUST stay flat at zero (a completed intent should never net
  // negative given the break-even guard). `walSpendSkipped` counts guard skips.
  private readonly intentNetMargin = new Gauge({
    name: 'bosphor_relayer_intent_net_margin_usd',
    help: 'Net USD margin (collected - spent) of the most recently settled intent',
    registers: [this.registry],
  });

  private readonly intentMarginTotal = new Counter({
    name: 'bosphor_relayer_intent_margin_usd_total',
    help: 'Cumulative net USD margin across all completed intents',
    registers: [this.registry],
  });

  private readonly intentSettled = new Counter({
    name: 'bosphor_relayer_intent_settled_total',
    help: 'Intents settled by the never-lose-money accounting, by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  private readonly negativeMargin = new Counter({
    name: 'bosphor_relayer_intent_negative_margin_total',
    help: 'Completed intents that netted negative (alert: must stay 0)',
    registers: [this.registry],
  });

  private readonly walSpendSkipped = new Counter({
    name: 'bosphor_relayer_wal_spend_skipped_total',
    help: 'Intents whose WAL spend was skipped by the break-even guard',
    registers: [this.registry],
  });

  // End-to-end store latency per intent, in seconds: from observed-ready to
  // work-complete. This span is dominated by unavoidable external I/O (Walrus
  // upload, Sui execute_store + wait, LZ send-proof), which is seconds each on
  // public testnet, so this is NOT the <3s KPI. It is reported openly as an
  // honest end-to-end gauge. The <3s KPI is computeLatency below.
  private readonly processingLatency = new Histogram({
    name: 'bosphor_relayer_processing_latency_seconds',
    help: 'End-to-end store latency (observe to work-complete), I/O-bound; NOT the <3s KPI',
    buckets: [0.25, 0.5, 1, 2, 3, 5, 10, 30],
    registers: [this.registry],
  });

  // Relayer COMPUTE latency per intent, in seconds: the end-to-end store span
  // MINUS the wall time spent waiting on external chain/Walrus/LZ I/O (see
  // IoClock). This isolates the relayer's own reaction time from infra latency
  // it does not control, and is the metric the M4 <3s deliverable is measured
  // against. See docs and #411 for the metric-definition rationale.
  private readonly computeLatency = new Histogram({
    name: 'bosphor_relayer_compute_latency_seconds',
    help: 'Relayer compute latency (store span minus external chain/Walrus/LZ I/O); the <3s KPI',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
    registers: [this.registry],
  });

  // Integrator API requests rejected with 429, by the budget that tripped
  // (`ip`, `app` = per X-Bosphor-App id, `encode` = POST /blob/encode per IP).
  private readonly rateLimited = new Counter({
    name: 'bosphor_relayer_rate_limited_total',
    help: 'Integrator API requests rejected with 429, by budget scope',
    labelNames: ['scope'] as const,
    registers: [this.registry],
  });

  // RPC endpoint failovers (#524): one increment per hop from a failing RPC URL
  // to the next one in a comma-separated EVM_RPC_URL / SUI_GRPC_URL /
  // SOLANA_RPC_URL list. Flat at zero on a single-URL config.
  private readonly rpcFailover = new Counter({
    name: 'bosphor_relayer_rpc_failover_total',
    help: 'RPC calls re-issued on the next configured endpoint, by chain',
    labelNames: ['chain'] as const,
    registers: [this.registry],
  });

  // Durable ops ledger (storage_op_ledger): one increment per op the ledger
  // records for the first time (exactly-once per intent, per process). Labelled
  // by origin chain (LayerZero src EID) and integrator app. The app label is
  // bounded: 'none' when no X-Bosphor-App was sent, the app id otherwise, and
  // 'other' once MAX_APP_LABELS distinct ids have been seen, so a flood of ids
  // can never blow up series cardinality.
  private readonly ledgerOps = new Counter({
    name: 'bosphor_relayer_ledger_ops_total',
    help: 'Completed storage ops recorded in the durable ledger, by origin chain and app',
    labelNames: ['src_eid', 'app_id'] as const,
    registers: [this.registry],
  });

  private readonly ledgerBytes = new Counter({
    name: 'bosphor_relayer_ledger_bytes_total',
    help: 'Bytes stored across ops recorded in the durable ledger, by origin chain',
    labelNames: ['src_eid'] as const,
    registers: [this.registry],
  });

  // Ledger writes that failed inline. The op is not lost: the backfill sweep
  // retries it from staged_intent (which is retained until it is ledgered).
  private readonly ledgerWriteFailures = new Counter({
    name: 'bosphor_relayer_ledger_write_failures_total',
    help: 'Durable ops-ledger writes that failed (retried by the backfill sweep)',
    registers: [this.registry],
  });

  private readonly appLabels = new Set<string>();

  constructor() {
    collectDefaultMetrics({ register: this.registry });
    // Initialize the top-up counter series to 0 for every result so the WAL
    // auto top-up panel renders a flat 0 line instead of "No data" until the
    // first top-up actually fires (which only happens when WAL drops low).
    for (const result of ['success', 'failure', 'insufficient_sui'] as const) {
      this.walTopUp.inc({ result }, 0);
    }
    // Same zero-init for the return-mode split, so the dashboard panel and the
    // fallback-share alert see both series from boot instead of "No data".
    for (const mode of ['proof', 'fallback'] as const) {
      this.returnMode.inc({ mode }, 0);
    }
    // Zero-init the remaining labelled counters so the Mission Control panels
    // (intents processed, LZ proof sends, dead-letters) render 0 from boot
    // instead of "No data" on a fresh instance that has not processed an intent
    // yet. prom-client only emits a labelled series after its first increment.
    for (const result of ['success', 'failure'] as const) {
      this.lzSend.inc({ result }, 0);
      for (const path of ['evm', 'sui_lz'] as const) {
        this.intentsProcessed.inc({ result, path }, 0);
      }
    }
    for (const phase of ['pre_store', 'return'] as const) {
      this.storeDeadLetter.inc({ phase }, 0);
    }
    for (const reason of ['insufficient_gas', 'insufficient_wal'] as const) {
      this.storeBlocked.inc({ reason }, 0);
    }
    for (const scope of ['ip', 'app', 'encode'] as const) {
      this.rateLimited.inc({ scope }, 0);
    }
    for (const chain of ['evm', 'sui', 'solana'] as const) {
      this.rpcFailover.inc({ chain }, 0);
    }
    this.ledgerWriteFailures.inc(0);
  }

  /**
   * Record one op newly written to the durable ledger. Called only when the
   * ledger insert actually created the row, so a retry never double counts.
   */
  recordLedgerOp(
    srcEid: number | null | undefined,
    appId: string | null | undefined,
    bytes: number,
  ): void {
    const eid = srcEid == null ? 'unknown' : String(srcEid);
    this.ledgerOps.inc({ src_eid: eid, app_id: this.appLabel(appId) });
    if (Number.isFinite(bytes) && bytes > 0) this.ledgerBytes.inc({ src_eid: eid }, bytes);
  }

  /** Record a failed inline ledger write (the backfill sweep retries it). */
  recordLedgerWriteFailure(): void {
    this.ledgerWriteFailures.inc();
  }

  /** Bounded app label: 'none', the id, or 'other' past MAX_APP_LABELS ids. */
  private appLabel(appId: string | null | undefined): string {
    if (!appId) return 'none';
    if (this.appLabels.has(appId)) return appId;
    if (this.appLabels.size >= MAX_APP_LABELS) return 'other';
    this.appLabels.add(appId);
    return appId;
  }

  /** Record an integrator API request rejected with 429 by the given budget. */
  recordRateLimited(scope: 'ip' | 'app' | 'encode'): void {
    this.rateLimited.inc({ scope });
  }

  /** Record one RPC call failing over to the next configured endpoint. */
  recordRpcFailover(chain: 'evm' | 'sui' | 'solana'): void {
    this.rpcFailover.inc({ chain });
  }

  recordIntentProcessed(path: IntentPath, result: Result): void {
    this.intentsProcessed.inc({ result, path });
  }

  recordLzSend(result: Result): void {
    this.lzSend.inc({ result });
  }

  /** Record how a return leg settled: LayerZero proof or confirmExecution fallback. */
  recordReturnMode(mode: ReturnMode): void {
    this.returnMode.inc({ mode });
  }

  setCheckpointCursorLag(lag: number): void {
    this.checkpointCursorLag.set(lag);
  }

  observeWalrusUpload(seconds: number): void {
    this.walrusUpload.observe(seconds);
  }

  setWalBalance(wal: number): void {
    if (Number.isFinite(wal)) this.walBalance.set(wal);
  }

  setSuiBalance(sui: number): void {
    if (Number.isFinite(sui)) this.suiBalance.set(sui);
  }

  recordWalTopUp(result: 'success' | 'failure' | 'insufficient_sui'): void {
    this.walTopUp.inc({ result });
  }

  /**
   * Record the WAL cost (MIST) of storing one intent's blob. Metering hook for
   * the M4 user-pays model; a no-op guard keeps a missing/negative cost from
   * corrupting the counter.
   */
  recordWalStorageCost(costMist: number): void {
    if (Number.isFinite(costMist) && costMist >= 0) this.walStorageCost.inc(costMist);
  }

  /** Record a durable-queue dead-letter (pre-store) or return-budget exhaustion. */
  recordDeadLetter(phase: 'pre_store' | 'return'): void {
    this.storeDeadLetter.inc({ phase });
  }

  /** Record a store blocked by an operator funding fault (no attempt consumed). */
  recordStoreBlocked(reason: 'insufficient_gas' | 'insufficient_wal' | 'walrus_unavailable'): void {
    this.storeBlocked.inc({ reason });
  }

  /**
   * Record the P&L of a completed intent: its net USD margin (collected - spent).
   * Sets the last-margin gauge, adds to the cumulative counter, and trips the
   * negative-margin alert if the intent somehow netted below zero.
   */
  recordIntentMargin(netUsd: number): void {
    if (!Number.isFinite(netUsd)) return;
    this.intentNetMargin.set(netUsd);
    this.intentSettled.inc({ result: 'completed' });
    if (netUsd >= 0) this.intentMarginTotal.inc(netUsd);
    else this.negativeMargin.inc();
  }

  /**
   * Record the end-to-end store latency for one intent, in seconds (observe to
   * work-complete). This span is I/O-bound (Walrus + Sui + LZ) and is reported
   * as an honest end-to-end gauge, NOT the <3s KPI (that is compute latency).
   */
  observeProcessingLatency(seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.processingLatency.observe(seconds);
  }

  /**
   * Record the relayer's compute latency for one intent, in seconds: the store
   * span minus external chain/Walrus/LZ I/O. This is the <3s KPI metric,
   * distinct from the I/O-bound end-to-end processing latency above.
   */
  observeComputeLatency(seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.computeLatency.observe(seconds);
  }

  /** Record that the break-even guard skipped an intent's WAL spend (no loss, no charge). */
  recordWalSpendSkipped(): void {
    this.walSpendSkipped.inc();
    this.intentSettled.inc({ result: 'skipped' });
  }

  recordOrphanExpired(count: number): void {
    if (count > 0) this.stagedOrphanExpired.inc(count);
  }

  recordLateReceived(state: string): void {
    this.stagedLateReceived.inc({ state });
  }

  /** Set the durable-queue depth gauges from a periodic aggregate snapshot. */
  setStagedQueueStats(stats: { active: number; dead: number; bytes: number }): void {
    if (Number.isFinite(stats.active)) this.stagedActive.set(stats.active);
    if (Number.isFinite(stats.bytes)) this.stagedBytes.set(stats.bytes);
    if (Number.isFinite(stats.dead)) this.stagedDead.set(stats.dead);
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  getMetrics(): Promise<string> {
    return this.registry.metrics();
  }
}
