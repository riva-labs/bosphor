import { checkContent } from './content.ts';
import type { NewStore, StoreRecord, StoreRepo, StoreSource } from './store-repo.ts';

/**
 * Runs a user's store end to end with the Bosphor SDK priced flow, from the
 * user's own burner wallet: validate -> reserve allowance -> fund -> encode ->
 * quote -> submit (pays) -> upload bytes -> await proof. The steps after the
 * reservation run in the background so a slow chain never times out a tool
 * call; `startStore` waits a bounded time for progress and returns the record.
 */

/** The slice of the SDK EVM client the service drives. */
export interface BosphorClientLike {
  encode(data: Uint8Array): Promise<EncodedLike>;
  priceQuote(encoded: EncodedLike): Promise<{ escrowNative: bigint; forwardNative: bigint; totalNative: bigint }>;
  submitPaid(
    encoded: EncodedLike,
    quote: { escrowNative: bigint; forwardNative: bigint; totalNative: bigint },
  ): Promise<{ intentId: string; txHash: string }>;
  upload(intentId: `0x${string}`, data: Uint8Array): Promise<void>;
  awaitProof(intentId: `0x${string}`, opts: { timeoutMs: number }): Promise<{ blobId: string; endEpoch: bigint }>;
}

// The encoded intent is opaque to the service; it is handed back to the client.
export type EncodedLike = object;

export interface UserWallet {
  address: string;
  client: BosphorClientLike;
}

export interface WalletProvider {
  /** The user's burner wallet and an SDK client bound to it (created on first use). */
  forUser(userId: number): Promise<UserWallet>;
}

export interface Funder {
  /** Make sure `address` can pay `valueWei` plus gas; may send a faucet transfer. */
  ensureFunds(address: string, valueWei: bigint, remainingStores: number): Promise<void>;
}

export interface StoreServiceOptions {
  repo: StoreRepo;
  wallets: WalletProvider;
  funder: Funder;
  /** Stores per user, in total (the default). */
  limit: number;
  /** A user's own limit when one is set (null keeps the default). */
  limitOf?: (userId: number) => Promise<number | null>;
  maxBytes: number;
  proofTimeoutMs: number;
  /** How long startStore waits for the intent to be submitted before returning. */
  waitForSubmitMs: number;
  /** Attempts at submit when gas estimation fails before anything is sent (default 4). */
  submitAttempts?: number;
  /** Delay between those attempts (default 3 s). */
  submitRetryDelayMs?: number;
  log?: (msg: string) => void;
  onEvent?: (event: 'reserved' | 'submitted' | 'proven' | 'failed') => void;
}

export class StoreRejectedError extends Error {}

export interface StoreInput {
  source: StoreSource;
  filename: string | null;
  bytes: Uint8Array;
}

export class StoreService {
  private readonly running = new Map<number, Promise<void>>();
  /** Per-user chain that serializes funding and submit (one wallet, one nonce). */
  private readonly userLocks = new Map<number, Promise<unknown>>();

  constructor(private readonly o: StoreServiceOptions) {}

  /** The user's store limit: their own when set, else the default. */
  async limit(userId: number): Promise<number> {
    return (await this.o.limitOf?.(userId)) ?? this.o.limit;
  }

  async remaining(userId: number): Promise<number> {
    return Math.max(0, (await this.limit(userId)) - (await this.o.repo.countUsed(userId)));
  }

  /**
   * Validate and reserve, start the pipeline, then (unless `wait` is false) wait
   * up to `waitForSubmitMs` for the intent to reach the chain. Throws
   * StoreRejectedError for inputs and allowance problems (nothing was spent).
   */
  async startStore(userId: number, input: StoreInput, opts: { wait?: boolean } = {}): Promise<StoreRecord> {
    const check = checkContent(input.bytes, this.o.maxBytes);
    if (!check.ok) throw new StoreRejectedError(check.reason);
    const newStore: NewStore = {
      source: input.source,
      filename: input.filename,
      mimeType: check.mimeType,
      size: check.size,
      bytes: input.bytes,
    };
    const limit = await this.limit(userId);
    const rec = await this.o.repo.reserve(userId, limit, newStore);
    if (!rec) {
      throw new StoreRejectedError(
        `You have used all ${limit} stores of the developer trial. Thank you for trying Bosphor!`,
      );
    }
    this.o.onEvent?.('reserved');
    const job = this.run(rec.id, userId, input.bytes).finally(() => this.running.delete(rec.id));
    this.running.set(rec.id, job);
    if (opts.wait === false) return rec;
    await Promise.race([job, this.waitUntilSubmitted(userId, rec.id)]);
    return (await this.o.repo.get(userId, String(rec.id)))!;
  }

  /** Resume work a restart interrupted. Call once at startup. */
  async resume(): Promise<void> {
    for (const s of await this.o.repo.interruptedBeforeSubmit()) {
      if (s.status === 'submitting') {
        // The submit transaction may or may not have gone out: keep it counted.
        await this.o.repo.update(s.id, {
          status: 'failed',
          error: 'The service restarted while submitting this store. It may not have reached the chain.',
          dropBytes: true,
        });
      } else {
        await this.o.repo.release(s.id, 'The service restarted before this store was paid. It was not charged.');
      }
    }
    for (const s of await this.o.repo.inFlight()) {
      const job = this.finish(s).finally(() => this.running.delete(s.id));
      this.running.set(s.id, job);
    }
  }

