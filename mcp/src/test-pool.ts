import { PGlite } from '@electric-sql/pglite';
import type pg from 'pg';
import { migrate } from './db.ts';

/**
 * An in-process Postgres (PGlite) behind the slice of the pg.Pool API the repos
 * use, so repository and flow tests run real SQL without a database server.
 */
export async function testPool(): Promise<pg.Pool> {
  const db = new PGlite();
  const query = async (text: string, values?: unknown[]) => {
    if (!values || values.length === 0) {
      // Multi-statement strings (the schema) go through exec.
      const results = await db.exec(text);
      return { rows: results.at(-1)?.rows ?? [] };
    }
    return db.query(text, values);
  };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client, end: async () => db.close() } as unknown as pg.Pool;
  await migrate(pool);
  return pool;
}
