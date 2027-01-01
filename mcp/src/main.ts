import { JsonRpcProvider, formatEther } from 'ethers';
import { blobIdToBase64Url, fetchQuote, walrusBlobUrl, TESTNET, type Hex } from '@bosphor/sdk/evm';
import { loadConfig } from './config.ts';
import { createPool, migrate } from './db.ts';
import { DEFAULT_POLICY } from './eligibility.ts';
import { Faucet } from './faucet.ts';
import { GithubOAuthClient } from './github.ts';
import { KeyVault } from './key-vault.ts';
import { createMetrics } from './metrics.ts';
import { BosphorOAuthProvider, PgClientsStore } from './oauth.ts';
import { safeFetch } from './safe-fetch.ts';
import { createApp } from './server.ts';
import { PgStoreRepo } from './store-repo.ts';
import { StoreService } from './store-service.ts';
import type { IntentHop } from './tools.ts';
import { Uploads } from './uploads.ts';
import { ReceiptService } from './receipt-service.ts';
import { UserRepo } from './users.ts';
import { MAX_STORE_BYTES } from './content.ts';
import { MCP_APP_ID, PgWalletProvider } from './wallets.ts';

const cfg = loadConfig();
const pool = createPool(cfg.databaseUrl);
await migrate(pool);

const metrics = createMetrics();
const vault = new KeyVault(cfg.masterKey);
const users = new UserRepo(pool, DEFAULT_POLICY);
const wallets = new PgWalletProvider(pool, vault, cfg.evmRpcUrl, cfg.relayerUrl);
const faucet = new Faucet({
  rpcUrl: cfg.evmRpcUrl,
  privateKey: cfg.faucetPrivateKey,
  gasReserveWei: cfg.gasReserveWei,
  perStoreBudgetWei: cfg.perStoreBudgetWei,
});
const storeRepo = new PgStoreRepo(pool);
const stores = new StoreService({
  repo: storeRepo,
  wallets,
  funder: faucet,
  limit: cfg.storeLimit,
  limitOf: (userId) => users.storeLimit(userId),
  maxBytes: MAX_STORE_BYTES,
  proofTimeoutMs: cfg.proofTimeoutMs,
  waitForSubmitMs: cfg.waitForSubmitMs,
  log: (m) => console.log(`[store] ${m}`),
  onEvent: (e) => metrics.storeEvents.inc({ event: e }),
});
const uploads = new Uploads(pool);
const oauth = new BosphorOAuthProvider({
  pool,
  users,
  github: new GithubOAuthClient({ clientId: cfg.githubClientId, clientSecret: cfg.githubClientSecret }),
  clients: new PgClientsStore(pool),
  baseUrl: cfg.baseUrl,
});

const relayer = cfg.relayerUrl.replace(/\/+$/, '');

// The picker polls store_status for every file it shows; share one read of the
// relayer's public feed across those calls so they stay under its rate limit.
let feedCache: { at: number; value: Promise<{ intentId: string; hops: IntentHop[] }[] | null> } | null = null;
function recentIntents(): Promise<{ intentId: string; hops: IntentHop[] }[] | null> {
  if (feedCache && Date.now() - feedCache.at < 4_000) return feedCache.value;
  const value = (async () => {
    const res = await fetch(`${relayer}/public/intents?limit=200`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    return ((await res.json()) as { intents?: { intentId: string; hops: IntentHop[] }[] }).intents ?? null;
  })().catch(() => null);
  feedCache = { at: Date.now(), value };
  return value;
}

const links = {
  evmTx: (h: string) => `${TESTNET.evm.explorerUrl}/tx/${h}`,
  evmAddress: (a: string) => `${TESTNET.evm.explorerUrl}/address/${a}`,
  receipt: (i: string) => new URL(`/r/${i}`, cfg.baseUrl).toString(),
  walruscanBlob: (b: string) => `https://walruscan.com/testnet/blob/${blobIdToBase64Url(b as Hex)}`,
};
const readBlob = async (blobId: string) =>
  (await safeFetch(walrusBlobUrl(blobId as Hex), { maxBytes: MAX_STORE_BYTES + 1024 })).bytes;
const evm = new JsonRpcProvider(cfg.evmRpcUrl, undefined, { staticNetwork: true });
const receipts = new ReceiptService({
  getByIntent: (i) => storeRepo.getByIntent(i),
  hops: async (i) => (await recentIntents())?.find((x) => x.intentId.toLowerCase() === i.toLowerCase())?.hops ?? null,
  readBlob,
  links,
  async payment(txHash) {
    const tx = await evm.getTransaction(txHash);
    if (!tx) return null;
    const receipt = await evm.getTransactionReceipt(txHash);
    if (!receipt) return { status: 'pending', from: tx.from, valueWei: tx.value, feeWei: null, blockNumber: null, timestamp: null };
    const block = await evm.getBlock(receipt.blockNumber);
    return {
      status: receipt.status === 1 ? 'success' : 'reverted',
      from: tx.from,
      valueWei: tx.value,
      feeWei: receipt.gasUsed * receipt.gasPrice,
      blockNumber: receipt.blockNumber,
      timestamp: block?.timestamp ?? null,
    };
  },
});

const app = createApp({
  baseUrl: cfg.baseUrl,
  oauth,
  uploads,
  metrics,
  receipts,
  tools: {
    users,
    stores,
    storeRepo,
    wallets,
    uploads,
    baseUrl: cfg.baseUrl,
    async quote(sizeBytes) {
      const q = await fetchQuote(relayer, { sizeBytes, originToken: 'ETH' }, { appId: MCP_APP_ID });
      const { walCostUsd, suiGasUsd, returnLzUsd, forwardLzUsd } = q.breakdown;
      return { totalWei: q.totalNative, breakdownUsd: { walrus: walCostUsd, suiGas: suiGasUsd, returnLayerZero: returnLzUsd, forwardLayerZero: forwardLzUsd } };
    },
    fetchUrl: (url) => safeFetch(url, { maxBytes: MAX_STORE_BYTES }),
    readBlob,
    async intentHops(intentId) {
      const feed = await recentIntents();
      return feed?.find((i) => i.intentId.toLowerCase() === intentId.toLowerCase())?.hops ?? null;
    },
    links,
  },
});

await stores.resume();

// Background gauges: faucet balance (alerting) and user counts (KPI at a glance).
async function refreshGauges(): Promise<void> {
  try {
    metrics.faucetBalance.set(Number(formatEther(await faucet.balance())));
  } catch (err) {
    metrics.faucetReadErrors.inc();
    console.error(`[faucet] balance read failed: ${err}`);
  }
  const res = await pool.query('SELECT eligible, count(*)::int AS n FROM users GROUP BY eligible');
  metrics.users.reset();
  for (const r of res.rows) metrics.users.set({ eligible: String(r.eligible) }, r.n as number);
}
await refreshGauges().catch((err) => console.error(`[gauges] ${err}`));
setInterval(() => void refreshGauges().catch((err) => console.error(`[gauges] ${err}`)), 60_000).unref();
setInterval(() => void uploads.purgeExpired().catch(() => {}), 3_600_000).unref();

const server = app.listen(cfg.port, () => {
  console.log(`[mcp] Bosphor MCP connector on :${cfg.port} (${cfg.baseUrl.origin}), faucet ${faucet.address}`);
});

const shutdown = () => {
  server.close();
  void stores.drain().finally(() => pool.end().finally(() => process.exit(0)));
  // Proofs can take minutes; in-flight stores resume on the next start.
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
