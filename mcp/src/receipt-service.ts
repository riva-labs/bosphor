import type { Hop, ProgressLinks } from './progress.ts';
import { storeProgress } from './progress.ts';
import type { ReceiptData, ReceiptPayment } from './receipt.ts';
import type { StoreRecord } from './store-repo.ts';

export interface TimedHop extends Hop {
  timestamp?: number;
}

export interface ReceiptSources {
  getByIntent(intentId: string): Promise<StoreRecord | null>;
  /** The payment as read from Sepolia, or null when the node does not know the tx yet. */
  payment(txHash: string): Promise<ReceiptPayment | null>;
  hops(intentId: string): Promise<TimedHop[] | null>;
  readBlob(blobId: string): Promise<Uint8Array>;
  links: ProgressLinks & { evmTx: (h: string) => string };
}

const INTENT_ID = /^0x[0-9a-fA-F]{64}$/;

/** Assembles the public receipt of a store from our records, the chain and the relayer. */
export class ReceiptService {
  // Confirmed payments never change, so they are read from the chain once.
  private readonly payments = new Map<string, ReceiptPayment>();

  constructor(private readonly src: ReceiptSources) {}

  async data(intentId: string): Promise<ReceiptData | null> {
    if (!INTENT_ID.test(intentId)) return null;
    const s = await this.src.getByIntent(intentId);
    if (!s || !s.intentId) return null;
    // The relayer's recent feed gives each hop's time; an older store may have
    // dropped out of it, and then the steps come from our own record alone.
    const allHops = (await this.src.hops(intentId).catch(() => null)) ?? [];
    const start = allHops.find((h) => h.hop === 'submitted')?.timestamp;
    const hopOffsets: ReceiptData['hopOffsets'] = {};
    if (start != null) for (const h of allHops) if (h.timestamp != null) hopOffsets[h.hop as keyof typeof hopOffsets] = h.timestamp - start;
    return {
      intentId: s.intentId,
      filename: s.filename,
      mimeType: s.mimeType,
      size: s.size,
      status: s.status === 'proven' ? 'proven' : s.status === 'failed' ? 'failed' : 'in_progress',
      error: s.error,
      endEpoch: s.endEpoch,
      blobId: s.blobId,
      txHash: s.txHash,
      payment: s.txHash ? await this.paymentOf(s.txHash) : null,
      steps: storeProgress(s, allHops, this.src.links),
      hopOffsets,
      links: {
        etherscan: s.txHash ? this.src.links.evmTx(s.txHash) : null,
        walruscan: s.blobId ? this.src.links.walruscanBlob(s.blobId) : null,
      },
    };
  }

  /** The stored file with its real type, so browsers render it instead of downloading it. */
  async file(intentId: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    if (!INTENT_ID.test(intentId)) return null;
    const s = await this.src.getByIntent(intentId);
    if (!s || s.status !== 'proven' || !s.blobId || !s.mimeType) return null;
    return { bytes: await this.src.readBlob(s.blobId), mimeType: s.mimeType };
  }

  private async paymentOf(txHash: string): Promise<ReceiptPayment | null> {
    const cached = this.payments.get(txHash);
    if (cached) return cached;
    const p = await this.src.payment(txHash).catch(() => null);
    if (p && p.status !== 'pending') this.payments.set(txHash, p);
    return p;
  }
}
