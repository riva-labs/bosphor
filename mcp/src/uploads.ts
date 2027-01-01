import { randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Uploads from the in-chat file picker. The picker runs in the host's sandbox
 * and cannot carry the user's MCP token, so opening it creates an upload
 * session: an unguessable token bound to the user, good for a day and for any
 * number of files. Each file sent to the session becomes its own single-use
 * upload, which the picker then asks the server (through the host) to store.
 * The store allowance, not the session, limits how much a user can store.
 */
export const SESSION_TTL_MS = 24 * 3_600_000;
const FILE_TTL_MS = 3_600_000;

export class Uploads {
  constructor(private readonly pool: pg.Pool) {}

  async createSession(userId: number): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.pool.query('INSERT INTO upload_sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [
      token,
      userId,
      expiresAt,
    ]);
    return { token, expiresAt };
  }

  /** Add a file to a live session. Returns its upload id, or null for an unknown or expired session. */
  async addFile(token: string, bytes: Uint8Array, filename: string | null): Promise<string | null> {
    const session = await this.pool.query(
      'SELECT user_id FROM upload_sessions WHERE token = $1 AND expires_at > now()',
      [token],
    );
    const userId = session.rows[0]?.user_id as number | undefined;
    if (userId === undefined) return null;
    const id = randomBytes(24).toString('base64url');
    await this.pool.query(
      'INSERT INTO uploads (id, user_id, filename, bytes, expires_at, session_token) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, userId, filename, Buffer.from(bytes), new Date(Date.now() + FILE_TTL_MS), token],
    );
    return id;
  }

  /** Take an uploaded file for this user (single use). */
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

  /**
   * The newest unused file of a session. Serves the first picker version, which
   * sent the session token as its upload id and stored one file at a time.
   */
  async takeLatestOfSession(token: string, userId: number): Promise<{ bytes: Uint8Array; filename: string | null } | null> {
    const res = await this.pool.query(
      `SELECT id FROM uploads WHERE session_token = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()
       ORDER BY expires_at DESC LIMIT 1`,
      [token, userId],
    );
    const id = res.rows[0]?.id as string | undefined;
    return id ? this.take(id, userId) : null;
  }

  async purgeExpired(): Promise<void> {
    await this.pool.query("DELETE FROM uploads WHERE expires_at < now() - interval '1 day'");
    await this.pool.query("DELETE FROM upload_sessions WHERE expires_at < now() - interval '1 day'");
  }
}
