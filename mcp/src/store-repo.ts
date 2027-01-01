import type pg from 'pg';

/**
 * Persistence of user stores and the per-user allowance. A row is created when
 * a store is reserved (before any spend) and walks the status machine below.
 * `counted` is what the allowance sums: a store that fails before its intent is
 * submitted is released (counted = false) so it does not use up the user's
 * allowance; one that fails after submit stays counted because it cost gas.
 *
 *   reserved -> funding -> submitting -> submitted -> uploaded -> proven
 *        \________\____________\____________\___________\-> failed
 */
export type StoreStatus = 'reserved' | 'funding' | 'submitting' | 'submitted' | 'uploaded' | 'proven' | 'failed';

export type StoreSource = 'text' | 'url' | 'file';

export interface StoreRecord {
  id: number;
  userId: number;
  status: StoreStatus;
  counted: boolean;
  source: StoreSource;
  filename: string | null;
  mimeType: string | null;
  size: number | null;
  intentId: string | null;
  txHash: string | null;
  totalWei: string | null;
  blobId: string | null;
  endEpoch: number | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewStore {
  source: StoreSource;
  filename: string | null;
  mimeType: string;
  size: number;
  bytes: Uint8Array;
}

export type StorePatch = Partial<
  Pick<StoreRecord, 'status' | 'intentId' | 'txHash' | 'totalWei' | 'blobId' | 'endEpoch' | 'error'>
> & { dropBytes?: boolean };

export interface StoreRepo {
  /** Atomically reserve one store, or null when the user has used `limit`. */
  reserve(userId: number, limit: number, store: NewStore): Promise<StoreRecord | null>;
  update(id: number, patch: StorePatch): Promise<void>;
  /** Fail a store that never reached the chain and give the allowance back. */
  release(id: number, error: string): Promise<void>;
  /** A user's store by row id or intent id. */
  get(userId: number, ref: string): Promise<StoreRecord | null>;
  listByUser(userId: number): Promise<StoreRecord[]>;
  /** Any user's store by intent id (for the public receipt page). */
  getByIntent(intentId: string): Promise<StoreRecord | null>;
  countUsed(userId: number): Promise<number>;
  /** Stores a restart must pick up again (submitted or uploaded, not final). */
  inFlight(): Promise<StoreRecord[]>;
  /** Stores interrupted before submit (a restart cannot know if a tx went out). */
  interruptedBeforeSubmit(): Promise<StoreRecord[]>;
  bytesOf(id: number): Promise<Uint8Array | null>;
}

const COLUMNS = `id, user_id, status, counted, source, filename, mime_type, size, intent_id, tx_hash,
  total_wei, blob_id, end_epoch, error, created_at, updated_at`;

function toRecord(r: Record<string, unknown>): StoreRecord {
  return {
    id: r.id as number,
    userId: r.user_id as number,
    status: r.status as StoreStatus,
    counted: r.counted as boolean,
    source: r.source as StoreSource,
    filename: (r.filename as string | null) ?? null,
    mimeType: (r.mime_type as string | null) ?? null,
    size: (r.size as number | null) ?? null,
    intentId: (r.intent_id as string | null) ?? null,
    txHash: (r.tx_hash as string | null) ?? null,
    totalWei: (r.total_wei as string | null) ?? null,
    blobId: (r.blob_id as string | null) ?? null,
    endEpoch: r.end_epoch == null ? null : Number(r.end_epoch),
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

export class PgStoreRepo implements StoreRepo {
  constructor(private readonly pool: pg.Pool) {}

  async reserve(userId: number, limit: number, s: NewStore): Promise<StoreRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the user row so two concurrent reserves cannot both pass the count.
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const used = await client.query('SELECT count(*)::int AS n FROM stores WHERE user_id = $1 AND counted', [userId]);
      if ((used.rows[0].n as number) >= limit) {
        await client.query('ROLLBACK');
        return null;
      }
      const res = await client.query(
        `INSERT INTO stores (user_id, status, source, filename, mime_type, size, bytes)
         VALUES ($1, 'reserved', $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
        [userId, s.source, s.filename, s.mimeType, s.size, Buffer.from(s.bytes)],
      );
      await client.query('COMMIT');
      return toRecord(res.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async update(id: number, p: StorePatch): Promise<void> {
    const sets: string[] = ['updated_at = now()'];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (p.status !== undefined) set('status', p.status);
    if (p.intentId !== undefined) set('intent_id', p.intentId);
    if (p.txHash !== undefined) set('tx_hash', p.txHash);
    if (p.totalWei !== undefined) set('total_wei', p.totalWei);
    if (p.blobId !== undefined) set('blob_id', p.blobId);
    if (p.endEpoch !== undefined) set('end_epoch', p.endEpoch);
    if (p.error !== undefined) set('error', p.error);
    if (p.dropBytes) sets.push('bytes = NULL');
    vals.push(id);
    await this.pool.query(`UPDATE stores SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  }

  async release(id: number, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE stores SET status = 'failed', counted = false, error = $2, bytes = NULL, updated_at = now() WHERE id = $1`,
      [id, error],
    );
  }

  async get(userId: number, ref: string): Promise<StoreRecord | null> {
    const byId = /^\d+$/.test(ref);
    const res = await this.pool.query(
      `SELECT ${COLUMNS} FROM stores WHERE user_id = $1 AND ${byId ? 'id = $2::int' : 'lower(intent_id) = lower($2)'}`,
      [userId, ref],
    );
    return res.rows[0] ? toRecord(res.rows[0]) : null;
  }

  async getByIntent(intentId: string): Promise<StoreRecord | null> {
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM stores WHERE lower(intent_id) = lower($1)`, [intentId]);
    return res.rows[0] ? toRecord(res.rows[0]) : null;
  }

  async listByUser(userId: number): Promise<StoreRecord[]> {
    const res = await this.pool.query(
      `SELECT ${COLUMNS} FROM stores WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map(toRecord);
  }

  async countUsed(userId: number): Promise<number> {
    const res = await this.pool.query('SELECT count(*)::int AS n FROM stores WHERE user_id = $1 AND counted', [userId]);
    return res.rows[0].n as number;
  }

  async inFlight(): Promise<StoreRecord[]> {
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM stores WHERE status IN ('submitted', 'uploaded')`);
    return res.rows.map(toRecord);
  }

  async interruptedBeforeSubmit(): Promise<StoreRecord[]> {
    const res = await this.pool.query(
      `SELECT ${COLUMNS} FROM stores WHERE status IN ('reserved', 'funding', 'submitting')`,
    );
    return res.rows.map(toRecord);
  }

  async bytesOf(id: number): Promise<Uint8Array | null> {
    const res = await this.pool.query('SELECT bytes FROM stores WHERE id = $1', [id]);
    const b = res.rows[0]?.bytes as Buffer | null | undefined;
    return b ? new Uint8Array(b) : null;
  }
}
