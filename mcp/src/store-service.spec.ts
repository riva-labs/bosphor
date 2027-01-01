import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStoreRepo } from './memory-store-repo.ts';
import { StoreService, StoreRejectedError, failedBeforeBroadcast, type BosphorClientLike, type Funder } from './store-service.ts';

const text = (s: string) => new TextEncoder().encode(s);
const QUOTE = { escrowNative: 900n, forwardNative: 100n, totalNative: 1000n };

interface Script {
  failAt?: 'encode' | 'quote' | 'submit' | 'upload' | 'proof';
}

function fakeClient(script: Script = {}, calls: string[] = []): BosphorClientLike {
  let n = 0;
  const maybe = (step: NonNullable<Script['failAt']>) => {
    calls.push(step);
    if (script.failAt === step) throw new Error(`${step} exploded`);
  };
  return {
    async encode() { maybe('encode'); return {}; },
    async priceQuote() { maybe('quote'); return QUOTE; },
    async submitPaid() { maybe('submit'); n++; return { intentId: `0x${String(n).padStart(64, '0')}`, txHash: `0xtx${n}` }; },
    async upload() { maybe('upload'); },
    async awaitProof() { maybe('proof'); return { blobId: '0xblob', endEpoch: 700n }; },
  };
}

function setup(script: Script = {}, funder?: Funder) {
  const repo = new MemoryStoreRepo();
  const calls: string[] = [];
  const funded: { address: string; value: bigint; remaining: number }[] = [];
  const svc = new StoreService({
    repo,
    wallets: { forUser: async () => ({ address: '0xabc', client: fakeClient(script, calls) }) },
    funder: funder ?? { ensureFunds: async (address, value, remaining) => { funded.push({ address, value, remaining }); } },
    limit: 2,
    maxBytes: 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 1000,
  });
  return { repo, svc, calls, funded };
}

test('a store runs the priced flow and ends proven', async () => {
  const { repo, svc, calls, funded } = setup();
  const rec = await svc.startStore(1, { source: 'text', filename: 'poem.txt', bytes: text('hi') });
  assert.ok(['submitted', 'uploaded', 'proven'].includes(rec.status));
  await svc.drain();
  const done = (await repo.listByUser(1))[0]!;
  assert.equal(done.status, 'proven');
  assert.equal(done.blobId, '0xblob');
  assert.equal(done.endEpoch, 700);
  assert.equal(done.totalWei, '1000');
  assert.equal(done.mimeType, 'text/plain');
  assert.deepEqual(calls, ['encode', 'quote', 'submit', 'upload', 'proof']);
  assert.deepEqual(funded, [{ address: '0xabc', value: 1000n, remaining: 2 }]);
  assert.equal(await repo.bytesOf(done.id), null, 'bytes are dropped after upload');
});

test('the allowance is enforced before anything is spent', async () => {
  const { svc, calls } = setup();
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('a') });
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('b') });
  calls.length = 0;
  await assert.rejects(svc.startStore(1, { source: 'text', filename: null, bytes: text('c') }), StoreRejectedError);
  assert.deepEqual(calls, []);
  assert.equal(await svc.remaining(1), 0);
  assert.equal(await svc.remaining(2), 2, 'allowance is per user');
  await svc.drain();
});

test('invalid content is rejected without a reservation', async () => {
  const { svc, repo } = setup();
  await assert.rejects(svc.startStore(1, { source: 'text', filename: null, bytes: new Uint8Array(2000) }), /up to/);
  assert.equal(repo.rows.length, 0);
});

for (const step of ['encode', 'quote'] as const) {
  test(`a failure at ${step} releases the allowance`, async () => {
    const { svc, repo } = setup({ failAt: step });
    await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') });
    await svc.drain();
    const row = repo.rows[0]!;
    assert.equal(row.status, 'failed');
    assert.equal(row.counted, false);
    assert.match(row.error!, /exploded/);
    assert.equal(await svc.remaining(1), 2);
  });
}

test('an empty faucet releases the allowance and reports the reason', async () => {
  const { svc, repo } = setup({}, { ensureFunds: async () => { throw new Error('The Bosphor test faucet is empty.'); } });
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') });
  await svc.drain();
  assert.equal(repo.rows[0]!.counted, false);
  assert.match(repo.rows[0]!.error!, /faucet is empty/);
});

test('a failure after submit keeps the store counted', async () => {
  const { svc, repo } = setup({ failAt: 'upload' });
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') });
  await svc.drain();
  const row = repo.rows[0]!;
  assert.equal(row.status, 'failed');
  assert.equal(row.counted, true);
  assert.ok(row.intentId);
  assert.equal(await svc.remaining(1), 1);
});

test('resume releases unpaid stores, fails half-submitted ones and finishes in-flight ones', async () => {
  const { svc, repo } = setup();
  const mk = async (status: 'reserved' | 'submitting' | 'submitted') => {
    const r = (await repo.reserve(1, 10, { source: 'text', filename: null, mimeType: 'text/plain', size: 1, bytes: text('x') }))!;
    await repo.update(r.id, { status, ...(status === 'submitted' ? { intentId: `0x${'1'.repeat(64)}`, txHash: '0xt' } : {}) });
    return r.id;
  };
  const a = await mk('reserved');
  const b = await mk('submitting');
  const c = await mk('submitted');
  await svc.resume();
  await svc.drain();
  const byId = (id: number) => repo.rows.find((r) => r.id === id)!;
  assert.equal(byId(a).status, 'failed');
  assert.equal(byId(a).counted, false);
  assert.equal(byId(b).status, 'failed');
  assert.equal(byId(b).counted, true);
  assert.equal(byId(c).status, 'proven');
});

