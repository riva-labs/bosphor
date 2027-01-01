import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPool } from './test-pool.ts';
import { PgStoreRepo } from './store-repo.ts';
import { UserRepo } from './users.ts';
import { DEFAULT_POLICY } from './eligibility.ts';

const profile = { id: 42, login: 'alice', createdAt: '2020-01-01T00:00:00Z', publicRepos: 3 };

test('users are upserted with their eligibility and consent is recorded once', async () => {
  const pool = await testPool();
  const users = new UserRepo(pool, DEFAULT_POLICY);
  const { user, reason } = await users.upsertFromGithub(profile);
  assert.equal(reason, null);
  assert.equal(user.eligible, true);
  const again = await users.upsertFromGithub({ ...profile, publicRepos: 0 });
  assert.equal(again.user.id, user.id);
  assert.equal(again.user.eligible, false);
  await users.recordConsent(user.id);
  const first = (await users.get(user.id))!.consentedAt;
  await users.recordConsent(user.id);
  assert.deepEqual((await users.get(user.id))!.consentedAt, first);
});

test('the Postgres store repo enforces the allowance and releases', async () => {
  const pool = await testPool();
  const { user } = await new UserRepo(pool, DEFAULT_POLICY).upsertFromGithub(profile);
  const repo = new PgStoreRepo(pool);
  const s = { source: 'text' as const, filename: 'a.txt', mimeType: 'text/plain', size: 2, bytes: new Uint8Array([104, 105]) };
  const a = (await repo.reserve(user.id, 2, s))!;
  const b = (await repo.reserve(user.id, 2, s))!;
  assert.equal(await repo.reserve(user.id, 2, s), null);
  assert.deepEqual(await repo.bytesOf(a.id), new Uint8Array([104, 105]));
  await repo.release(b.id, 'nope');
  assert.equal(await repo.countUsed(user.id), 1);
  await repo.update(a.id, { status: 'submitted', intentId: '0xABC', txHash: '0xt', dropBytes: true });
  assert.equal(await repo.bytesOf(a.id), null);
  assert.equal((await repo.get(user.id, '0xabc'))!.id, a.id);
  assert.equal((await repo.get(user.id, String(a.id)))!.status, 'submitted');
  assert.equal((await repo.inFlight()).length, 1);
  assert.equal((await repo.listByUser(user.id)).length, 2);
});
