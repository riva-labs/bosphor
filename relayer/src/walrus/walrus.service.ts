import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ConnectionError,
  ConnectionTimeoutError,
  InternalServerError,
  RateLimitError,
  RetryableWalrusClientError,
} from '@mysten/walrus';
import type { WriteBlobStep } from '@mysten/walrus';
import { SuiService } from '../chain/sui/sui.service';
import { computeWalCost, WalrusSystemState } from './wal-cost.calculator';
import { resolveStoreEpochs, StoreEpochsResolution } from './store-epochs';

/** Default relayer cap on stored epochs; Walrus's own max_epochs_ahead is also enforced. */
export const DEFAULT_WALRUS_MAX_EPOCHS = 53;

export interface WalrusBlobInfo {
  blobId: string;
  suiObjectId: string;
  endEpoch: number;
  /**
   * WAL spent to store this blob, in FROST (WAL's smallest unit). Metering hook
   * for the M4 user-pays model. The Walrus SDK writeBlob result does not surface
   * the exact charge, so we recompute it deterministically from the same fresh
   * on-chain system state the write paid against (see WalCostCalculator). It is
   * left undefined only when that computation cannot be done; callers must treat
   * undefined as "unknown cost", never as zero.
   */
  walCostMist?: bigint;
}

/**
 * Walrus itself could not take the write: the upload relay timed out or failed,
 * or too few storage nodes accepted the slivers. Not the intent's fault, so the
 * store queue keeps the row and retries later instead of spending attempts.
 */
export class WalrusUnavailableError extends Error {
  constructor(readonly cause: unknown) {
    super(`Walrus unavailable: ${String((cause as { message?: unknown })?.message ?? cause)}`);
    this.name = 'WalrusUnavailableError';
  }
}

/**
 * Whether a writeBlob failure means Walrus (relay or storage nodes) is
 * unreachable or degraded, as opposed to a problem with this write.
 */
export function isWalrusOutage(err: unknown): boolean {
  if (
    err instanceof RetryableWalrusClientError ||
    err instanceof ConnectionError ||
    err instanceof ConnectionTimeoutError ||
    err instanceof InternalServerError ||
    err instanceof RateLimitError
  ) {
    return true;
  }
  const e = err as { name?: unknown; message?: unknown } | null;
  // The upload relay's own fetch timeout surfaces as a raw DOMException in Node.
  if (e?.name === 'TimeoutError') return true;
  return /Too many failures while writing blob|fetch failed/i.test(String(e?.message ?? ''));
}

/**
 * Lets a retried upload resume a partial write. `resume` is the last checkpoint
 * saved by `save`; `save` receives the SDK's step JSON after the blob is
 * registered and after it is uploaded, or null to discard a stale checkpoint.
 */
export interface UploadCheckpoint {
  resume?: string;
  save: (resume: string | null) => Promise<void>;
}

@Injectable()
export class WalrusService implements OnModuleInit {
  private readonly logger = new Logger(WalrusService.name);
  /** Legacy fallback only: used when a commitment carries no storage epochs. */
  private storeEpochs!: number;
  /** Relayer-side cap on a committed storage duration (WALRUS_MAX_EPOCHS). */
  private maxEpochs!: number;
  private aggregatorUrl!: string;

  constructor(
    private readonly config: ConfigService,
    private readonly sui: SuiService,
  ) {}

  onModuleInit() {
    this.storeEpochs = this.config.get<number>('WALRUS_STORE_EPOCHS', 5);
    this.maxEpochs = this.config.get<number>('WALRUS_MAX_EPOCHS', DEFAULT_WALRUS_MAX_EPOCHS);
    this.aggregatorUrl = this.config
      .get<string>('WALRUS_AGGREGATOR_URL', 'https://aggregator.walrus-testnet.walrus.space')
      .replace(/\/+$/, '');
  }

  /**
   * Read a blob's bytes straight from the Walrus aggregator by its base64url id.
   * Used for byte recovery (re-fetch a committed blob the client never delivered).
   * Real data only: a non-2xx response throws so the caller retries or gives up,
   * never treating a miss as empty bytes.
   */
  async fetchBlobFromAggregator(blobId: string): Promise<Buffer> {
    const res = await fetch(`${this.aggregatorUrl}/v1/blobs/${blobId}`);
    if (!res.ok) {
      throw new Error(`Walrus aggregator returned ${res.status} for blob ${blobId}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Resolve how many epochs to store an intent's blob for from its committed
   * `storageEpochs` (see store-epochs.ts). The cap is the smaller of
   * WALRUS_MAX_EPOCHS and Walrus's own max_epochs_ahead (read live, since a
   * store beyond it aborts on-chain). The relayer config cap is checked first so
   * an over-cap commitment is rejected without any RPC. Fails loud (throws) if
   * the Walrus system state cannot be read.
   */
  async resolveStoreEpochs(committed: number | null | undefined): Promise<StoreEpochsResolution> {
    const byConfig = resolveStoreEpochs(committed, {
      defaultEpochs: this.storeEpochs,
      maxEpochs: this.maxEpochs,
    });
    if (!byConfig.ok) return byConfig;

    const walrusMax = await this.maxEpochsAhead();
    return resolveStoreEpochs(committed, {
      defaultEpochs: this.storeEpochs,
      maxEpochs: Math.min(this.maxEpochs, walrusMax),
    });
  }

  /** Relayer-side cap on a committed storage duration (WALRUS_MAX_EPOCHS). */
  get maxStoreEpochs(): number {
    return this.maxEpochs;
  }

  /** Walrus's own limit on how many epochs ahead storage can be bought. */
  private async maxEpochsAhead(): Promise<number> {
    const sys = await this.sui.getWalrusClient().walrus.systemState();
    const max = Number(sys.future_accounting?.length);
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Walrus system state has no valid max_epochs_ahead (${max})`);
    }
    return max;
  }

