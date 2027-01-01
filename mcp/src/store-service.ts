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
  /** Stores per user, in total. */
  limit: number;
  maxBytes: number;
  proofTimeoutMs: number;
  /** How long startStore waits for the intent to be submitted before returning. */
  waitForSubmitMs: number;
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

  constructor(private readonly o: StoreServiceOptions) {}

  async remaining(userId: number): Promise<number> {
    return Math.max(0, this.o.limit - (await this.o.repo.countUsed(userId)));
  }

  /**
   * Validate and reserve, start the pipeline, then wait up to `waitForSubmitMs`
   * for the intent to reach the chain. Throws StoreRejectedError for inputs and
   * allowance problems (nothing was spent).
   */
  async startStore(userId: number, input: StoreInput): Promise<StoreRecord> {
    const check = checkContent(input.bytes, this.o.maxBytes);
    if (!check.ok) throw new StoreRejectedError(check.reason);
    const newStore: NewStore = {
      source: input.source,
      filename: input.filename,
      mimeType: check.mimeType,
      size: check.size,
      bytes: input.bytes,
    };
    const rec = await this.o.repo.reserve(userId, this.o.limit, newStore);
    if (!rec) {
      throw new StoreRejectedError(
        `You have used all ${this.o.limit} stores of the developer trial. Thank you for trying Bosphor!`,
      );
    }
    this.o.onEvent?.('reserved');
    const job = this.run(rec.id, userId, input.bytes).finally(() => this.running.delete(rec.id));
    this.running.set(rec.id, job);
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
      await repo.update(id, { status: 'funding', totalWei: quote.totalNative.toString() });
      await this.o.funder.ensureFunds(wallet.address, quote.totalNative, await this.remaining(userId) + 1);
      await repo.update(id, { status: 'submitting' });
      const { intentId, txHash } = await wallet.client.submitPaid(encoded, quote);
      submitted = true;
      await repo.update(id, { status: 'submitted', intentId, txHash });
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

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
