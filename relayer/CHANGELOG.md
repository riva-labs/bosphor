# Changelog

## 0.20.0 (2026-12-15)

### Features

- feat(relayer): persist a Walrus write checkpoint per staged intent

### Bug Fixes

- fix(relayer): hold stores during a Walrus outage instead of dead-lettering
- fix(relayer): resume a registered Walrus blob instead of paying again

## 0.19.0 (2026-12-10)

### Features

- feat(relayer): expose a lazily created Sui GraphQL client
- feat(relayer): add SUI_GRAPHQL_URL config for event intake

### Bug Fixes

- fix(relayer): page IntentReceived via GraphQL instead of scanning checkpoints

## 0.18.1 (2026-11-19)

### Bug Fixes

- fix(relayer): move test-exclude to glob 13 so coverage globbing works
- fix(relayer): patch vulnerable transitive dependencies

## 0.18.0 (2026-11-17)

### Features

- feat(relayer): fail over between Solana RPC endpoints
- feat(relayer): fail over between Sui gRPC endpoints
- feat(relayer): fail over between EVM RPC endpoints
- feat(relayer): add bosphor_relayer_rpc_failover_total metric
- feat(relayer): accept comma-separated RPC URL lists in config
- feat(relayer): add RPC endpoint failover pool and failover fetch

## 0.17.3 (2026-11-17)

### Bug Fixes

- fix(relayer): never dead-letter an intent on relayer funding faults
- fix(relayer): add a store_blocked metric for funding faults
- fix(relayer): add a classifier for operator funding faults

## 0.17.2 (2026-10-21)

### Bug Fixes

- fix(relayer): count orphan expiries in bosphor_relayer_staged_orphan_expired_total
- fix(relayer): warn and count a late IntentReceived on an expired row
- fix(relayer): report whether markReceived recorded the IntentReceived

## 0.17.1 (2026-10-21)

### Bug Fixes

- fix(relayer): floor STAGED_UNRECEIVED_TTL_MS at 1h and document it as a backstop
- fix(relayer): record the committed deadline when bytes are staged
- fix(relayer): refuse an upload whose staged row is already settled
- fix(relayer): reap un-received staged rows after STAGED_UNRECEIVED_TTL_MS
- fix(relayer): add expireUnreceived to settle bytes that never got a Sui event

## 0.17.0 (2026-09-27)

### Features

- feat(relayer): add GET /lz-fee/solana for browser Solana quotes
- feat(relayer): quote the live Solana LayerZero fee server-side

### Bug Fixes

- fix(relayer): answer POST /quote with 200 instead of 201
- fix(relayer): rate limit GET /lz-fee like the POST integrator routes
- fix(relayer): remember a failed Solana fee simulation for Retry-After

## 0.16.0 (2026-09-25)

### Features

- feat(relayer): serve the OpenAPI spec at GET /openapi.json and /openapi.yaml

## 0.15.0 (2026-09-24)

### Features

- feat(relayer): add kpi export script (ledger, latency, npm downloads)
- feat(relayer): add pure KPI aggregation over the ops ledger
- feat(relayer): record each completed store in the ops ledger after execute_store
- feat(relayer): add ops-ledger writer with backfill sweep and ledger module
- feat(relayer): add ledger ops, ledger bytes and rate-limit Prometheus counters
- feat(relayer): add durable storage_op_ledger store (exactly-once per intent)
- feat(relayer): persist app id, stored_at and ledger flag on staged intents
- feat(relayer): accept X-Bosphor-App on ingest and quote, reject malformed ids
- feat(relayer): serve /metrics on an internal METRICS_PORT, not the public API
- feat(relayer): rate-limit /blob, /blob/encode and /quote per IP and per app
- feat(relayer): open integrator API CORS to a configurable origin allowlist
- feat(relayer): add X-Bosphor-App integrator id validation

### Bug Fixes

- fix(relayer): harden integrator rate limits (bypass key, no spoofable app budget, bounded map)
- fix(relayer): claim only storable rows so orphans can't starve the queue

