import { randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Short-lived, single-use upload slots for the in-chat file picker. The widget
 * runs in the host's sandbox and cannot carry the user's MCP token, so the
 * server hands it an unguessable slot id bound to the user; the widget PUTs the
 * bytes there, then asks the server (through the host) to store that slot.
 */
export const UPLOAD_TTL_MS = 15 * 60_000;

export class UploadSlots {
  constructor(private readonly pool: pg.Pool) {}

  async create(userId: number): Promise<{ id: string; expiresAt: Date }> {
    const id = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
    await this.pool.query('INSERT INTO uploads (id, user_id, expires_at) VALUES ($1, $2, $3)', [id, userId, expiresAt]);
    return { id, expiresAt };
  }

  /** Fill an open slot once. Returns false when the slot is unknown, expired or already filled. */
  async fill(id: string, bytes: Uint8Array, filename: string | null): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE uploads SET bytes = $2, filename = $3
       WHERE id = $1 AND bytes IS NULL AND used_at IS NULL AND expires_at > now()`,
      [id, Buffer.from(bytes), filename],
    );
    return res.rowCount === 1;
  }

  /** Take a filled slot for this user (single use). */
  async take(id: string, userId: number): Promise<{ bytes: Uint8Array; filename: string | null } | null> {
    const res = await this.pool.query(
      `UPDATE uploads SET used_at = now()
       WHERE id = $1 AND user_id = $2 AND bytes IS NOT NULL AND used_at IS NULL AND expires_at > now()
       RETURNING bytes, filename`,
      [id, userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    await this.pool.query('UPDATE uploads SET bytes = NULL WHERE id = $1', [id]);
    return { bytes: new Uint8Array(row.bytes as Buffer), filename: (row.filename as string | null) ?? null };
  }

  async purgeExpired(): Promise<void> {
    await this.pool.query('DELETE FROM uploads WHERE expires_at < now() - interval \'1 day\'');
  }
}
