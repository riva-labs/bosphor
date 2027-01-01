import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storeProgress, type ProgressLinks } from './progress.ts';

const links: ProgressLinks = {
  evmTx: (h) => `eth:${h}`,
  lzTx: (h) => `lz:${h}`,
  suiTx: (d) => `sui:${d}`,
  walrusBlob: (b) => `walrus:${b}`,
};
const states = (steps: { state: string }[]) => steps.map((s) => s.state);

test('before payment only the first step is active', () => {
  const p = storeProgress({ status: 'funding', txHash: null, blobId: null }, [], links);
  assert.deepEqual(states(p), ['active', 'pending', 'pending', 'pending']);
  assert.equal(p[0]!.link, null);
});

test('paid and in flight: LayerZero is active with its scan link', () => {
  const p = storeProgress({ status: 'uploaded', txHash: '0xt', blobId: null }, [{ hop: 'submitted', txHash: '0xt' }], links);
  assert.deepEqual(states(p), ['done', 'active', 'pending', 'pending']);
  assert.deepEqual(p[0]!.link, { label: 'Sepolia tx', url: 'eth:0xt' });
  assert.deepEqual(p[1]!.link, { label: 'LayerZero', url: 'lz:0xt' });
});

test('relayer hops move the steps and swap in the Sui links', () => {
  const p = storeProgress({ status: 'uploaded', txHash: '0xt', blobId: null }, [
    { hop: 'submitted', txHash: '0xt' },
    { hop: 'received', txHash: 'SUI1' },
    { hop: 'stored_walrus' },
    { hop: 'recorded_sui', txHash: 'SUI2' },
  ], links);
  assert.deepEqual(states(p), ['done', 'done', 'done', 'active']);
  assert.deepEqual(p[1]!.link, { label: 'Sui tx', url: 'sui:SUI1' });
  assert.deepEqual(p[2]!.link, { label: 'Sui record', url: 'sui:SUI2' });
});

test('proven means every step is done and Walrus links the blob', () => {
  const p = storeProgress({ status: 'proven', txHash: '0xt', blobId: '0xb' }, [], links);
  assert.deepEqual(states(p), ['done', 'done', 'done', 'done']);
  assert.deepEqual(p[2]!.link, { label: 'Walrus blob', url: 'walrus:0xb' });
});

test('a failure marks the step it stopped at', () => {
  assert.deepEqual(states(storeProgress({ status: 'failed', txHash: null, blobId: null }, [], links)), ['failed', 'pending', 'pending', 'pending']);
  assert.deepEqual(states(storeProgress({ status: 'failed', txHash: '0xt', blobId: null }, [{ hop: 'submitted' }], links)), ['done', 'failed', 'pending', 'pending']);
});