## 0.14.0 (2026-09-24)

### Features

- feat(relayer): add NETWORK testnet|mainnet config presets

### Bug Fixes

- fix(relayer): never echo an RPC URL (and its API key) in mainnet config errors
- fix(relayer): skip the testnet-only SUI->WAL swap on mainnet

## 0.13.6 (2026-09-24)

### Bug Fixes

- fix(relayer): apply the break-even guard to pending Solana escrows

## 0.13.5 (2026-09-24)

### Bug Fixes

- fix(relayer): address committed-epochs review (legacy rows, zero epochs, retry pricing)
- fix(relayer): reject quotes for epochs above the storable max
- fix(relayer): resolve committed epochs before spend and price the guard on them
- fix(relayer): store blobs for the committed epochs, capped by WALRUS_MAX_EPOCHS
- fix(relayer): persist committed storage epochs from IntentReceived
- fix(relayer): add committed storage-epochs resolution policy
- fix(relayer): claim only storable rows so orphans can't starve the queue

## 0.13.4 (2026-09-24)

### Bug Fixes

- fix(relayer): send execute_store without deadline on committed-deadline executor

## 0.13.3 (2026-09-24)

### Bug Fixes

- fix(relayer): keep a stored row claimable so a failed return leg retries

## 0.13.2 (2026-09-24)

### Bug Fixes

- fix(relayer): claim only storable rows so orphans can't starve the queue

## 0.13.1 (2026-09-24)

### Bug Fixes

- fix(relayer): cap return-leg retries so a wedge can't mint orphaned nonces

## 0.13.0 (2026-09-18)

### Features

- feat(relayer): add compute-latency metric isolating relayer reaction time

### Bug Fixes

- fix(relayer): stop presenting synthetic bench as the real <3s KPI

## 0.12.0 (2026-09-09)

### Features

- feat(relayer): send Solana return over genuine LZ (lz_send_proof to 40168)

## 0.11.0 (2026-09-05)

### Features

- feat(contracts): add USDC/CCTP payment path behind mocks (live wiring deferred)
- feat(relayer): event-driven store-queue drain + processing-latency benchmark
- feat(relayer): add BreakEvenGuard, SettlementReconciler, per-intent P&L
- feat(relayer): add full-stack QuoteEngine + quote endpoint, SDK priced quote
- feat(relayer): add multi-source PriceOracle with staleness and sanity bounds
- feat(relayer): add pure WalCostCalculator and surface real WAL cost

## 0.10.3 (2026-09-03)

### Bug Fixes

- fix(relayer): zero-init intents/lz-send/dead-letter counters for dashboards

## 0.10.2 (2026-09-03)

### Bug Fixes

- fix(relayer): self-heal the claim tick and bound the pg pool

## 0.10.1 (2026-09-01)

### Bug Fixes

- fix(relayer): cast size/cap params to bigint in the atomic upsert

## 0.10.0 (2026-09-01)

### Features

- feat(relayer): route ingest admission through the atomic upsert cap
- feat(relayer): atomic backpressure cap inside the byte upsert

## 0.9.3 (2026-09-01)

### Bug Fixes

- fix(relayer): serialize EVM sends and rebuild on nonce conflicts
- fix(relayer): add nonce-conflict classifier and fee-bump helpers

## 0.9.2 (2026-09-01)

### Bug Fixes

- fix(relayer): scope byte-recovery sweep to pre-store rows

## 0.9.1 (2026-09-01)

### Bug Fixes

- fix(scripts): authorize the operational relayer at deploy and in the repro script
- fix(relayer): validate LzReceiverConfig relayer authority before LZ send

## 0.9.0 (2026-09-01)

### Features

- feat(relayer): make the claim lease duration configurable via STORE_LEASE_MS
- feat(relayer): enforce single-writer with a claim lease in the staged store

## 0.8.0 (2026-09-01)

### Features