  /** Wait for every background job (tests and graceful shutdown). */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  private async run(id: number, userId: number, bytes: Uint8Array): Promise<void> {
    const { repo } = this.o;
    let submitted = false;
    try {
      const wallet = await this.o.wallets.forUser(userId);
      const encoded = await wallet.client.encode(bytes);
      const quote = await wallet.client.priceQuote(encoded);
      // Several stores of one user share a wallet: fund and submit them one at a
      // time so they never race on its nonce or on the balance check.
      const { intentId, txHash } = await this.withUserLock(userId, async () => {
        await repo.update(id, { status: 'funding', totalWei: quote.totalNative.toString() });
        await this.o.funder.ensureFunds(wallet.address, quote.totalNative, await this.remaining(userId) + 1);
        await repo.update(id, { status: 'submitting' });
        const sent = await this.submitWithRetry(wallet.client, encoded, quote);
        submitted = true;
        await repo.update(id, { status: 'submitted', intentId: sent.intentId, txHash: sent.txHash });
        return sent;
      });
      this.o.onEvent?.('submitted');
      await this.finishWith(wallet.client, id, intentId as `0x${string}`, bytes);
    } catch (err) {
      const message = errorMessage(err);
      this.o.log?.(`store ${id} failed: ${message}`);
      this.o.onEvent?.('failed');
      if (submitted) await repo.update(id, { status: 'failed', error: message, dropBytes: true });
      else await repo.release(id, message);
    }
  }

  private withUserLock<T>(userId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.userLocks.get(userId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.userLocks.set(userId, tail);
    void tail.then(() => {
      if (this.userLocks.get(userId) === tail) this.userLocks.delete(userId);
    });
    return next;
  }

  /**
   * A load-balanced public RPC can estimate gas on a backend that has not yet
   * seen the faucet transfer, so the freshly funded wallet looks empty and the
   * estimate reverts with no data. Nothing was broadcast at that point, so the
   * submit is safe to repeat. Any other failure (after broadcast) is not retried.
   */
  private async submitWithRetry(
    client: BosphorClientLike,
    encoded: EncodedLike,
    quote: Awaited<ReturnType<BosphorClientLike['priceQuote']>>,
  ): Promise<{ intentId: string; txHash: string }> {
    const attempts = this.o.submitAttempts ?? 4;
    for (let i = 1; ; i++) {
      try {
        return await client.submitPaid(encoded, quote);
      } catch (err) {
        if (i >= attempts || !failedBeforeBroadcast(err)) throw err;
        this.o.log?.(`submit attempt ${i} failed at gas estimation, retrying: ${errorMessage(err)}`);
        await new Promise((r) => setTimeout(r, this.o.submitRetryDelayMs ?? 3_000));
      }
    }
  }

  private async finish(s: StoreRecord): Promise<void> {
    try {
      const wallet = await this.o.wallets.forUser(s.userId);
      const bytes = s.status === 'submitted' ? await this.o.repo.bytesOf(s.id) : null;
      if (s.status === 'submitted' && !bytes) throw new Error('the file bytes were lost before upload');
      await this.finishWith(wallet.client, s.id, s.intentId as `0x${string}`, bytes);
    } catch (err) {
      this.o.onEvent?.('failed');
      await this.o.repo.update(s.id, { status: 'failed', error: errorMessage(err), dropBytes: true });
    }
  }

  /** Upload (when bytes are given) then wait for the proof. Errors propagate. */
  private async finishWith(
    client: BosphorClientLike,
    id: number,
    intentId: `0x${string}`,
    bytes: Uint8Array | null,
  ): Promise<void> {
    if (bytes) {
      await client.upload(intentId, bytes);
      await this.o.repo.update(id, { status: 'uploaded', dropBytes: true });
    }
    const proof = await client.awaitProof(intentId, { timeoutMs: this.o.proofTimeoutMs });
    await this.o.repo.update(id, { status: 'proven', blobId: proof.blobId, endEpoch: Number(proof.endEpoch) });
    this.o.onEvent?.('proven');
  }

  private async waitUntilSubmitted(userId: number, id: number): Promise<void> {
    const until = Date.now() + this.o.waitForSubmitMs;
    while (Date.now() < until) {
      const r = await this.o.repo.get(userId, String(id));
      if (!r || ['submitted', 'uploaded', 'proven', 'failed'].includes(r.status)) return;
      await new Promise((res) => setTimeout(res, 250));
    }
  }
}

/** True for an ethers error raised while estimating gas, before any broadcast. */
export function failedBeforeBroadcast(err: unknown): boolean {
  const e = err as { code?: unknown; action?: unknown; message?: unknown } | null;
  if (e?.action === 'estimateGas') return e.code === 'CALL_EXCEPTION' || e.code === 'INSUFFICIENT_FUNDS';
  // Wrapped errors keep ethers' message, which names the action.
  return typeof e?.message === 'string' && e.message.includes('action="estimateGas"');
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
