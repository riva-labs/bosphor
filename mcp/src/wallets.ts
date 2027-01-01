import { JsonRpcProvider, Wallet } from 'ethers';
import type pg from 'pg';
import { createBosphorClientFromSigner } from '@bosphor/sdk/evm';
import type { KeyVault } from './key-vault.ts';
import type { BosphorClientLike, UserWallet, WalletProvider } from './store-service.ts';

/** App id the connector sends as X-Bosphor-App, so the ledger attributes its stores. */
export const MCP_APP_ID = 'bosphor-mcp';

const CHAIN = 'sepolia';

/**
 * One Sepolia burner wallet per user, created on first use. The private key is
 * sealed by the KeyVault before it is written and is opened only in memory to
 * sign. No tool ever returns it.
 */
export class PgWalletProvider implements WalletProvider {
  private readonly provider: JsonRpcProvider;

  constructor(
    private readonly pool: pg.Pool,
    private readonly vault: KeyVault,
    rpcUrl: string,
    private readonly relayerUrl: string,
  ) {
    this.provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  }

  /** The user's address, creating the wallet if needed. */
  async addressFor(userId: number): Promise<string> {
    return (await this.signerFor(userId)).address;
  }

  async forUser(userId: number): Promise<UserWallet> {
    const signer = await this.signerFor(userId);
    const client = await createBosphorClientFromSigner(signer, {
      relayerUrl: this.relayerUrl,
      appId: MCP_APP_ID,
      // Blob ids come from the relayer's encoder, so the server needs no WASM.
      computeBlob: 'relayer',
    });
    return { address: signer.address, client: client as unknown as BosphorClientLike };
  }

  async balanceOf(address: string): Promise<bigint> {
    return this.provider.getBalance(address);
  }

  private async signerFor(userId: number): Promise<Wallet> {
    const existing = await this.pool.query('SELECT sealed_key FROM wallets WHERE user_id = $1 AND chain = $2', [
      userId,
      CHAIN,
    ]);
    if (existing.rows[0]) {
      return new Wallet(this.vault.open(existing.rows[0].sealed_key as string), this.provider);
    }
    const fresh = Wallet.createRandom();
    // ON CONFLICT keeps the first wallet if two requests race on first use.
    await this.pool.query(
      `INSERT INTO wallets (user_id, chain, address, sealed_key) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, chain) DO NOTHING`,
      [userId, CHAIN, fresh.address, this.vault.seal(fresh.privateKey)],
    );
    return this.signerFor(userId);
  }
}