  /**
   * Store `data` on Walrus for `epochs` epochs. `epochs` is the intent's resolved
   * committed duration (see resolveStoreEpochs), never a global setting, so the
   * stored end epoch covers what the user committed and paid for.
   *
   * With a `checkpoint`, the write is resumable (#568): writeBlob registers and
   * pays for the blob before uploading it, so a failed upload retried from
   * scratch would register and pay again. The registered/uploaded step is saved
   * and a retry continues from it. Outage failures throw WalrusUnavailableError.
   */
  async upload(
    data: Buffer,
    epochs: number,
    checkpoint?: UploadCheckpoint,
  ): Promise<WalrusBlobInfo> {
    if (!Number.isInteger(epochs) || epochs < 1) {
      throw new Error(`Invalid Walrus store epochs: ${epochs}`);
    }
    const walrusClient = this.sui.getWalrusClient();
    const signer = this.sui.getSigner();
    const owner = this.sui.getAddress();

    this.logger.log(`Uploading ${data.length} bytes to Walrus via SDK for ${epochs} epochs...`);

    // The Walrus SDK caches system state (storage price, current epoch) and only
    // auto-refreshes it for readBlob, never for writeBlob. In a long-running
    // relayer that cache goes stale at each Walrus epoch rollover (~daily on
    // testnet), and writeBlob then computes its storage-payment PTB from the
    // stale price. Depending on the stale-price arithmetic that PTB aborts with
    // a different signature each epoch -- balance::split ENotEnough (code 2) or
    // balance::destroy_zero ENonZero (code 0) -- which made signature-matching a
    // whack-a-mole that flatlined the canary at every rollover.
    //
    // Reset the cache before every upload so the payment is always computed from
    // live on-chain state, eliminating the whole class regardless of signature.
    // reset() drops the cache + objectLoader; the cost is one extra systemState()
    // fetch per upload, negligible at our cadence. Done before the resume check,
    // which compares against the live epoch.
    walrusClient.walrus.reset();

    // Updated as steps complete, so the stale-cache retry below also resumes.
    let resume = await this.usableResume(checkpoint, epochs);
    const onStep = async (step: WriteBlobStep) => {
      if (step.step !== 'registered' && step.step !== 'uploaded') return;
      resume = step;
      await checkpoint?.save(JSON.stringify(step));
    };
    const writeBlob = () =>
      walrusClient.walrus.writeBlob({
        blob: new Uint8Array(data),
        deletable: true,
        epochs,
        signer,
        owner,
        resume,
        onStep,
      });

    let result: Awaited<ReturnType<typeof writeBlob>>;
    try {
      result = await writeBlob();
    } catch (err) {
      if (isWalrusOutage(err)) throw new WalrusUnavailableError(err);
      // Backstop: a rollover can still land in the window between the reset above
      // and the write. Retry once for that stale-cache signature only. writeBlob
      // is NOT idempotent: a late-stage failure (after the blob was registered
      // on-chain) would, on a blind retry, mint a second blob object and pay
      // storage twice. For any other error we propagate so the intent fails loudly.
      if (!this.isStaleCacheError(err)) throw err;
      this.logger.warn(
        `Walrus upload failed with a stale-cache signature (likely Walrus epoch change), ` +
          `resetting SDK cache and retrying once: ${err}`,
      );
      walrusClient.walrus.reset();
      try {
        result = await writeBlob();
      } catch (retryErr) {
        if (isWalrusOutage(retryErr)) throw new WalrusUnavailableError(retryErr);
        throw retryErr;
      }
    }

    this.logger.log(`Walrus upload complete: blobId=${result.blobId}`);

    // Recompute the exact WAL charge from the fresh system state the write paid
    // against. walrusClient caches systemState from the write we just ran, so
    // reading it back reflects the same epoch/prices, not a stale snapshot. If
    // this fails we surface undefined ("unknown cost"), never a fabricated zero.
    const walCostMist = await this.computeWalCost(data.length, epochs, walrusClient);

    return {
      blobId: result.blobId,
      suiObjectId: result.blobObject.id,
      endEpoch: result.blobObject.storage.end_epoch,
      walCostMist,
    };
  }

