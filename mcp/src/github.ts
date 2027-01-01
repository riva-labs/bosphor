import type { GithubProfile } from './eligibility.ts';

/**
 * GitHub as the identity provider. The connector only reads the public profile
 * (`read:user` is not needed for public fields, so no scope is requested); the
 * GitHub token is used once to read it and never stored.
 */
export interface GithubOAuth {
  authorizeUrl(state: string, redirectUri: string): string;
  /** Exchange a callback code for the user's public profile. */
  profileFromCode(code: string, redirectUri: string): Promise<GithubProfile>;
}

export interface GithubOAuthOptions {
  clientId: string;
  clientSecret: string;
  /** Overridable for tests. */
  webBase?: string;
  apiBase?: string;
  fetch?: typeof fetch;
}

export class GithubOAuthClient implements GithubOAuth {
  private readonly web: string;
  private readonly api: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly o: GithubOAuthOptions) {
    this.web = o.webBase ?? 'https://github.com';
    this.api = o.apiBase ?? 'https://api.github.com';
    this.fetchFn = o.fetch ?? fetch;
  }

  authorizeUrl(state: string, redirectUri: string): string {
    const u = new URL('/login/oauth/authorize', this.web);
    u.searchParams.set('client_id', this.o.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('allow_signup', 'true');
    return u.toString();
  }

  async profileFromCode(code: string, redirectUri: string): Promise<GithubProfile> {
    const tokenRes = await this.fetchFn(new URL('/login/oauth/access_token', this.web), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const token = (await tokenRes.json()) as { access_token?: string; error_description?: string };
    if (!tokenRes.ok || !token.access_token) {
      throw new Error(`GitHub sign-in failed: ${token.error_description ?? `HTTP ${tokenRes.status}`}`);
    }
    const userRes = await this.fetchFn(new URL('/user', this.api), {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token.access_token}`,
        'user-agent': 'bosphor-mcp',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!userRes.ok) throw new Error(`GitHub profile request failed: HTTP ${userRes.status}`);
    const u = (await userRes.json()) as { id?: number; login?: string; created_at?: string; public_repos?: number };
    if (typeof u.id !== 'number' || typeof u.login !== 'string' || typeof u.created_at !== 'string') {
      throw new Error('GitHub returned an incomplete profile');
    }
    return { id: u.id, login: u.login, createdAt: u.created_at, publicRepos: u.public_repos ?? 0 };
  }
}
