import { hostname } from 'node:os';
import { StagedIntentStore, PgQueryable } from './staged-intent.store';

/**
 * A behavioural in-memory stand-in for a pg Pool that understands the query
 * shapes StagedIntentStore issues. It models rows in a Map and applies the same
 * semantics real Postgres would (ON CONFLICT with the `state='active'` guard,
 * the atomic claim filter with its lease predicate, SUM over rows that still
 * hold bytes, expiry, purge), so the tests assert behaviour, not SQL strings.
 * Each query() call is atomic, mirroring how the single claim UPDATE (FOR
 * UPDATE SKIP LOCKED) serialises concurrent claimers in real Postgres. Mirrors
 * the FakePool pattern in pg-intent-lifecycle.store.spec.ts.
 */
type Row = Record<string, unknown> & { bytes: Buffer | null };

class FakePool implements PgQueryable {
  readonly rows = new Map<string, Row>();

  async query(text: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    const sql = text.toLowerCase();

    if (sql.includes('create table') || sql.includes('create index') || sql.includes('alter table'))
      return { rows: [] };

    // upsertBytes: a CTE-prefixed INSERT ... SELECT ... ON CONFLICT with an atomic
    // cap guard. markReceived: a plain INSERT ... ON CONFLICT.
    if (sql.startsWith('with capacity as') || sql.startsWith('insert into'))
      return this.upsert(sql, params);

    if (sql.startsWith('delete from')) {
      const cutoff = params[0] as number;
      const purged: Record<string, unknown>[] = [];
      for (const [id, r] of this.rows) {
        if (
          ['done', 'dead', 'expired'].includes(r.state as string) &&
          (r.updated_at as number) < cutoff &&
          // SQL: AND (store_digest IS NULL OR ledgered)
          (r.store_digest == null || r.ledgered === true)
        ) {
          purged.push({ intent_id: id });
          this.rows.delete(id);
        }
      }
      return { rows: purged };
    }

    if (sql.startsWith('update')) return this.update(sql, params);

    if (sql.includes('select bytes from')) {
      const r = this.rows.get(params[0] as string);
      return { rows: r ? [{ bytes: r.bytes }] : [] };
    }

    // stats() aggregate - checked before the plain SUM(size) branch because this
    // query also contains "sum(size)" (as a FILTER'd column).
    if (sql.includes('count(*) filter')) {
      let active = 0;
      let dead = 0;
      let bytes = 0;
      for (const r of this.rows.values()) {
        if (r.state === 'active') active++;
        if (r.state === 'dead') dead++;
        if (r.bytes !== null && r.size != null) bytes += Number(r.size);
      }
      return { rows: [{ active, dead, bytes }] };
    }

    // stagedBytesTotalExcluding($1): SUM over rows with bytes, minus one intent.
    if (sql.includes('sum(size)') && sql.includes('intent_id <> $1')) {
      const exclude = params[0] as string;
      let total = 0;
      for (const r of this.rows.values()) {
        if (r.intent_id === exclude) continue;
        if (r.bytes !== null && r.size != null) total += Number(r.size);
      }
      return { rows: [{ total }] };
    }

    if (sql.includes('sum(size)')) {
      let total = 0;
      for (const r of this.rows.values()) {
        if (r.bytes !== null && r.size != null) total += Number(r.size);
      }
      return { rows: [{ total }] };
    }

    // Byte-recovery claim: received, no bytes, past grace, not expired, not gated.
    if (sql.includes('committed_blob_id is not null')) {
      const now = params[0] as number;
      const grace = params[1] as number;
      const limit = params[2] as number;
      const due = [...this.rows.values()]
        .filter(
          (r) =>
            r.state === 'active' &&
            r.received === true &&
            r.bytes === null &&
            r.committed_blob_id != null &&
            r.walrus_object_id == null &&
            r.store_digest == null &&
            (r.deadline == null || (r.deadline as number) > now) &&
            ((r.bytes_recovery_at as number | null) ?? (r.created_at as number) + grace) <= now,
        )
        .sort((a, b) => (a.created_at as number) - (b.created_at as number))
        .slice(0, limit)
        .map((r) => ({ intent_id: r.intent_id, committed_blob_id: r.committed_blob_id }));
      return { rows: due };
    }

    if (sql.includes('where intent_id = $1')) {
      const r = this.rows.get(params[0] as string);
      return { rows: r ? [this.project(r)] : [] };
    }

    // pendingLedger($1 = limit): completed stores not yet recorded in the ledger.
    if (sql.includes('store_digest is not null and not ledgered')) {
      const limit = params[0] as number;
      const due = [...this.rows.values()]
        .filter((r) => r.store_digest != null && r.ledgered !== true)
        .sort((a, b) => (a.created_at as number) - (b.created_at as number))
        .slice(0, limit)
        .map((r) => this.project(r));
      return { rows: due };
    }

    throw new Error(`unexpected query: ${text}`);
  }

  /** Metadata projection: has_bytes derived, bytes payload withheld (as the store's SELECTs do). */
  private project(r: Row): Record<string, unknown> {
    const { bytes, ...rest } = r;
    return { ...rest, has_bytes: bytes !== null };
  }

