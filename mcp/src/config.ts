import { parseEther } from 'ethers';
import { TESTNET } from '@bosphor/sdk/evm';
import { parseLoginList } from './eligibility.ts';

/** Runtime configuration, read once from the environment. Missing secrets fail startup. */
export interface Config {
  port: number;
  baseUrl: URL;
  databaseUrl: string;
  masterKey: string;
  githubClientId: string;
  githubClientSecret: string;
  faucetPrivateKey: string;
  evmRpcUrl: string;
  relayerUrl: string;
  storeLimit: number;
  extraExcludedLogins: string[];
  perStoreBudgetWei: bigint;
  gasReserveWei: bigint;
  faucetFloorWei: bigint;
  proofTimeoutMs: number;
  waitForSubmitMs: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`missing required environment variable ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3030),
    baseUrl: new URL(env.MCP_BASE_URL ?? 'https://mcp.bosphor.xyz'),
    databaseUrl: required(env, 'DATABASE_URL'),
    masterKey: required(env, 'MCP_MASTER_KEY'),
    githubClientId: required(env, 'GITHUB_CLIENT_ID'),
    githubClientSecret: required(env, 'GITHUB_CLIENT_SECRET'),
    faucetPrivateKey: required(env, 'MCP_FAUCET_PRIVATE_KEY'),
    evmRpcUrl: env.EVM_RPC_URL ?? TESTNET.evm.rpcUrl,
    relayerUrl: env.RELAYER_URL ?? TESTNET.relayerUrl,
    storeLimit: Number(env.MCP_STORE_LIMIT ?? 10),
    extraExcludedLogins: parseLoginList(env.MCP_EXCLUDED_GITHUB_LOGINS),
    perStoreBudgetWei: parseEther(env.MCP_PER_STORE_BUDGET_ETH ?? '0.002'),
    gasReserveWei: parseEther(env.MCP_GAS_RESERVE_ETH ?? '0.0005'),
    faucetFloorWei: parseEther(env.MCP_FAUCET_FLOOR_ETH ?? '0.2'),
    proofTimeoutMs: Number(env.MCP_PROOF_TIMEOUT_MS ?? 20 * 60_000),
    waitForSubmitMs: Number(env.MCP_WAIT_FOR_SUBMIT_MS ?? 45_000),
  };
}
