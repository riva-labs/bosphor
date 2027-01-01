import { JsonRpcProvider, Wallet, formatEther } from 'ethers';
import { topUpAmount } from './funding.ts';
import type { Funder } from './store-service.ts';

export class FaucetEmptyError extends Error {}

export interface FaucetOptions {
  rpcUrl: string;
  privateKey: string;
  /** Gas reserve for one submit transaction, in wei. */
  gasReserveWei: bigint;
  /** Top-up budget per remaining store (value plus gas), in wei. */
  perStoreBudgetWei: bigint;
}

/**
 * The dedicated MCP faucet wallet. It funds burner wallets just in time, one
 * transfer at a time (a shared promise chain serializes sends so concurrent
 * stores never race on the faucet's nonce). An empty faucet is an error with a
 * plain reason, never a silent skip.
 */
export class Faucet implements Funder {
  private readonly provider: JsonRpcProvider;
  private readonly wallet: Wallet;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: FaucetOptions) {
    this.provider = new JsonRpcProvider(o.rpcUrl, undefined, { staticNetwork: true });
    this.wallet = new Wallet(o.privateKey, this.provider);
  }

  get address(): string {
    return this.wallet.address;
  }

  async balance(): Promise<bigint> {
    return this.provider.getBalance(this.wallet.address);
  }

  ensureFunds(address: string, valueWei: bigint, remainingStores: number): Promise<void> {
    const job = this.queue.then(() => this.fund(address, valueWei, remainingStores));
    this.queue = job.catch(() => {});
    return job;
  }

  private async fund(address: string, valueWei: bigint, remainingStores: number): Promise<void> {
    const amount = topUpAmount({
      balanceWei: await this.provider.getBalance(address),
      nextStoreValueWei: valueWei,
      gasReserveWei: this.o.gasReserveWei,
      remainingStores,
      perStoreBudgetWei: this.o.perStoreBudgetWei,
    });
    if (amount === 0n) return;
    const faucetBalance = await this.balance();
    if (faucetBalance < amount + this.o.gasReserveWei) {
      throw new FaucetEmptyError(
        `The Bosphor test faucet is low (${formatEther(faucetBalance)} ETH). The team has been alerted; please try again later.`,
      );
    }
    const tx = await this.wallet.sendTransaction({ to: address, value: amount });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`faucet transfer ${tx.hash} failed`);
    await this.waitForVisibleBalance(address, valueWei + this.o.gasReserveWei);
  }

  /**
   * The public RPC is load-balanced: the next call can land on a backend a block
   * behind the one that confirmed the transfer. Wait until the new balance is
   * visible so the store's gas estimate does not see an empty wallet.
   */
  private async waitForVisibleBalance(address: string, needWei: bigint): Promise<void> {
    for (let i = 0; i < 15; i++) {
      if ((await this.provider.getBalance(address)) >= needWei) return;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}