- feat(relayer): count return-leg settlement mode in the intent processor
- feat(relayer): add return-mode counter to the metrics service

## 0.7.3 (2026-09-01)

### Bug Fixes

- fix(relayer): validate LZ send worker config before building return PTBs

## 0.7.2 (2026-08-31)

### Bug Fixes

- fix(relayer): catch poll-tick rejections in the EVM lifecycle watcher
- fix(relayer): retry EVM bootstrap with backoff instead of crashing
- fix(relayer): classify the ethers bootstrap discovery failure as transient
- fix(relayer): pin the EVM provider to a static network from config

## 0.7.1 (2026-08-30)

### Bug Fixes

- fix(relayer): record the confirmed hop on the Solana return leg

## 0.7.0 (2026-08-30)

### Features

- feat(relayer): add POST /blob/encode to derive a blob id without storing

## 0.6.0 (2026-08-25)

### Features

- feat(relayer): self-heal missing bytes by re-fetching committed blob from Walrus

## 0.5.2 (2026-08-25)

### Bug Fixes

- fix(relayer): record Sui delivery digest on the received hop

## 0.5.1 (2026-08-24)

### Bug Fixes

- fix(relayer): create staged_intent table on boot (DI token erasure)

## 0.5.0 (2026-08-24)

### Features

- feat(relayer): durable-queue depth gauges + Grafana panels and alerts
- feat(relayer): reaper for expiry/purge + bounded graceful drain

## 0.4.0 (2026-08-24)

### Features

- feat(relayer): drive stores from the durable queue with a single-writer loop
- feat(relayer): durably stage ingested bytes + aggregate backpressure
- feat(relayer): add staged_intent durable store queue table + store

## 0.3.1 (2026-08-20)

### Bug Fixes

- fix(relayer): complete blob store when IntentReceived precedes bytes

## 0.3.0 (2026-08-18)

### Features

- feat(relayer): confirm Solana-origin intents on their origin chain
- feat(relayer): encode confirm_execution for the Solana adapter
- feat(relayer): record submitted hop for Solana-origin intents
- feat(relayer): decode Solana adapter IntentSubmitted events

### Bug Fixes

- fix(relayer): tolerate transient Solana RPC errors in the watcher

## 0.2.1 (2026-08-15)

### Bug Fixes

- fix(relayer): honor BOSPHOR_ENV_FILE for env isolation
- fix(relayer): use canonical big-endian blob id for ingest and return proof

## 0.2.0 (2026-08-11)

### Features

- feat(relayer): intent-aware ingest endpoint and commitment-bound store
- feat(relayer): track on-chain commitment and update execute_store PTB

## [0.1.3](https://github.com/riva-labs/bosphor/compare/relayer-v0.1.2...relayer-v0.1.3) (2026-07-31)

### Bug Fixes

