import type pg from 'pg';
import { checkEligibility, type EligibilityPolicy, type GithubProfile } from './eligibility.ts';

export interface User {
  id: number;
  githubId: number;
  githubLogin: string;
  githubCreatedAt: Date | null;
  publicRepos: number;
  eligible: boolean;
  consentedAt: Date | null;
  createdAt: Date;
}

function toUser(r: Record<string, unknown>): User {
  return {
    id: r.id as number,
    githubId: Number(r.github_id),
    githubLogin: r.github_login as string,
    githubCreatedAt: (r.github_created_at as Date | null) ?? null,
    publicRepos: r.public_repos as number,
    eligible: r.eligible as boolean,
    consentedAt: (r.consented_at as Date | null) ?? null,
    createdAt: r.created_at as Date,
  };
}

const COLUMNS = 'id, github_id, github_login, github_created_at, public_repos, eligible, consented_at, created_at';

export class UserRepo {
  constructor(
    private readonly pool: pg.Pool,
    private readonly policy: EligibilityPolicy,
  ) {}

  /**
   * Insert or refresh a user from their GitHub profile and re-evaluate the
   * eligibility policy. Returns the user and, when ineligible, why.
   */
  async upsertFromGithub(p: GithubProfile): Promise<{ user: User; reason: string | null }> {
    const verdict = checkEligibility(p, this.policy);
    const res = await this.pool.query(
      `INSERT INTO users (github_id, github_login, github_created_at, public_repos, eligible)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (github_id) DO UPDATE SET github_login = $2, github_created_at = $3,
         public_repos = $4, eligible = $5, last_seen_at = now()
       RETURNING ${COLUMNS}`,
      [p.id, p.login, p.createdAt, p.publicRepos, verdict.eligible],
    );
    return { user: toUser(res.rows[0]), reason: verdict.eligible ? null : verdict.reason };
  }

  async get(id: number): Promise<User | null> {
    const res = await this.pool.query(`SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  /** The user's own store limit, or null for the default. */
  async storeLimit(id: number): Promise<number | null> {
    const res = await this.pool.query('SELECT store_limit FROM users WHERE id = $1', [id]);
    return (res.rows[0]?.store_limit as number | null | undefined) ?? null;
  }

  async recordConsent(id: number): Promise<void> {
    await this.pool.query('UPDATE users SET consented_at = COALESCE(consented_at, now()) WHERE id = $1', [id]);
  }
}
