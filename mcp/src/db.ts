import pg from 'pg';

/**
 * Postgres access for the connector (database `bosphor_mcp`). The schema is
 * created idempotently at startup, so a fresh database needs no manual step.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                 SERIAL PRIMARY KEY,
  github_id          BIGINT UNIQUE NOT NULL,
  github_login       TEXT NOT NULL,
  github_created_at  TIMESTAMPTZ,
  public_repos       INTEGER NOT NULL DEFAULT 0,
  eligible           BOOLEAN NOT NULL,
  consented_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallets (
  user_id     INTEGER NOT NULL REFERENCES users(id),
  chain       TEXT NOT NULL,
  address     TEXT NOT NULL,
  sealed_key  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, chain)
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id   TEXT PRIMARY KEY,
  info        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL,
  params      JSONB NOT NULL,
  user_id     INTEGER REFERENCES users(id),
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code            TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  code_challenge  TEXT NOT NULL,
  redirect_uri    TEXT NOT NULL,
  resource        TEXT,
  expires_at      TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  client_id   TEXT NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  resource    TEXT,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked     BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS upload_sessions (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  filename    TEXT,
  bytes       BYTEA,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS stores (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  status          TEXT NOT NULL,
  counted         BOOLEAN NOT NULL DEFAULT true,
  source          TEXT NOT NULL,
  filename        TEXT,
  mime_type       TEXT,
  size            INTEGER,
  bytes           BYTEA,
  intent_id       TEXT UNIQUE,
  tx_hash         TEXT,
  total_wei       TEXT,
  blob_id         TEXT,
  end_epoch       BIGINT,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS session_token TEXT;
-- Per-user override of the default store limit (NULL keeps the default).
ALTER TABLE users ADD COLUMN IF NOT EXISTS store_limit INTEGER;
CREATE INDEX IF NOT EXISTS stores_user_idx ON stores (user_id, created_at DESC);
`;

export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 10 });
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(SCHEMA);
}