* **relayer:** stop transient RPC blips flooding Sentry as errors ([#226](https://github.com/riva-labs/bosphor/issues/226)) ([1efe14a](https://github.com/riva-labs/bosphor/commit/1efe14a7464debf63e2f79b12bb01ef0796f0531))

## [0.1.2](https://github.com/riva-labs/bosphor/compare/relayer-v0.1.1...relayer-v0.1.2) (2026-07-30)

### Features

* **canary:** alerting, Grafana dashboard, and probe timing fix ([#141](https://github.com/riva-labs/bosphor/issues/141)) ([bf2b293](https://github.com/riva-labs/bosphor/commit/bf2b2932ecdd9ff2feffcebfdee96affc3751fa2))
* **canary:** wallet balance + gas guards and relayer WAL auto top-up ([#145](https://github.com/riva-labs/bosphor/issues/145)) ([870f65c](https://github.com/riva-labs/bosphor/commit/870f65ca721f1aece4925dbcd132f36c77856638))
* **relayer:** extend SuiService with walrus SDK plugin and migrate config ([#102](https://github.com/riva-labs/bosphor/issues/102)) ([a139482](https://github.com/riva-labs/bosphor/commit/a139482f3bb06e8e3f10367865fdc4f1334d7bc6))
* **relayer:** intent lifecycle store + public feed API ([#160](https://github.com/riva-labs/bosphor/issues/160)) ([195e903](https://github.com/riva-labs/bosphor/commit/195e903c0caceaa37f5fc29a42f0c6900dbc16cc))
* **relayer:** migrate Sui transport from JSON-RPC to gRPC ([#96](https://github.com/riva-labs/bosphor/issues/96)) ([ba0667c](https://github.com/riva-labs/bosphor/commit/ba0667cb7bc4ea0618c88174bb8968657044b246))
* **relayer:** migrate WalrusService uploads to SDK writeBlob ([#104](https://github.com/riva-labs/bosphor/issues/104)) ([7805881](https://github.com/riva-labs/bosphor/commit/78058813553ee6743cb33f35b44aebf172e9f10b))
* **relayer:** Prometheus /metrics endpoint + drop premature EVM-path lz_send ([#139](https://github.com/riva-labs/bosphor/issues/139)) ([d6d797e](https://github.com/riva-labs/bosphor/commit/d6d797e291f32fddfd991abb16effd9948740e48)), closes [#138](https://github.com/riva-labs/bosphor/issues/138)
* **relayer:** Sentry runtime error tracking for relayer + canary ([#158](https://github.com/riva-labs/bosphor/issues/158)) ([6c4cafc](https://github.com/riva-labs/bosphor/commit/6c4cafc14c6099d50465ca88574a3eba33df2b38))
* waitlist capture API + CTA page (M2 adoption signals) ([#172](https://github.com/riva-labs/bosphor/issues/172)) ([60133dd](https://github.com/riva-labs/bosphor/commit/60133dd86a314dc7fa69e2233172b49c1074553b))

### Bug Fixes

* **relayer:** make Sui return path reliable end-to-end ([#128](https://github.com/riva-labs/bosphor/issues/128)) ([34ea6a5](https://github.com/riva-labs/bosphor/commit/34ea6a51755982f7bd9008d6d7e8428e7e90043d))
* **relayer:** network-aware WAL coin type (mainnet balance gauge reads 0) ([#187](https://github.com/riva-labs/bosphor/issues/187)) ([00070cc](https://github.com/riva-labs/bosphor/commit/00070cc0eff7bfafce575328ed0f52b11b1b2f58))
* **relayer:** publish SUI balance and init WAL top-up counter every check ([#169](https://github.com/riva-labs/bosphor/issues/169)) ([d513a50](https://github.com/riva-labs/bosphor/commit/d513a5051be820fc8092f782389a46a727bedea2))
* **relayer:** refresh Walrus SDK cache before every upload ([#144](https://github.com/riva-labs/bosphor/issues/144)) ([97c1c38](https://github.com/riva-labs/bosphor/commit/97c1c38fd5f8b464613b99fe8b877ca215b5576f))
* **relayer:** remove findBlobObject dead code ([#105](https://github.com/riva-labs/bosphor/issues/105)) ([9197514](https://github.com/riva-labs/bosphor/commit/919751427f817c43fca8b78dc88c2e187af9eb40))
* **relayer:** stabilization fixes (getLogs head-lag + Walrus tip cap) ([#185](https://github.com/riva-labs/bosphor/issues/185)) ([3211e0b](https://github.com/riva-labs/bosphor/commit/3211e0b4b3cac14f3f508fd35b37f5d928d5abe4))

## [0.1.1](https://github.com/riva-labs/bosphor/compare/relayer-v0.1.0...relayer-v0.1.1) (2026-06-06)

### Features

* **relayer:** migrate Sui transport from JSON-RPC to gRPC ([#96](https://github.com/riva-labs/bosphor/issues/96)) ([ba0667c](https://github.com/riva-labs/bosphor/commit/ba0667cb7bc4ea0618c88174bb8968657044b246))
