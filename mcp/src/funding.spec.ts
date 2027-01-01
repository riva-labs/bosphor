import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topUpAmount, type TopUpInput } from './funding.ts';

const base: TopUpInput = {
  balanceWei: 0n,
  nextStoreValueWei: 1_000n,
  gasReserveWei: 500n,
  remainingStores: 10,
  perStoreBudgetWei: 2_000n,
};

test('funds an empty wallet for every remaining store', () => {
  assert.equal(topUpAmount(base), 20_000n);
});

test('sends nothing when the wallet covers the next store', () => {
  assert.equal(topUpAmount({ ...base, balanceWei: 1_500n }), 0n);
});

test('tops up only the shortfall against the budget', () => {
  assert.equal(topUpAmount({ ...base, balanceWei: 1_000n, remainingStores: 3 }), 5_000n);
});

test('covers the next store even when the budget is below its cost', () => {
  const r = topUpAmount({ ...base, remainingStores: 1, perStoreBudgetWei: 100n, nextStoreValueWei: 3_000n });
  assert.equal(r, 3_500n);
});

test('sends nothing once the allowance is used up', () => {
  assert.equal(topUpAmount({ ...base, remainingStores: 0 }), 0n);
});
