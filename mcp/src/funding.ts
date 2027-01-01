/**
 * How much the MCP faucet sends to a user's burner wallet before a store. It
 * funds only when the wallet cannot cover the next store, and then tops it up
 * to a budget for the stores the user has left, so a typical user gets one
 * faucet transfer for the whole trial instead of one per store.
 */
export interface TopUpInput {
  /** Current burner balance in wei. */
  balanceWei: bigint;
  /** msg.value of the next store (quote total) in wei. */
  nextStoreValueWei: bigint;
  /** Gas reserve for one submit transaction, in wei. */
  gasReserveWei: bigint;
  /** Stores the user may still make, including the next one. */
  remainingStores: number;
  /** Budget per store (value plus gas) used to size a top-up, in wei. */
  perStoreBudgetWei: bigint;
}

/** Wei to send now, or 0n when the wallet already covers the next store. */
export function topUpAmount(i: TopUpInput): bigint {
  if (i.remainingStores <= 0) return 0n;
  const needNow = i.nextStoreValueWei + i.gasReserveWei;
  if (i.balanceWei >= needNow) return 0n;
  const budget = BigInt(i.remainingStores) * i.perStoreBudgetWei;
  const target = budget > needNow ? budget : needNow;
  return target - i.balanceWei;
}
