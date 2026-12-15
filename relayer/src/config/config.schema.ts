import * as Joi from 'joi';
import {
  MAINNET_PRESET,
  NETWORKS,
  TESTNET_PRESET,
  mainnetConsistencyErrors,
} from './network-presets';

const isMainnet = { is: 'mainnet' } as const;

/**
 * A key with a per-network default: testnet falls back to its historical value,
 * mainnet uses its canonical preset or, when there is none, must be set.
 */
function presetNumber(testnet: number, mainnet?: number): Joi.NumberSchema {
  return Joi.number()
    .integer()
    .when('NETWORK', {
      ...isMainnet,
      then: mainnet === undefined ? Joi.required() : Joi.number().default(mainnet),
      otherwise: Joi.number().default(testnet),
    });
}

function presetString(base: Joi.StringSchema, testnet: string, mainnet?: string): Joi.StringSchema {
  return base.when('NETWORK', {
    ...isMainnet,
    then: mainnet === undefined ? Joi.required() : Joi.string().default(mainnet),
    otherwise: Joi.string().default(testnet),
  });
}

/**
 * An RPC endpoint setting: one URL, or a comma-separated failover list whose
 * first URL is the primary (#524). Every entry must be a valid URI.
 */
function rpcUrlList(): Joi.StringSchema {
  return Joi.string().custom((value: string, helpers) => {
    const urls = value
      .split(',')
      .map((u) => u.trim())
      .filter((u) => u !== '');
    if (urls.length === 0) return helpers.error('string.uri');
    for (const url of urls) {
      if (Joi.string().uri().validate(url).error) return helpers.error('string.uri');
    }
    return value;
  }, 'RPC URL list');
}

