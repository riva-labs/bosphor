import type { NewStore, StorePatch, StoreRecord, StoreRepo } from './store-repo.ts';

/** In-memory StoreRepo with the same semantics as PgStoreRepo, for tests. */
export class MemoryStoreRepo implements StoreRepo {
  readonly rows: (StoreRecord & { bytes: Uint8Array | null })[] = [];

  async reserve(userId: number, limit: number, s: NewStore): Promise<StoreRecord | null> {
    if ((await this.countUsed(userId)) >= limit) return null;
    const now = new Date();
    const row = {
      id: this.rows.length + 1,
      userId,
      status: 'reserved' as const,
      counted: true,
      source: s.source,
      filename: s.filename,
      mimeType: s.mimeType,
      size: s.size,
      intentId: null,
      txHash: null,
      totalWei: null,
      blobId: null,
      endEpoch: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      bytes: s.bytes,
    };
    this.rows.push(row);
    return strip(row);
  }

  async update(id: number, p: StorePatch): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    const { dropBytes, ...fields } = p;
    Object.assign(row, fields, { updatedAt: new Date() });
    if (dropBytes) row.bytes = null;
  }

  async release(id: number, error: string): Promise<void> {
    const row = this.rows.find((r) => r.id === id)!;
    Object.assign(row, { status: 'failed', counted: false, error, bytes: null });
  }

  async get(userId: number, ref: string): Promise<StoreRecord | null> {
    const row = this.rows.find(
      (r) => r.userId === userId && (String(r.id) === ref || r.intentId?.toLowerCase() === ref.toLowerCase()),
    );
    return row ? strip(row) : null;
  }

  async getByIntent(intentId: string): Promise<StoreRecord | null> {
    const row = this.rows.find((r) => r.intentId?.toLowerCase() === intentId.toLowerCase());
    return row ? strip(row) : null;
  }

  async listByUser(userId: number): Promise<StoreRecord[]> {
    return this.rows.filter((r) => r.userId === userId).reverse().map(strip);
  }

  async countUsed(userId: number): Promise<number> {
    return this.rows.filter((r) => r.userId === userId && r.counted).length;
  }

  async inFlight(): Promise<StoreRecord[]> {
    return this.rows.filter((r) => r.status === 'submitted' || r.status === 'uploaded').map(strip);
  }

  async interruptedBeforeSubmit(): Promise<StoreRecord[]> {
    return this.rows.filter((r) => ['reserved', 'funding', 'submitting'].includes(r.status)).map(strip);
  }

  async bytesOf(id: number): Promise<Uint8Array | null> {
    return this.rows.find((r) => r.id === id)?.bytes ?? null;
  }
}

function strip(row: StoreRecord & { bytes: Uint8Array | null }): StoreRecord {
  const { bytes: _bytes, ...rec } = row;
  return { ...rec };
}
