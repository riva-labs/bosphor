import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storeProgress, type ProgressLinks } from './progress.ts';

const links: ProgressLinks = {
  evmTx: (h) => `eth:${h}`,
  walruscanBlob: (b) => `walruscan:${b}`,
};
const states = (steps: { state: string }[]) => steps.map((s) => s.state);

test('uses the dApp hop labels', () => {
  const p = storeProgress({ status: 'funding', txHash: null, blobId: null }, [], links);
  assert.deepEqual(p.map((s) => s.label), ['Submitted on-chain', 'Delivered to Sui', 'Stored on Walrus', 'Recorded on Sui', 'Proof returned to origin']);
});

test('before payment only the first hop is active and nothing links', () => {
  const p = storeProgress({ status: 'funding', txHash: null, blobId: null }, [], links);
  assert.deepEqual(states(p), ['active', 'pending', 'pending', 'pending', 'pending']);
  assert.ok(p.every((s) => s.link === null));
});

test('paid: submitted links the origin tx, delivery is active', () => {
  const p = storeProgress({ status: 'uploaded', txHash: '0xt', blobId: null }, [], links);
  assert.deepEqual(states(p), ['done', 'active', 'pending', 'pending', 'pending']);
  assert.deepEqual(p[0]!.link, { label: 'View on Etherscan', url: 'eth:0xt' });
});

test('relayer hops advance the steps; only Etherscan and Walruscan link', () => {
  const p = storeProgress({ status: 'uploaded', txHash: '0xt', blobId: null }, [
    { hop: 'submitted', txHash: '0xt' },
    { hop: 'received', txHash: 'SUI1' },
    { hop: 'stored_walrus' },
    { hop: 'recorded_sui', txHash: 'SUI2' },
  ], links);
  assert.deepEqual(states(p), ['done', 'done', 'done', 'done', 'active']);
  assert.equal(p[1]!.link, null);
  assert.equal(p[2]!.link, null, 'no blob id yet, so no Walruscan link');
  assert.equal(p[3]!.link, null);
});

test('proven: every hop is done and Walrus links the blob on Walruscan', () => {
  const p = storeProgress({ status: 'proven', txHash: '0xt', blobId: '0xb' }, [], links);
  assert.deepEqual(states(p), ['done', 'done', 'done', 'done', 'done']);
  assert.deepEqual(p[2]!.link, { label: 'View on Walruscan', url: 'walruscan:0xb' });
  assert.deepEqual(p.map((s) => s.link?.label ?? null), ['View on Etherscan', null, 'View on Walruscan', null, null]);
});

test('a failure marks the hop it stopped at', () => {
  assert.deepEqual(states(storeProgress({ status: 'failed', txHash: null, blobId: null }, [], links)), ['failed', 'pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(states(storeProgress({ status: 'failed', txHash: '0xt', blobId: null }, [], links)), ['done', 'failed', 'pending', 'pending', 'pending']);
});