function estimateGasError() {
  return Object.assign(new Error('missing revert data (action="estimateGas", data=null)'), {
    code: 'CALL_EXCEPTION',
    action: 'estimateGas',
  });
}

test('a submit that fails at gas estimation (RPC lag after funding) is retried', async () => {
  const repo = new MemoryStoreRepo();
  let attempts = 0;
  const client = {
    ...fakeClient(),
    async submitPaid() {
      attempts++;
      if (attempts < 3) throw estimateGasError();
      return { intentId: `0x${'a'.repeat(64)}`, txHash: '0xtx' };
    },
  };
  const svc = new StoreService({
    repo,
    wallets: { forUser: async () => ({ address: '0xabc', client }) },
    funder: { ensureFunds: async () => {} },
    limit: 2,
    maxBytes: 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 5000,
    submitRetryDelayMs: 1,
  });
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') });
  await svc.drain();
  assert.equal(attempts, 3);
  assert.equal(repo.rows[0]!.status, 'proven');
});

test('a submit that fails after the transaction may have been sent is not retried', async () => {
  const repo = new MemoryStoreRepo();
  let attempts = 0;
  const client = {
    ...fakeClient(),
    async submitPaid(): Promise<{ intentId: string; txHash: string }> {
      attempts++;
      throw Object.assign(new Error('transaction receipt timeout'), { code: 'TIMEOUT' });
    },
  };
  const svc = new StoreService({
    repo,
    wallets: { forUser: async () => ({ address: '0xabc', client }) },
    funder: { ensureFunds: async () => {} },
    limit: 2,
    maxBytes: 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 1000,
    submitRetryDelayMs: 1,
  });
  await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') });
  await svc.drain();
  assert.equal(attempts, 1);
  assert.equal(repo.rows[0]!.status, 'failed');
});

test('only gas-estimation failures count as failed before broadcast', () => {
  assert.equal(failedBeforeBroadcast(estimateGasError()), true);
  assert.equal(failedBeforeBroadcast(new Error('wrapped: missing revert data (action="estimateGas", data=null)')), true);
  assert.equal(failedBeforeBroadcast(Object.assign(new Error('x'), { code: 'CALL_EXCEPTION', action: 'sendTransaction' })), false);
  assert.equal(failedBeforeBroadcast(new Error('nonce too low')), false);
});

test('concurrent stores of one user fund and submit one at a time, then all prove', async () => {
  const repo = new MemoryStoreRepo();
  let inSubmit = 0;
  let maxInSubmit = 0;
  let n = 0;
  const client = {
    ...fakeClient(),
    async submitPaid() {
      inSubmit++;
      maxInSubmit = Math.max(maxInSubmit, inSubmit);
      await new Promise((r) => setTimeout(r, 5));
      inSubmit--;
      n++;
      return { intentId: `0x${String(n).padStart(64, '0')}`, txHash: `0xtx${n}` };
    },
  };
  const svc = new StoreService({
    repo,
    wallets: { forUser: async () => ({ address: '0xabc', client }) },
    funder: { ensureFunds: async () => {} },
    limit: 10,
    maxBytes: 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 0,
  });
  await Promise.all([1, 2, 3, 4, 5].map((i) => svc.startStore(1, { source: 'file', filename: `f${i}.txt`, bytes: text(`file ${i}`) }, { wait: false })));
  await svc.drain();
  assert.equal(maxInSubmit, 1);
  assert.equal(repo.rows.filter((r) => r.status === 'proven').length, 5);
});

test('startStore without waiting returns the reservation right away', async () => {
  const { svc } = setup();
  const rec = await svc.startStore(1, { source: 'text', filename: null, bytes: text('x') }, { wait: false });
  assert.equal(rec.status, 'reserved');
  await svc.drain();
});

test('a per-user limit overrides the default allowance', async () => {
  const repo = new MemoryStoreRepo();
  const svc = new StoreService({
    repo,
    wallets: { forUser: async () => ({ address: '0xabc', client: fakeClient() }) },
    funder: { ensureFunds: async () => {} },
    limit: 1,
    limitOf: async (userId) => (userId === 7 ? 3 : null),
    maxBytes: 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 0,
  });
  assert.equal(await svc.limit(7), 3);
  assert.equal(await svc.limit(8), 1);
  for (let i = 0; i < 3; i++) await svc.startStore(7, { source: 'text', filename: null, bytes: text(`x${i}`) }, { wait: false });
  await assert.rejects(svc.startStore(7, { source: 'text', filename: null, bytes: text('y') }), /used all 3 stores/);
  await svc.startStore(8, { source: 'text', filename: null, bytes: text('z') }, { wait: false });
  await assert.rejects(svc.startStore(8, { source: 'text', filename: null, bytes: text('w') }), /used all 1 stores/);
  await svc.drain();
});