  private upsert(sql: string, params: unknown[]): { rows: Record<string, unknown>[] } {
    const id = params[0] as string;
    const existing = this.rows.get(id);
    // Only the CTE-guarded byte upsert carries the cap params; markReceived is a
    // plain INSERT. `isBytes` here means "the byte-buffering upsert".
    const isBytes = sql.startsWith('with capacity as');

    // Atomic admission control (byte upsert only): the cap is evaluated against
    // the staged total EXCLUDING this intent's current contribution, mirroring the
    // real statement's `WHERE bytes IS NOT NULL AND intent_id <> $1`. When the cap
    // would be breached, nothing is written and no row is RETURNINGed (=> the store
    // reports backpressure). Each query() call is atomic, so this models the real
    // single-statement serialisation exactly.
    if (isBytes) {
      const size = params[3] as number;
      const capped = params[5] as boolean;
      const cap = params[6] as number;
      if (capped) {
        let staged = 0;
        for (const r of this.rows.values()) {
          if (r.intent_id === id) continue; // exclude self, as the CTE does
          if (r.bytes !== null && r.size != null) staged += Number(r.size);
        }
        if (staged + size > cap) return { rows: [] }; // cap breached: no write
      }
    }

    if (existing) {
      // ON CONFLICT ... WHERE state='active' - terminal rows are untouched.
      if (existing.state !== 'active') return { rows: [] };
      if (isBytes) {
        existing.bytes = params[1] as Buffer;
        existing.blob_id = params[2] as string;
        existing.size = params[3] as number;
        existing.updated_at = params[4] as number;
        // COALESCE(EXCLUDED.app_id, existing): a re-ingest without an app id
        // (e.g. byte recovery) never clears one recorded earlier.
        existing.app_id = (params[7] as string | null) ?? existing.app_id;
        // COALESCE(existing.deadline, EXCLUDED.deadline): the Sui deadline wins.
        existing.deadline = existing.deadline ?? (params[8] as number | null) ?? null;
        return { rows: [{ intent_id: id }] }; // RETURNING intent_id => accepted
      }
      existing.received = true;
      existing.src_eid = params[1] as number;
      existing.committed_blob_id = params[2] as string;
      existing.deadline = params[3] as number;
      existing.updated_at = params[4] as number;
      // COALESCE(EXCLUDED.delivery_digest, existing): a later event without a
      // digest never clobbers one already captured.
      existing.delivery_digest = (params[5] as string | null) ?? existing.delivery_digest;
      existing.storage_epochs = (params[6] as number | null) ?? existing.storage_epochs;
      return { rows: [{ intent_id: id }] }; // RETURNING intent_id => recorded
    }

    const now = params[4] as number;
    const base: Row = {
      intent_id: id,
      committed_blob_id: null,
      size: null,
      deadline: null,
      src_eid: null,
      received: false,
      bytes: null,
      blob_id: null,
      walrus_object_id: null,
      walrus_blob_id: null,
      end_epoch: null,
      storage_epochs: null,
      store_digest: null,
      delivery_digest: null,
      bytes_recovery_at: null,
      returned: false,
      state: 'active',
      attempts: 0,
      next_attempt_at: now,
      claimed_by: null,
      lease_expires_at: null,
      app_id: null,
      stored_at: null,
      ledgered: false,
      walrus_resume: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    };
    if (isBytes) {
      base.bytes = params[1] as Buffer;
      base.blob_id = params[2] as string;
      base.size = params[3] as number;
      base.app_id = (params[7] as string | null) ?? null;
      base.deadline = (params[8] as number | null) ?? null;
      this.rows.set(id, base);
      return { rows: [{ intent_id: id }] }; // RETURNING intent_id => accepted
    }
    base.received = true;
    base.src_eid = params[1] as number;
    base.committed_blob_id = params[2] as string;
    base.deadline = params[3] as number;
    base.delivery_digest = (params[5] as string | null) ?? null;
    base.storage_epochs = (params[6] as number | null) ?? null;
    this.rows.set(id, base);
    return { rows: [{ intent_id: id }] }; // RETURNING intent_id => recorded
  }

