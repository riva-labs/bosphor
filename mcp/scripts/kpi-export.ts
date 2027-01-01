/**
 * KPI export for the M4 developer count: one row per trial developer with their
 * GitHub account, account age, consent time, trial wallet and store counts.
 * Reads only real rows from bosphor_mcp; prints markdown, and JSON with --json.
 * Bosphor team accounts (GRANTEE_LOGINS, plus MCP_EXCLUDED_GITHUB_LOGINS) can
 * use the trial but are left out of the count.
 *
 *   DATABASE_URL=postgres://... npm run kpi [-- --json]
 */
import pg from 'pg';
import { GRANTEE_LOGINS, parseLoginList } from '../src/eligibility.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required (the bosphor_mcp database)');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url });
const { rows } = await pool.query(`
  SELECT u.github_login, u.github_id, u.github_created_at, u.public_repos, u.consented_at, u.created_at,
         w.address,
         count(s.id) FILTER (WHERE s.counted)                 AS stores,
         count(s.id) FILTER (WHERE s.status = 'proven')       AS proven,
         min(s.created_at) FILTER (WHERE s.counted)           AS first_store,
         max(s.created_at) FILTER (WHERE s.counted)           AS last_store
  FROM users u
  LEFT JOIN wallets w ON w.user_id = u.id AND w.chain = 'sepolia'
  LEFT JOIN stores s ON s.user_id = u.id
  WHERE u.eligible AND u.consented_at IS NOT NULL
  GROUP BY u.id, w.address
  ORDER BY min(s.created_at) NULLS LAST, u.created_at`);
await pool.end();

const excluded = new Set([...GRANTEE_LOGINS, ...parseLoginList(process.env.MCP_EXCLUDED_GITHUB_LOGINS)]);
const devs = rows
  .filter((r) => !excluded.has((r.github_login as string).toLowerCase()))
  .map((r) => ({
    github: `https://github.com/${r.github_login}`,
    githubId: Number(r.github_id),
    accountCreated: (r.github_created_at as Date | null)?.toISOString().slice(0, 10) ?? null,
    publicRepos: r.public_repos as number,
    consentedAt: (r.consented_at as Date).toISOString(),
    sepoliaAddress: (r.address as string | null) ?? null,
    stores: Number(r.stores),
    proven: Number(r.proven),
    firstStore: (r.first_store as Date | null)?.toISOString() ?? null,
    lastStore: (r.last_store as Date | null)?.toISOString() ?? null,
  }));
const active = devs.filter((d) => d.proven > 0);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), developers: devs.length, withProvenStore: active.length, rows: devs }, null, 2));
} else {
  console.log(`# Bosphor MCP trial developers\n`);
  console.log(`Generated ${new Date().toISOString()}. Bosphor team accounts excluded: ${[...excluded].join(', ')}.\n`);
  console.log(`Consenting, eligible developers: ${devs.length}. With at least one proven store: ${active.length}. Proven stores: ${devs.reduce((n, d) => n + d.proven, 0)}.\n`);
  console.log('| GitHub | Account created | Public repos | Consent | Sepolia address | Stores | Proven |');
  console.log('|---|---|---|---|---|---|---|');
  for (const d of devs) {
    console.log(`| ${d.github} | ${d.accountCreated ?? 'n/a'} | ${d.publicRepos} | ${d.consentedAt.slice(0, 10)} | ${d.sepoliaAddress ?? 'none yet'} | ${d.stores} | ${d.proven} |`);
  }
}