export const configValidationSchema = Joi.object({
  // Network preset. testnet keeps every historical default (no behavior change
  // for a deployment that never sets NETWORK); mainnet has no testnet fallbacks,
  // so chain-specific values must be set explicitly or startup fails.
  NETWORK: Joi.string()
    .valid(...NETWORKS)
    .default('testnet'),

  // EVM
  // One RPC URL, or a comma-separated failover list (first = primary, #524).
  EVM_RPC_URL: rpcUrlList().required(),
  // Private key for the EVM relayer wallet (EVM_PRIVATE_KEY)
  EVM_RELAYER_KEY: Joi.string().required(),
  EVM_ADAPTER_ADDRESS: Joi.string().required(),
  // LayerZero EID of the EVM origin chain. Sepolia on testnet; required on
  // mainnet (the mainnet EVM chain is a deployment choice, not a default).
  EVM_DST_EID: presetNumber(TESTNET_PRESET.EVM_DST_EID),
  // Chain id of the network behind EVM_RPC_URL. Pinning it lets the provider
  // start with a static network instead of discovering the chain id over the
  // RPC at boot, so a flaky endpoint can never fail startup with an
  // "initial-network-discovery" timeout. Sepolia on testnet; required on mainnet.
  EVM_CHAIN_ID: presetNumber(TESTNET_PRESET.EVM_CHAIN_ID),

  // Sui
  // Selects network-specific constants (e.g. the WAL coin type). Follows NETWORK
  // by default; a mainnet config must not point it at testnet.
  SUI_NETWORK: presetString(
    Joi.string().valid('mainnet', 'testnet'),
    TESTNET_PRESET.SUI_NETWORK,
    MAINNET_PRESET.SUI_NETWORK,
  ),
  // Sui fullnode gRPC endpoint. Public testnet node on testnet; required on mainnet.
  // Accepts a comma-separated failover list (first = primary, #524).
  SUI_GRPC_URL: presetString(rpcUrlList(), TESTNET_PRESET.SUI_GRPC_URL),
  // Sui GraphQL endpoint. IntentReceived intake pages events here instead of
  // scanning every checkpoint over gRPC (#563). Public testnet indexer on
  // testnet; required on mainnet.
  SUI_GRAPHQL_URL: presetString(Joi.string().uri(), TESTNET_PRESET.SUI_GRAPHQL_URL),
  SUI_RELAYER_KEY: Joi.string().required(),
  SUI_PACKAGE_ID: Joi.string().required(),
  SUI_CONFIG_ID: Joi.string().required(),
  // Walrus System shared object. Required by the M3 execute_store PTB, which
  // takes the System object to bind the stored blob to the on-chain commitment.
  SUI_WALRUS_SYSTEM_ID: Joi.string().required(),
  SUI_LZ_PACKAGE_ID: Joi.string().optional().allow(''),
  SUI_LZ_CONFIG_ID: Joi.string().optional().allow(''),
  SUI_LZ_OAPP_ID: Joi.string().optional().allow(''),
  SUI_LZ_MESSAGING_CHANNEL: Joi.string().optional().allow(''),

  // LZ v2 infrastructure (Sui testnet shared objects)
  SUI_LZ_ENDPOINT_V2: Joi.string().optional().allow(''),
  SUI_LZ_ENDPOINT_V2_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_ULN302: Joi.string().optional().allow(''),
  SUI_LZ_ULN302_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_EXECUTOR_PKG: Joi.string().optional().allow(''),
  SUI_LZ_EXECUTOR_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_EXEC_FEE_LIB: Joi.string().optional().allow(''),
  SUI_LZ_EXEC_FEE_LIB_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_DVN_PKG: Joi.string().optional().allow(''),
  SUI_LZ_DVN_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_DVN_FEE_LIB: Joi.string().optional().allow(''),
  SUI_LZ_DVN_FEE_LIB_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_PRICE_FEED: Joi.string().optional().allow(''),
  SUI_LZ_PRICE_FEED_OBJ: Joi.string().optional().allow(''),
  SUI_LZ_TREASURY: Joi.string().optional().allow(''),
  SUI_LZ_TREASURY_OBJ: Joi.string().optional().allow(''),

  // Solana-origin support (M3 #242). When both SOLANA_RPC_URL and
  // SOLANA_PROGRAM_ID are set, the relayer watches the Solana adapter's
  // IntentSubmitted events and records their commitment, so ingest and
  // execute_store work for Solana-origin intents. Unset on the EVM-only
  // deployment, where the Solana watcher stays inert.
  // Accepts a comma-separated failover list (first = primary, #524).
  SOLANA_RPC_URL: rpcUrlList().optional().allow(''),
  SOLANA_PROGRAM_ID: Joi.string().optional().allow(''),
  // Sui address that receives the stored blob for a Solana-origin intent. A
  // Solana pubkey cannot own a Sui object, so the M3 single-relayer model routes
  // the blob to this address, defaulting to the relayer's own Sui address.
  SOLANA_SUI_RECIPIENT: Joi.string().optional().allow(''),
  // Origin endpoint id that identifies a Solana-origin intent, so its return
  // proof is confirmed on Solana rather than EVM. Solana devnet EID on testnet,
  // the canonical Solana mainnet EID (30168) on mainnet.
  SOLANA_SRC_EID: presetNumber(TESTNET_PRESET.SOLANA_SRC_EID, MAINNET_PRESET.SOLANA_SRC_EID),
  // Store-admin keypair (inline JSON secret-key array or a path to one) used to
  // sign the Solana return leg confirm_execution. Unset disables the return leg.
  SOLANA_RELAYER_KEYPAIR: Joi.string().optional().allow(''),
  // Live Solana -> Sui LayerZero fee (GET /lz-fee/solana). Served when the
  // Solana origin is configured and SOLANA_LZ_SUI_PEER is set. The endpoint and
  // ULN302 program ids are LayerZero's canonical Solana deployments (the same on
  // devnet and mainnet).
  SUI_EID: presetNumber(TESTNET_PRESET.SUI_EID, MAINNET_PRESET.SUI_EID),
  SOLANA_LZ_ENDPOINT_PROGRAM: Joi.string().default('76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6'),
  SOLANA_LZ_ULN_PROGRAM: Joi.string().default('7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH'),
  // The Sui OApp peer the Solana adapter sends to (bytes32). Testnet preset; on
  // mainnet set it explicitly to enable the fee endpoint.
  SOLANA_LZ_SUI_PEER: Joi.string()
    .pattern(/^0x[0-9a-fA-F]{64}$/)
    .allow('')
    .when('NETWORK', {
      ...isMainnet,
      otherwise: Joi.string().default(TESTNET_PRESET.SOLANA_LZ_SUI_PEER),
    }),
  // Executor options priced by the fee quote: must match what the SDK submits
  // (type-3, lzReceive gas 200k).
  SOLANA_LZ_OPTIONS: Joi.string()
    .pattern(/^0x([0-9a-fA-F]{2})*$/)
    .default('0x00030100110100000000000000000000000000030d40'),
  // How long one fee simulation is reused (ms).
  SOLANA_LZ_FEE_CACHE_MS: Joi.number().integer().min(0).default(30_000),

  // Walrus
  WALRUS_RELAY_URL: Joi.string().uri().required(),
  // Legacy fallback ONLY: blobs are stored for the user's committed storageEpochs.
  // This default applies solely to a commitment with no epochs (pre-upgrade rows).
  WALRUS_STORE_EPOCHS: Joi.number().integer().min(1).default(5),
  // Largest committed storage duration the relayer will store. A commitment above
  // it (or above Walrus's own max_epochs_ahead) is dead-lettered before any WAL
  // spend so the origin escrow refunds; it is never silently shortened.
  WALRUS_MAX_EPOCHS: Joi.number().integer().min(1).default(53),

  // WAL auto top-up: the relayer refills its own WAL (Walrus storage token) by
  // swapping SUI on the Walrus testnet exchange when the balance runs low.
  WAL_MIN_BALANCE_MIST: Joi.number().integer().default(500_000_000), // 0.5 WAL floor
  WAL_TOPUP_SUI_MIST: Joi.number().integer().default(1_000_000_000), // swap 1 SUI per top-up
  WAL_TOPUP_SUI_RESERVE_MIST: Joi.number().integer().default(1_000_000_000), // keep >=1 SUI for gas

  // Public intent feed / dashboard
  // Postgres connection for the IntentLifecycleStore. When unset, the relayer
  // falls back to an in-memory store (local dev / tests only; not durable).
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .optional()
    .allow(''),
  // Origin allowed to read the public API (CORS). The deployed dashboard. Always
  // kept in the allowlist when CORS_ORIGINS is an explicit list.
  DASHBOARD_ORIGIN: Joi.string().uri().default('https://status.bosphor.xyz'),
  // Integrator API CORS allowlist (comma-separated origins). `*` opens POST /blob,
  // POST /blob/encode and POST /quote to browser dApps on any origin (default).
  CORS_ORIGINS: Joi.string().default('*'),
  // Integrator API rate limits (in-memory fixed window). Apply to POST /blob/:id,
  // POST /blob/encode and POST /quote; over the budget the relayer answers 429.
  RATE_LIMIT_ENABLED: Joi.boolean().default(true),
  RATE_LIMIT_WINDOW_MS: Joi.number().integer().min(1000).default(60000), // 1 min
  RATE_LIMIT_PER_IP: Joi.number().integer().min(1).default(120),
  // Per X-Bosphor-App id, across all IPs. 0 = off (default): app ids are
  // self-declared, so anyone could exhaust another app's budget. Enable only
  // once app ids are authenticated.
  RATE_LIMIT_PER_APP: Joi.number().integer().min(0).default(0),
  // Comma-separated secrets for trusted server-side callers (e.g. a dApp backend
  // whose users all share its egress IP). A request carrying one in
  // X-Bosphor-Key skips the rate limits. Empty = no bypass.
  RATE_LIMIT_BYPASS_KEYS: Joi.string().allow('').default(''),
  // Tighter per-IP budget for the CPU-heavy POST /blob/encode.
  RATE_LIMIT_ENCODE_PER_IP: Joi.number().integer().min(1).default(30),
  // Derive the client IP from CF-Connecting-IP / X-Forwarded-For. Enable ONLY when
  // the relayer is reachable solely through a proxy that sets them (Cloudflare
  // tunnel + nginx); otherwise every client shares the proxy's IP (off) or could
  // spoof its IP (on while directly reachable).
  TRUST_PROXY: Joi.boolean().default(false),

  // Observability: Sentry runtime error tracking. When SENTRY_DSN is unset,
  // error reporting is disabled (the relayer runs unchanged).
  SENTRY_DSN: Joi.string().uri().optional().allow(''),
  SENTRY_ENVIRONMENT: Joi.string().default('production'),

  // M3 out-of-band ingest: absolute upper bound on an ingested blob, an
  // early safety cap before the exact committed-size check. Rejects an
  // oversized upload with a distinct reason (413) rather than allocating it.
  MAX_INGEST_BLOB_BYTES: Joi.number().integer().default(10485760), // 10 MiB

  // Aggregate backpressure ceiling for the durable store queue: total bytes held
  // across all staged (not-yet-stored) intents. Over this, ingest sheds load with
  // a 503 + Retry-After instead of buffering unbounded (the OOM guard). Only
  // enforced when DATABASE_URL is set (the durable queue is active).
  MAX_STAGED_BYTES: Joi.number().integer().default(268435456), // 256 MiB

  // Durable store queue processing knobs (single-writer loop).
  // How many intents the loop stores in parallel per tick.
  STORE_CONCURRENCY: Joi.number().integer().min(1).default(4),
  // Rows scanned per claim tick (an upper bound on per-tick work).
  STORE_BATCH_SIZE: Joi.number().integer().min(1).default(20),
  // Exponential backoff for a failed store attempt: min(BASE * 2^attempts, CAP).
  STORE_BACKOFF_BASE_MS: Joi.number().integer().default(2000),
  STORE_BACKOFF_CAP_MS: Joi.number().integer().default(300000), // 5 min
  // Pre-store attempts (blob not yet on Walrus+Sui) before dead-lettering.
  MAX_STORE_ATTEMPTS: Joi.number().integer().min(1).default(8),
  // Retry delay while Walrus itself is unavailable (#568). Such attempts are not
  // counted toward MAX_STORE_ATTEMPTS; the row waits until Walrus recovers or
  // its deadline passes (the reaper then expires it and the escrow refunds).
  STORE_WALRUS_OUTAGE_BACKOFF_MS: Joi.number().integer().min(1000).default(60000),
  // Return-leg attempts (blob already stored) before alerting. The storage is
  // safe, so this never dead-letters; it keeps retrying and raises a metric.
  RETURN_MAX_ATTEMPTS: Joi.number().integer().min(1).default(20),
  // Upper bound on one store attempt; a hung Walrus/Sui call is aborted and the
  // row rescheduled instead of pinning the in-process slot forever.
  STORE_ATTEMPT_TIMEOUT_MS: Joi.number().integer().default(120000), // 2 min
  // Claim lease duration (single-writer enforcement). A drained row is exclusive
  // to the claiming process until the lease expires; the owner renews implicitly
  // every claim tick by re-draining its own rows, so this only has to cover the
  // window between a process crash and takeover, never a whole store. Kept
  // generous (5x STORE_ATTEMPT_TIMEOUT_MS) so a live-but-slow store attempt is
  // never taken over mid-flight even if the claim loop stalls for minutes.
  STORE_LEASE_MS: Joi.number().integer().min(1).default(600000), // 10 min
  // Retention window for terminal rows (done/dead/expired). The reaper purges
  // rows older than this so the queue table does not grow without bound; the
  // durable evidence they carry lives in the intent_lifecycle feed regardless.
  STAGED_RETENTION_MS: Joi.number().integer().default(86400000), // 24 h
  // Backstop for active rows that buffered bytes but never got their Sui
  // IntentReceived (a lost or skipped forward delivery) AND carry no deadline
  // (ingest normally records the committed deadline, so expireDue settles those
  // on time). Without it they would stay active forever. An expired row refuses
  // re-uploads and ignores a late IntentReceived until it is purged, so keep this
  // well above the longest forward outage we expect to recover from (61h in
  // 2026-09). Floor 1h: forward delivery normally takes minutes.
  STAGED_UNRECEIVED_TTL_MS: Joi.number().integer().min(3600000).default(604800000), // 7 d
  // Graceful-shutdown drain budget. On SIGTERM the processor waits up to this
  // long for in-flight stores to settle before exiting; anything still active
  // resumes idempotently on next boot (no re-upload / re-record).
  SHUTDOWN_DRAIN_MS: Joi.number().integer().default(30000), // 30 s

  // Pricing + never-lose-money gate.
  // Sui -> origin return-leg LayerZero fee estimate (MIST) used by the quote and
  // the break-even recompute. The testnet default is testnet-calibrated; on
  // mainnet it must be measured and set explicitly.
  QUOTE_RETURN_LZ_FEE_MIST: presetString(
    Joi.string().pattern(/^\d+$/),
    TESTNET_PRESET.QUOTE_RETURN_LZ_FEE_MIST,
  ),
  // Break-even guard ('true' enables). Off on testnet, on by default on mainnet.
  BREAK_EVEN_GUARD_ENABLED: presetString(
    Joi.string(),
    TESTNET_PRESET.BREAK_EVEN_GUARD_ENABLED,
    MAINNET_PRESET.BREAK_EVEN_GUARD_ENABLED,
  ),

  // App
  INTENT_TTL_MS: Joi.number().integer().default(3600000),
  PORT: Joi.number().default(3000),
  // Internal Prometheus scrape port. /metrics is NOT served on PORT (it exposes
  // wallet balances); keep this port off the public tunnel / reverse proxy.
  METRICS_PORT: Joi.number().integer().min(1).max(65535).default(9464),
  METRICS_HOST: Joi.string().default('0.0.0.0'),
  // Optional bearer token required on scrapes (defence in depth).
  METRICS_TOKEN: Joi.string().optional().allow(''),
  LOG_LEVEL: Joi.string().default('info'),
}).custom((value: Record<string, unknown>, helpers) => {
  // Cross-field sanity for mainnet: catch a testnet value copied into a mainnet
  // config (a 40xxx EID, the Sepolia chain id, a testnet RPC URL) at startup.
  if (value.NETWORK !== 'mainnet') return value;
  const errors = mainnetConsistencyErrors(value);
  if (errors.length > 0) {
    return helpers.message({
      custom: `NETWORK=mainnet config is inconsistent: ${errors.join('; ')}`,
    });
  }
  return value;
});