  private update(sql: string, params: unknown[]): { rows: Record<string, unknown>[] } {
    // Un-received expiry: no deadline exists yet, so it scans by created_at.
    if (sql.includes("state = 'expired'") && sql.includes('received = false')) {
      const cutoff = params[0] as number;
      const expired: Record<string, unknown>[] = [];
      for (const [id, r] of this.rows) {
        if (
          r.state === 'active' &&
          r.received === false &&
          r.deadline == null &&
          (r.created_at as number) < cutoff
        ) {
          r.state = 'expired';
          r.bytes = null;
          r.updated_at = params[1];
          expired.push({ intent_id: id });
        }
      }
      return { rows: expired };
    }

    // Bulk expire has no intent_id param - it scans by deadline.
    if (sql.includes("state = 'expired'")) {
      const now = params[0] as number;
      const expired: Record<string, unknown>[] = [];
      for (const [id, r] of this.rows) {
        if (r.state === 'active' && r.deadline != null && (r.deadline as number) < now) {
          r.state = 'expired';
          r.bytes = null;
          r.updated_at = now;
          expired.push({ intent_id: id });
        }
      }
      return { rows: expired };
    }

    // The atomic drain claim: filter with the lease predicate, stamp the lease
    // on the claimed rows, and RETURNING them - all in one call, as the single
    // UPDATE ... FOR UPDATE SKIP LOCKED statement does in real Postgres.
    if (sql.includes('claimed_by = $3')) {
      const now = params[0] as number;
      const limit = params[1] as number;
      const claimant = params[2] as string;
      const leaseMs = params[3] as number;
      const claimed = [...this.rows.values()]
        .filter(
          (r) =>
            r.state === 'active' &&
            (r.next_attempt_at as number) <= now &&
            // SQL: received AND (bytes IS NOT NULL OR walrus_object_id IS NOT NULL)
            r.received === true &&
            (r.bytes !== null || r.walrus_object_id != null) &&
            // SQL: claimed_by IS NULL OR claimed_by = $3 OR lease_expires_at < $1
            // (a NULL lease_expires_at makes the comparison false, as in SQL).
            (r.claimed_by == null ||
              r.claimed_by === claimant ||
              (r.lease_expires_at != null && (r.lease_expires_at as number) < now)),
        )
        .sort((a, b) => (a.created_at as number) - (b.created_at as number))
        .slice(0, limit);
      for (const r of claimed) {
        r.claimed_by = claimant;
        r.lease_expires_at = now + leaseMs;
        r.updated_at = now;
      }
      return { rows: claimed.map((r) => this.project(r)) };
    }

    const r = this.rows.get(params[0] as string);
    if (!r) return { rows: [] };

    if (sql.includes('walrus_object_id = $2')) {
      r.walrus_object_id = params[1] as string;
      r.walrus_blob_id = params[2] as string;
      r.end_epoch = params[3] as number;
      r.updated_at = params[4] as number;
      r.walrus_resume = null;
    } else if (sql.includes('walrus_resume = $2')) {
      r.walrus_resume = params[1] as string | null;
      r.updated_at = params[2] as number;
    } else if (sql.includes('store_digest = $2')) {
      r.store_digest = params[1] as string;
      r.stored_at = params[2] as number;
      r.updated_at = params[2] as number;
    } else if (sql.includes('ledgered = true')) {
      r.ledgered = true;
    } else if (sql.includes('returned = true')) {
      r.returned = true;
      r.updated_at = params[1] as number;
    } else if (sql.includes("state = 'done'")) {
      r.state = 'done';
      r.bytes = null;
      r.updated_at = params[1] as number;
    } else if (sql.includes("state = 'dead'")) {
      r.state = 'dead';
      r.bytes = null;
      r.last_error = params[1] as string;
      r.updated_at = params[2] as number;
    } else if (sql.includes('attempts = $2')) {
      r.attempts = params[1] as number;
      r.next_attempt_at = params[2] as number;
      r.last_error = params[3] as string;
      r.updated_at = params[4] as number;
      // reschedule() releases the claim lease alongside the backoff.
      r.claimed_by = null;
      r.lease_expires_at = null;
    } else if (sql.includes('bytes_recovery_at = $2')) {
      r.bytes_recovery_at = params[1] as number;
      r.updated_at = params[2] as number;
    } else if (sql.includes('bytes = null')) {
      r.bytes = null;
      r.updated_at = params[1] as number;
    } else {
      throw new Error(`unexpected update: ${sql}`);
    }
    return { rows: [] };
  }
}

const RX = { srcEid: 40161, committedBlobId: '0x' + 'ab'.repeat(32), deadline: 2_000_000_000_000 };