  /**
   * The saved checkpoint, if it can still complete this store. A registered blob
   * covers the epochs it was registered for, counted from the epoch it was
   * registered in. execute_store requires current epoch + committed epochs, so
   * once a Walrus epoch passes the old registration falls short and would make
   * execute_store abort after the WAL is spent. Such a checkpoint (or one whose
   * object can no longer be read) is discarded, and the store registers afresh.
   */
  private async usableResume(
    checkpoint: UploadCheckpoint | undefined,
    epochs: number,
  ): Promise<WriteBlobStep | undefined> {
    if (!checkpoint?.resume) return undefined;
    let step: WriteBlobStep;
    try {
      step = JSON.parse(checkpoint.resume) as WriteBlobStep;
    } catch {
      this.logger.warn('Discarding unparseable Walrus resume checkpoint');
      await checkpoint.save(null);
      return undefined;
    }
    if (step.step !== 'registered' && step.step !== 'uploaded') {
      await checkpoint.save(null);
      return undefined;
    }

    const walrusClient = this.sui.getWalrusClient();
    let endEpoch: number;
    let currentEpoch: number;
    try {
      const [blobObject, sys] = await Promise.all([
        walrusClient.walrus.getBlobObject(step.blobObjectId),
        walrusClient.walrus.systemState(),
      ]);
      endEpoch = Number(blobObject.storage.end_epoch);
      currentEpoch = Number(sys.committee.epoch);
    } catch (err) {
      // An outage here must not discard a still-good registration.
      if (isWalrusOutage(err)) throw new WalrusUnavailableError(err);
      this.logger.warn(
        `Discarding Walrus resume for blob object ${step.blobObjectId} (unreadable): ${err}`,
      );
      await checkpoint.save(null);
      return undefined;
    }

    if (endEpoch < currentEpoch + epochs) {
      this.logger.warn(
        `Discarding Walrus resume for blob object ${step.blobObjectId}: it ends at epoch ` +
          `${endEpoch}, but storing for ${epochs} epochs from epoch ${currentEpoch} needs ` +
          `${currentEpoch + epochs}. Registering a new blob.`,
      );
      await checkpoint.save(null);
      return undefined;
    }
    this.logger.log(
      `Resuming Walrus write of blob object ${step.blobObjectId} from step "${step.step}" (no re-register)`,
    );
    return step;
  }

  /**
   * Compute the FROST cost of the store we just performed, from the live system
   * state (shard count + storage/write prices) the write used. Returns undefined
   * rather than throwing so a metering hiccup never fails an otherwise-good store;
   * the caller records it only when defined and treats undefined as unknown.
   */
  private async computeWalCost(
    dataLength: number,
    epochs: number,
    walrusClient: ReturnType<SuiService['getWalrusClient']>,
  ): Promise<bigint | undefined> {
    try {
      const state = await this.readSystemState(walrusClient);
      return computeWalCost(dataLength, epochs, state).totalCostFrost;
    } catch (err) {
      this.logger.warn(`Could not compute WAL storage cost (recording unknown): ${err}`);
      return undefined;
    }
  }

  /**
   * Estimate the WAL storage cost (FROST) for a blob of the given size WITHOUT
   * storing it, against fresh on-chain state. Used by the quote engine. Unlike
   * the metering hook this fails loud: a quote must never be built on a fabricated
   * or unknown cost. Pass the same epochs the store will use; omitting them uses
   * the legacy WALRUS_STORE_EPOCHS default.
   */
  async estimateWalCostFrost(byteLength: number, epochs?: number): Promise<bigint> {
    const walrusClient = this.sui.getWalrusClient();
    walrusClient.walrus.reset();
    const state = await this.readSystemState(walrusClient);
    return computeWalCost(byteLength, epochs ?? this.storeEpochs, state).totalCostFrost;
  }

  private async readSystemState(
    walrusClient: ReturnType<SuiService['getWalrusClient']>,
  ): Promise<WalrusSystemState> {
    const sys = await walrusClient.walrus.systemState();
    return {
      nShards: Number(sys.committee.n_shards),
      storagePricePerUnitSize: BigInt(sys.storage_price_per_unit_size),
      writePricePerUnitSize: BigInt(sys.write_price_per_unit_size),
    };
  }

  /**
   * Whether a writeBlob error looks like the stale-cache / epoch-rollover abort
   * rather than a generic/transient failure. The stale storage-payment PTB aborts
   * in 0x2::balance with one of two signatures depending on the price arithmetic:
   * balance::split ENotEnough (code 2) or balance::destroy_zero ENonZero (code 0).
   * The SDK's own BehindCurrentEpoch signal is the same condition surfaced early.
   * Only these are safe to reset-and-retry, since the payment math is what went
   * stale. We match the balance function names explicitly (abort code 0 is too
   * generic across Move to key on alone).
   */
  private isStaleCacheError(err: unknown): boolean {
    const msg = String((err as { message?: unknown })?.message ?? err);
    return (
      msg.includes('balance::split') ||
      msg.includes('balance::destroy_zero') ||
      msg.includes('BehindCurrentEpoch') ||
      /MoveAbort.*\bcode:?\s*2\b/.test(msg)
    );
  }
}
