import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';

/** Prometheus metrics for the connector, scraped by the existing Prometheus. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: 'bosphor_mcp_' });
  const storeEvents = new Counter({
    name: 'bosphor_mcp_store_events_total',
    help: 'Store lifecycle events (reserved, submitted, proven, failed)',
    labelNames: ['event'] as const,
    registers: [registry],
  });
  const faucetBalance = new Gauge({
    name: 'bosphor_mcp_faucet_balance_eth',
    help: 'Sepolia ETH left in the MCP faucet wallet',
    registers: [registry],
  });
  const faucetReadErrors = new Counter({
    name: 'bosphor_mcp_faucet_balance_read_errors_total',
    help: 'Failed reads of the MCP faucet balance',
    registers: [registry],
  });
  const users = new Gauge({
    name: 'bosphor_mcp_users',
    help: 'Trial users by eligibility',
    labelNames: ['eligible'] as const,
    registers: [registry],
  });
  return { registry, storeEvents, faucetBalance, faucetReadErrors, users };
}

export type Metrics = ReturnType<typeof createMetrics>;