describe('StagedIntentStore', () => {
  let clock = 1_000;
  beforeEach(() => {
    clock = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => jest.restoreAllMocks());

  const bytes = (s: string) => Buffer.from(s);

  it('creates the table and drain index on init', async () => {
    const pool = new FakePool();
    const seen: string[] = [];
    const spy = jest.spyOn(pool, 'query').mockImplementation(async (t: string) => {
      seen.push(t.toLowerCase());
      return { rows: [] };
    });
    await new StagedIntentStore(pool).init();
    expect(seen.some((q) => q.includes('create table'))).toBe(true);
    expect(seen.some((q) => q.includes('create index') && q.includes('drain_idx'))).toBe(true);
    spy.mockRestore();
  });

  it('buffers bytes as a new active row, then merges the received event onto it', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0xa', { bytes: bytes('hello'), blobId: 'blob-a', size: 5 });
    let row = await store.get('0xa');
    expect(row?.state).toBe('active');
    expect(row?.hasBytes).toBe(true);
    expect(row?.blobId).toBe('blob-a');
    expect(row?.size).toBe(5);
    expect(row?.received).toBe(false);

    await store.markReceived('0xa', RX);
    row = await store.get('0xa');
    expect(row?.received).toBe(true);
    expect(row?.srcEid).toBe(RX.srcEid);
    expect(row?.deadline).toBe(RX.deadline);
    expect(row?.hasBytes).toBe(true); // bytes not wiped by the event
  });

  it('persists the Sui delivery digest and never clobbers it with a later digest-less event', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.markReceived('0xd', { ...RX, deliveryDigest: '0xdeliver' });
    expect((await store.get('0xd'))?.deliveryDigest).toBe('0xdeliver');

    // A backfilled re-observation without a digest must keep the captured one.
    await store.markReceived('0xd', RX);
    expect((await store.get('0xd'))?.deliveryDigest).toBe('0xdeliver');
  });

  it('persists the committed storage epochs and never clobbers them with a later epochs-less event', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.markReceived('0xe', { ...RX, storageEpochs: 12 });
    expect((await store.get('0xe'))?.storageEpochs).toBe(12);

    await store.markReceived('0xe', RX);
    expect((await store.get('0xe'))?.storageEpochs).toBe(12);

    // A legacy row (event recorded without epochs) reads as undefined.
    await store.markReceived('0xlegacy', RX);
    expect((await store.get('0xlegacy'))?.storageEpochs).toBeUndefined();
  });

  it('claimForByteRecovery selects received-without-bytes past grace, and backs off', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);
    const GRACE = 45_000;

    await store.markReceived('0xr', RX); // received, no bytes
    const t0 = (await store.get('0xr'))!.createdAt;

    // Within the grace window: not yet eligible.
    expect(await store.claimForByteRecovery(t0 + GRACE - 1, GRACE, 10)).toHaveLength(0);

    // Past the grace: eligible, carrying the commitment to re-fetch.
    const due = await store.claimForByteRecovery(t0 + GRACE + 1, GRACE, 10);
    expect(due).toEqual([{ intentId: '0xr', committedBlobId: RX.committedBlobId }]);

    // A row that already has bytes is never a candidate.
    await store.upsertBytes('0xr', { bytes: bytes('data'), blobId: 'b', size: 4 });
    expect(await store.claimForByteRecovery(t0 + GRACE + 1, GRACE, 10)).toHaveLength(0);

    // Backoff gates the next attempt until its time.
    await store.markReceived('0xr2', RX);
    const t2 = (await store.get('0xr2'))!.createdAt;
    await store.rescheduleByteRecovery('0xr2', t2 + 100_000);
    expect(await store.claimForByteRecovery(t2 + GRACE + 1, GRACE, 10)).toHaveLength(0);
    expect(await store.claimForByteRecovery(t2 + 100_001, GRACE, 10)).toHaveLength(1);
  });

  it('never sweeps a post-store row (return-retry): store done, only return pending', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);
    const GRACE = 45_000;

    // A pre-store row that never got bytes: still a recovery candidate.
    await store.markReceived('0xpre', RX);
    const pre = (await store.get('0xpre'))!.createdAt;
    expect(await store.claimForByteRecovery(pre + GRACE + 1, GRACE, 10)).toEqual([
      { intentId: '0xpre', committedBlobId: RX.committedBlobId },
    ]);

    // A row that stored (Walrus upload + execute_store done) and later purged its
    // bytes while the return leg retries: it looks bytes-less, but the store step
    // is complete, so there is nothing to recover. It must never be swept.
    await store.markReceived('0xpost', RX);
    await store.persistUpload('0xpost', {
      walrusObjectId: '0xobj',
      walrusBlobId: 'wb',
      endEpoch: 100,
    });
    await store.persistStore('0xpost', '0xstoredigest');
    const post = (await store.get('0xpost'))!.createdAt;
    const due = await store.claimForByteRecovery(post + GRACE + 1, GRACE, 10);
    expect(due.map((c) => c.intentId)).not.toContain('0xpost');
  });

  it('keeps a Walrus resume checkpoint until the upload is persisted (#568)', async () => {
    const store = new StagedIntentStore(new FakePool());
    await store.markReceived('0xr', RX);

    await store.persistWalrusResume('0xr', '{"step":"registered"}');
    expect((await store.get('0xr'))?.walrusResume).toBe('{"step":"registered"}');

    await store.persistWalrusResume('0xr', null);
    expect((await store.get('0xr'))?.walrusResume).toBeUndefined();

    await store.persistWalrusResume('0xr', '{"step":"uploaded"}');
    await store.persistUpload('0xr', { walrusObjectId: '0xobj', walrusBlobId: 'wb', endEpoch: 9 });
    const row = await store.get('0xr');
    expect(row?.walrusObjectId).toBe('0xobj');
    expect(row?.walrusResume).toBeUndefined();
  });

  it('is order-independent: received event before bytes still ends up ready-shaped', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.markReceived('0xb', RX);
    let row = await store.get('0xb');
    expect(row?.received).toBe(true);
    expect(row?.hasBytes).toBe(false);

    await store.upsertBytes('0xb', { bytes: bytes('data'), blobId: 'blob-b', size: 4 });
    row = await store.get('0xb');
    expect(row?.received).toBe(true);
    expect(row?.hasBytes).toBe(true);
    expect(row?.blobId).toBe('blob-b');
  });

  it('reports a fresh or active IntentReceived as recorded', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    expect(await store.markReceived('0xnew', RX)).toEqual({ recorded: true });
    await store.upsertBytes('0xact', { bytes: bytes('x'), blobId: 'blob-a', size: 1 });
    expect(await store.markReceived('0xact', RX)).toEqual({ recorded: true });
  });

  it('reports a late IntentReceived on an expired row as not recorded, with its state', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    clock = 1000;
    await store.upsertBytes('0xlate', { bytes: bytes('x'), blobId: 'blob-l', size: 1 });
    clock = 5000;
    await store.expireUnreceived(2000, 5000); // orphan expiry (#487)

    expect(await store.markReceived('0xlate', RX)).toEqual({ recorded: false, state: 'expired' });
  });

  it('is terminal-sticky: a late event cannot resurrect a done intent', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0xc', { bytes: bytes('x'), blobId: 'blob-c', size: 1 });
    await store.markDone('0xc');

    await store.markReceived('0xc', RX); // backfilled event
    const row = await store.get('0xc');
    expect(row?.state).toBe('done');
    expect(row?.received).toBe(false); // guard held; no resurrection
  });

  it('drains only active, due rows, oldest first, without the bytes payload', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    clock = 1000;
    await store.upsertBytes('0xold', { bytes: bytes('a'), blobId: 'b1', size: 1 });
    await store.markReceived('0xold', RX);
    clock = 2000;
    await store.upsertBytes('0xnew', { bytes: bytes('b'), blobId: 'b2', size: 1 });
    await store.markReceived('0xnew', RX);
    clock = 3000;
    await store.upsertBytes('0xdone', { bytes: bytes('c'), blobId: 'b3', size: 1 });
    await store.markReceived('0xdone', RX);
    await store.markDone('0xdone'); // terminal -> excluded
    clock = 4000;
    await store.upsertBytes('0xfuture', { bytes: bytes('d'), blobId: 'b4', size: 1 });
    await store.markReceived('0xfuture', RX);
    await store.reschedule('0xfuture', 1, 9_999_999, 'backoff'); // not due yet

    const due = await store.drainDue(5000, 10);
    expect(due.map((r) => r.intentId)).toEqual(['0xold', '0xnew']);
    expect((due[0] as unknown as Record<string, unknown>).bytes).toBeUndefined();
    expect(due[0].hasBytes).toBe(true);

    const limited = await store.drainDue(5000, 1);
    expect(limited.map((r) => r.intentId)).toEqual(['0xold']);
  });

  it('never lets a backlog of un-received rows starve a storable one', async () => {
    // Production 2026-09-24: 413 rows had bytes but never got IntentReceived (their
    // forward leg was lost), so they have no deadline and never expire. They were
    // the oldest active rows, filled every LIMIT batch, were skipped by the tick,
    // and fresh received rows behind them were never claimed.
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    for (let i = 0; i < 3; i++) {
      clock = 1000 + i;
      await store.upsertBytes(`0xorphan${i}`, { bytes: bytes('o'), blobId: `o${i}`, size: 1 });
    }
    clock = 2000;
    await store.upsertBytes('0xfresh', { bytes: bytes('f'), blobId: 'f', size: 1 });
    await store.markReceived('0xfresh', RX);
    clock = 2500;
    await store.markReceived('0xnobytes', RX); // received, bytes not delivered yet

    const due = await store.drainDue(5000, 2);
    expect(due.map((r) => r.intentId)).toEqual(['0xfresh']);
    // Nothing un-actionable was leased either.
    expect((await store.get('0xorphan0'))?.claimedBy ?? null).toBeNull();
    expect((await store.get('0xnobytes'))?.claimedBy ?? null).toBeNull();
  });

  it('keeps an uploaded row claimable after its bytes are freed (return-leg retry)', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    clock = 1000;
    await store.upsertBytes('0xstored', { bytes: bytes('s'), blobId: 'b', size: 1 });
    await store.markReceived('0xstored', RX);
    await store.persistUpload('0xstored', {
      walrusObjectId: '0xobj',
      walrusBlobId: 'wb',
      endEpoch: 9,
    });
    await store.persistStore('0xstored', '0xdigest');
    await store.freeBytes('0xstored');
    await store.reschedule('0xstored', 1, 2000, 'return leg failed');

    const due = await store.drainDue(5000, 10);
    expect(due.map((r) => r.intentId)).toEqual(['0xstored']);
    expect(due[0].hasBytes).toBe(false);
    expect(due[0].walrusObjectId).toBe('0xobj');
  });

  describe('claim lease (single-writer enforcement)', () => {
    const LEASE = 60_000;

    /** Two stores over the SAME pool = two relayer processes on one database. */
    const twoClaimers = async () => {
      const pool = new FakePool();
      const a = new StagedIntentStore(pool, { claimant: 'proc-a', leaseMs: LEASE });
      const b = new StagedIntentStore(pool, { claimant: 'proc-b', leaseMs: LEASE });
      clock = 1000;
      await a.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b1', size: 1 });
      await a.markReceived('0x1', RX);
      clock = 2000;
      await a.upsertBytes('0x2', { bytes: bytes('b'), blobId: 'b2', size: 1 });
      await a.markReceived('0x2', RX);
      return { pool, a, b };
    };

    it('derives a per-process claimant identity: hostname plus a random suffix', () => {
      const s1 = new StagedIntentStore(new FakePool());
      const s2 = new StagedIntentStore(new FakePool());
      expect(s1.claimant.startsWith(`${hostname()}-`)).toBe(true);
      expect(s1.claimant.slice(hostname().length + 1)).toMatch(/^[0-9a-f]{8}$/);
      expect(s1.claimant).not.toBe(s2.claimant); // two processes never collide
    });

    it('gives two concurrent claimers disjoint rows', async () => {
      const { a, b } = await twoClaimers();

      const claimedA = await a.drainDue(5000, 1);
      const claimedB = await b.drainDue(5000, 10);

      expect(claimedA.map((r) => r.intentId)).toEqual(['0x1']);
      expect(claimedB.map((r) => r.intentId)).toEqual(['0x2']); // 0x1 is leased out
      expect(claimedA[0].claimedBy).toBe('proc-a');
      expect(claimedB[0].claimedBy).toBe('proc-b');
      expect(claimedA[0].leaseExpiresAt).toBe(5000 + LEASE);

      // No matter how often B re-drains, A's live lease keeps 0x1 off-limits.
      const again = await b.drainDue(6000, 10);
      expect(again.map((r) => r.intentId)).toEqual(['0x2']);
    });

    it('renews the lease when the owner re-claims its own rows', async () => {
      const { a, b } = await twoClaimers();

      await a.drainDue(5000, 10);
      const renewed = await a.drainDue(30_000, 10); // next claim tick, same owner
      expect(renewed.map((r) => r.intentId)).toEqual(['0x1', '0x2']);
      expect(renewed[0].leaseExpiresAt).toBe(30_000 + LEASE);

      // The renewal pushed the horizon: B still gets nothing past the ORIGINAL expiry.
      expect(await b.drainDue(5000 + LEASE + 1, 10)).toHaveLength(0);
    });

    it('lets another process take over an expired lease (crashed owner)', async () => {
      const { a, b } = await twoClaimers();

      await a.drainDue(5000, 10); // leases expire at 65_000
      expect(await b.drainDue(65_000, 10)).toHaveLength(0); // not yet: strict <
      const taken = await b.drainDue(65_001, 10);
      expect(taken.map((r) => r.intentId)).toEqual(['0x1', '0x2']);
      expect(taken.every((r) => r.claimedBy === 'proc-b')).toBe(true);
    });

    it('reschedule releases the lease so any process may claim after the backoff', async () => {
      const { a, b } = await twoClaimers();

      await a.drainDue(5000, 10);
      await a.reschedule('0x1', 1, 8000, 'transient failure');
      expect((await a.get('0x1'))?.claimedBy).toBeUndefined();

      expect(await b.drainDue(7999, 10)).toHaveLength(0); // backoff still gates it
      const claimed = await b.drainDue(8000, 10); // well before the old lease expiry
      expect(claimed.map((r) => r.intentId)).toEqual(['0x1']);
      expect(claimed[0].claimedBy).toBe('proc-b');
    });

    it('never re-claims completed or dead-lettered intents, even past lease expiry', async () => {
      const { a, b } = await twoClaimers();

      await a.drainDue(5000, 10);
      await a.markDone('0x1');
      await a.markDead('0x2', 'attempts exhausted');

      expect(await b.drainDue(999_999_999, 10)).toHaveLength(0);
      expect(await a.drainDue(999_999_999, 10)).toHaveLength(0); // not even the owner
      expect((await a.get('0x1'))?.state).toBe('done');
      expect((await a.get('0x2'))?.state).toBe('dead');
    });
  });

  describe('atomic admission control (backpressure cap)', () => {
    it('with no cap always accepts (unconditional upsert behaviour preserved)', async () => {
      const store = new StagedIntentStore(new FakePool());
      expect(await store.upsertBytes('0x1', { bytes: bytes('aa'), blobId: 'b', size: 100 })).toBe(
        'accepted',
      );
    });

    it('accepts right up to the cap and rejects the byte that would breach it', async () => {
      const store = new StagedIntentStore(new FakePool());
      const CAP = 100;

      // 60 fits (0 + 60 <= 100).
      expect(
        await store.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b1', size: 60 }, CAP),
      ).toBe('accepted');
      // 40 fits exactly at the boundary (60 + 40 == 100).
      expect(
        await store.upsertBytes('0x2', { bytes: bytes('b'), blobId: 'b2', size: 40 }, CAP),
      ).toBe('accepted');
      // 1 more would breach (100 + 1 > 100): rejected, nothing written.
      expect(
        await store.upsertBytes('0x3', { bytes: bytes('c'), blobId: 'b3', size: 1 }, CAP),
      ).toBe('backpressure');
      expect(await store.get('0x3')).toBeUndefined();
      expect(await store.stagedBytesTotal()).toBe(100);
    });

    it('excludes the intent’s own current bytes so a re-buffer is not double-counted', async () => {
      const store = new StagedIntentStore(new FakePool());
      const CAP = 100;

      await store.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b1', size: 90 }, CAP);
      // Re-buffering 0x1 at 90 must NOT be read as 90 + 90 = 180 > 100; its own
      // current contribution is excluded, so 0 + 90 <= 100 and it is accepted.
      expect(
        await store.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b1', size: 90 }, CAP),
      ).toBe('accepted');
      expect(await store.stagedBytesTotal()).toBe(90);
    });

    // The core race: two ingests each pass a separate pre-check, then both write.
    // With admission INSIDE the write, exactly one can win when both together would
    // exceed the cap. Each FakePool query() is atomic, mirroring how Postgres
    // serialises the single CTE-guarded INSERT (the second sees the first's SUM).
    it('holds the cap under concurrent upserts: exactly one of two over-cap writes wins', async () => {
      const store = new StagedIntentStore(new FakePool());
      const CAP = 100;
      // Two 60-byte writes: individually fine (0 + 60 <= 100), together 120 > 100.
      const [a, b] = await Promise.all([
        store.upsertBytes('0xA', { bytes: bytes('a'), blobId: 'bA', size: 60 }, CAP),
        store.upsertBytes('0xB', { bytes: bytes('b'), blobId: 'bB', size: 60 }, CAP),
      ]);

      const outcomes = [a, b].sort();
      expect(outcomes).toEqual(['accepted', 'backpressure']); // one wins, one shed
      expect(await store.stagedBytesTotal()).toBe(60); // cap never breached
      // Exactly one row was written.
      const written = [await store.get('0xA'), await store.get('0xB')].filter(Boolean);
      expect(written).toHaveLength(1);
    });

    it('a terminal row reports terminal, not backpressure, on re-upsert', async () => {
      const store = new StagedIntentStore(new FakePool());
      await store.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b', size: 10 }, 100);
      await store.markDone('0x1'); // terminal, bytes freed
      // Re-buffering a terminal intent is a no-op: not admitted, but not the cap.
      expect(
        await store.upsertBytes('0x1', { bytes: bytes('a'), blobId: 'b', size: 10 }, 100),
      ).toBe('terminal');
      expect((await store.get('0x1'))?.state).toBe('done');
    });
  });

  it('persists per-step results for idempotent retry and fetches/frees bytes', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0xd', { bytes: bytes('payload'), blobId: 'blob-d', size: 7 });
    expect((await store.fetchBytes('0xd'))?.toString()).toBe('payload');

    await store.persistUpload('0xd', {
      walrusObjectId: '0xobj',
      walrusBlobId: 'wblob',
      endEpoch: 42,
    });
    await store.persistStore('0xd', '0xdigest');
    await store.markReturned('0xd');
    const row = await store.get('0xd');
    expect(row?.walrusObjectId).toBe('0xobj');
    expect(row?.endEpoch).toBe(42);
    expect(row?.storeDigest).toBe('0xdigest');
    expect(row?.returned).toBe(true);

    await store.freeBytes('0xd');
    expect(await store.fetchBytes('0xd')).toBeUndefined();
  });

  it('sums staged bytes by size, counting only rows that still hold bytes', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0x1', { bytes: bytes('aa'), blobId: 'b1', size: 100 });
    await store.upsertBytes('0x2', { bytes: bytes('bb'), blobId: 'b2', size: 250 });
    expect(await store.stagedBytesTotal()).toBe(350);

    await store.markDone('0x1'); // frees bytes -> drops out of the total
    expect(await store.stagedBytesTotal()).toBe(250);
  });

  it('reports queue-depth stats: active count, dead count, and held bytes', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0x1', { bytes: bytes('aa'), blobId: 'b1', size: 100 });
    await store.upsertBytes('0x2', { bytes: bytes('bb'), blobId: 'b2', size: 250 });
    await store.upsertBytes('0x3', { bytes: bytes('cc'), blobId: 'b3', size: 999 });
    await store.markDead('0x3', 'terminal'); // dead + frees its bytes

    expect(await store.stats()).toEqual({ active: 2, dead: 1, bytes: 350 });
  });

  it('expires past-deadline active rows and frees their bytes', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.markReceived('0xexp', { ...RX, deadline: 1500 });
    await store.upsertBytes('0xexp', { bytes: bytes('z'), blobId: 'b', size: 1 });
    await store.markReceived('0xlive', { ...RX, deadline: 9000 });
    await store.upsertBytes('0xlive', { bytes: bytes('z'), blobId: 'b', size: 1 });

    const expired = await store.expireDue(2000);
    expect(expired).toBe(1);
    expect((await store.get('0xexp'))?.state).toBe('expired');
    expect((await store.get('0xexp'))?.hasBytes).toBe(false);
    expect((await store.get('0xlive'))?.state).toBe('active');
  });

  it('records the committed deadline with the bytes, so expireDue settles an un-received row on time', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.upsertBytes('0xlost', { bytes: bytes('z'), blobId: 'b', size: 1, deadline: 1500 });
    await store.upsertBytes('0xlive', { bytes: bytes('z'), blobId: 'b', size: 1, deadline: 9000 });

    expect(await store.expireDue(2000)).toBe(1);
    expect((await store.get('0xlost'))?.state).toBe('expired');
    expect((await store.get('0xlost'))?.hasBytes).toBe(false);
    expect((await store.get('0xlive'))?.state).toBe('active');
  });

  it('keeps the Sui-delivered deadline when bytes are re-buffered after IntentReceived', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    await store.markReceived('0xrx', { ...RX, deadline: 9000 });
    await store.upsertBytes('0xrx', { bytes: bytes('z'), blobId: 'b', size: 1, deadline: 1500 });

    expect((await store.get('0xrx'))?.deadline).toBe(9000);
  });

  it('expires stale un-received rows (no deadline) and frees their bytes, leaving the rest', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);
    const at = async (t: number, fn: () => Promise<unknown>) => {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(t);
      try {
        await fn();
      } finally {
        spy.mockRestore();
      }
    };

    // Bytes arrived at t=1000 but the Sui IntentReceived never did (forward leg lost).
    await at(1000, () =>
      store.upsertBytes('0xorphan', { bytes: bytes('z'), blobId: 'b', size: 1 }),
    );
    // Same age, but received: has a future deadline and must be left alone.
    await at(1000, () => store.upsertBytes('0xrx', { bytes: bytes('z'), blobId: 'b', size: 1 }));
    await store.markReceived('0xrx', { ...RX, deadline: 9_000_000 });
    // Un-received but younger than the cutoff: still waiting for delivery.
    await at(5000, () => store.upsertBytes('0xfresh', { bytes: bytes('z'), blobId: 'b', size: 1 }));

    const expired = await store.expireUnreceived(3000, 6000);

    expect(expired).toEqual(['0xorphan']);
    expect((await store.get('0xorphan'))?.state).toBe('expired');
    expect((await store.get('0xorphan'))?.hasBytes).toBe(false);
    expect((await store.get('0xrx'))?.state).toBe('active');
    expect((await store.get('0xfresh'))?.state).toBe('active');
  });

  describe('integrator app id + ops-ledger bookkeeping', () => {
    it('records the app id on ingest and never clears it on an id-less re-ingest', async () => {
      const pool = new FakePool();
      const store = new StagedIntentStore(pool);
      await store.upsertBytes('0xa', { bytes: bytes('x'), blobId: 'b', size: 1, appId: 'my-dapp' });
      expect((await store.get('0xa'))?.appId).toBe('my-dapp');
      // Byte recovery re-ingests without an app id: the recorded one survives.
      await store.upsertBytes('0xa', { bytes: bytes('x'), blobId: 'b', size: 1 });
      expect((await store.get('0xa'))?.appId).toBe('my-dapp');
    });

    it('a missing app id is recorded as absent', async () => {
      const pool = new FakePool();
      const store = new StagedIntentStore(pool);
      await store.upsertBytes('0xa', { bytes: bytes('x'), blobId: 'b', size: 1 });
      const row = await store.get('0xa');
      expect(row?.appId).toBeUndefined();
      expect(row?.ledgered).toBe(false);
    });

    it('stamps stored_at on persistStore and lists un-ledgered completed stores', async () => {
      const pool = new FakePool();
      const store = new StagedIntentStore(pool);
      await store.upsertBytes('0xa', { bytes: bytes('x'), blobId: 'b', size: 1 });
      await store.upsertBytes('0xb', { bytes: bytes('y'), blobId: 'c', size: 1 });
      clock = 5_000;
      await store.persistStore('0xa', '0xdigest');
      expect((await store.get('0xa'))?.storedAt).toBe(5_000);

      expect((await store.pendingLedger(10)).map((r) => r.intentId)).toEqual(['0xa']);
      await store.markLedgered('0xa');
      expect(await store.pendingLedger(10)).toEqual([]);
    });

    it('never purges a completed store the ledger has not recorded yet', async () => {
      const pool = new FakePool();
      const store = new StagedIntentStore(pool);
      await store.upsertBytes('0xa', { bytes: bytes('x'), blobId: 'b', size: 1 });
      await store.persistStore('0xa', '0xdigest');
      await store.markDone('0xa');
      clock = 10_000;
      expect(await store.purgeTerminal(9_000)).toBe(0);
      // Once ledgered, the normal retention applies.
      await store.markLedgered('0xa');
      expect(await store.purgeTerminal(9_000)).toBe(1);
    });
  });

  it('purges terminal rows older than the cutoff, keeps active ones', async () => {
    const pool = new FakePool();
    const store = new StagedIntentStore(pool);

    clock = 1000;
    await store.upsertBytes('0xgone', { bytes: bytes('a'), blobId: 'b', size: 1 });
    await store.markDead('0xgone', 'terminal');
    clock = 5000;
    await store.upsertBytes('0xkeep', { bytes: bytes('b'), blobId: 'b', size: 1 });

    const purged = await store.purgeTerminal(3000);
    expect(purged).toBe(1);
    expect(await store.get('0xgone')).toBeUndefined();
    expect((await store.get('0xkeep'))?.state).toBe('active');
  });
});
