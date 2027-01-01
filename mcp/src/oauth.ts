import { createHash, randomBytes } from 'node:crypto';
import express, { type Response, type Router } from 'express';
import type pg from 'pg';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  OAuthClientMetadataSchema,
  type OAuthClientInformationFull,
  type OAuthTokenRevocationRequest,
  type OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { GithubOAuth } from './github.ts';
import type { UserRepo } from './users.ts';
import { consentPage, messagePage } from './pages.ts';
import { safeFetch } from './safe-fetch.ts';

/**
 * The connector is its own OAuth 2.1 authorization server (what MCP clients
 * such as Claude, ChatGPT and Gemini expect), with GitHub as the identity
 * provider behind it:
 *
 *   client -> /authorize -> GitHub -> /oauth/github/callback -> consent page
 *          -> /oauth/consent -> client redirect_uri?code -> /token
 *
 * Tokens are opaque random strings; only their SHA-256 is stored.
 */

const SESSION_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_S = 30 * 86_400;
const REFRESH_TTL_S = 180 * 86_400;
export const SCOPE = 'bosphor';

const token = () => randomBytes(32).toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Registered clients: Dynamic Client Registration rows, plus Client ID Metadata
 * Documents (the client id is an https URL serving the client's metadata).
 */
export class PgClientsStore implements OAuthRegisteredClientsStore {
  private readonly cimdCache = new Map<string, { info: OAuthClientInformationFull; at: number }>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly fetchMetadata: (url: string) => Promise<unknown> = defaultFetchMetadata,
  ) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    if (clientId.startsWith('https://')) return this.metadataDocumentClient(clientId);
    const res = await this.pool.query('SELECT info FROM oauth_clients WHERE client_id = $1', [clientId]);
    return res.rows[0]?.info as OAuthClientInformationFull | undefined;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
  ): Promise<OAuthClientInformationFull> {
    const full = client as OAuthClientInformationFull;
    await this.pool.query('INSERT INTO oauth_clients (client_id, info) VALUES ($1, $2)', [full.client_id, full]);
    return full;
  }

  private async metadataDocumentClient(url: string): Promise<OAuthClientInformationFull | undefined> {
    const cached = this.cimdCache.get(url);
    if (cached && Date.now() - cached.at < 3_600_000) return cached.info;
    let doc: unknown;
    try {
      doc = await this.fetchMetadata(url);
    } catch {
      return undefined;
    }
    const parsed = OAuthClientMetadataSchema.safeParse(doc);
    if (!parsed.success || (doc as { client_id?: unknown }).client_id !== url) return undefined;
    const info: OAuthClientInformationFull = {
      ...parsed.data,
      client_id: url,
      token_endpoint_auth_method: 'none',
    };
    this.cimdCache.set(url, { info, at: Date.now() });
    return info;
  }
}

async function defaultFetchMetadata(url: string): Promise<unknown> {
  const { bytes } = await safeFetch(url, { maxBytes: 64 * 1024, timeoutMs: 5_000 });
  return JSON.parse(new TextDecoder().decode(bytes));
}

export interface OAuthOptions {
  pool: pg.Pool;
  users: UserRepo;
  github: GithubOAuth;
  clients: PgClientsStore;
  /** Public base URL, e.g. https://mcp.bosphor.xyz */
  baseUrl: URL;
}

export class BosphorOAuthProvider implements OAuthServerProvider {
  constructor(private readonly o: OAuthOptions) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return this.o.clients;
  }

  get githubRedirectUri(): string {
    return new URL('/oauth/github/callback', this.o.baseUrl).toString();
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const id = token();
    await this.o.pool.query(
      'INSERT INTO oauth_sessions (id, client_id, params, expires_at) VALUES ($1, $2, $3, $4)',
      [
        id,
        client.client_id,
        { ...params, resource: params.resource?.toString(), clientName: client.client_name ?? null },
        new Date(Date.now() + SESSION_TTL_MS),
      ],
    );
    res.redirect(this.o.github.authorizeUrl(id, this.githubRedirectUri));
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = await this.codeRow(client, code);
    return row.code_challenge as string;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const row = await this.codeRow(client, code);
    // Single use: delete before issuing so a replayed code fails.
    const del = await this.o.pool.query('DELETE FROM oauth_codes WHERE code = $1', [code]);
    if (del.rowCount !== 1) throw new InvalidGrantError('authorization code already used');
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri mismatch');
    return this.issue(client.client_id, row.user_id as number, (row.resource as string | null) ?? null);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const res = await this.o.pool.query(
      `UPDATE oauth_tokens SET revoked = true
       WHERE token_hash = $1 AND kind = 'refresh' AND client_id = $2 AND NOT revoked AND expires_at > now()
       RETURNING user_id, resource`,
      [sha256(refreshToken), client.client_id],
    );
    if (!res.rows[0]) throw new InvalidGrantError('invalid refresh token');
    return this.issue(client.client_id, res.rows[0].user_id as number, (res.rows[0].resource as string | null) ?? null);
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const res = await this.o.pool.query(
      `SELECT client_id, user_id, resource, expires_at FROM oauth_tokens
       WHERE token_hash = $1 AND kind = 'access' AND NOT revoked`,
      [sha256(accessToken)],
    );
    const row = res.rows[0];
    if (!row) throw new InvalidTokenError('unknown token');
    const expiresAt = Math.floor((row.expires_at as Date).getTime() / 1000);
    const info: AuthInfo = {
      token: accessToken,
      clientId: row.client_id as string,
      scopes: [SCOPE],
      expiresAt,
      extra: { userId: row.user_id as number },
    };
    if (row.resource) info.resource = new URL(row.resource as string);
    return info;
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.o.pool.query('UPDATE oauth_tokens SET revoked = true WHERE token_hash = $1', [sha256(request.token)]);
  }

  /** Routes for the GitHub callback and the consent decision. */
  routes(): Router {
    const router = express.Router();

    router.get('/oauth/github/callback', async (req, res) => {
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const session = await this.session(state);
      if (!session) {
        res.status(400).send(messagePage('Sign-in expired', 'This sign-in link has expired. Start the connection again from your assistant.'));
        return;
      }
      if (!code) {
        await this.redirectError(res, session, 'access_denied', 'GitHub sign-in was cancelled');
        return;
      }
      try {
        const profile = await this.o.github.profileFromCode(code, this.githubRedirectUri);
        const { user, reason } = await this.o.users.upsertFromGithub(profile);
        if (reason) {
          res.status(403).send(messagePage('Not available for this account', reason));
          return;
        }
        await this.o.pool.query('UPDATE oauth_sessions SET user_id = $1 WHERE id = $2', [user.id, state]);
        const clientName = (session.params.clientName as string | null) ?? 'your assistant';
        res.send(consentPage({ login: user.githubLogin, sessionId: state, clientName }));
      } catch (err) {
        res.status(502).send(messagePage('Sign-in failed', err instanceof Error ? err.message : String(err)));
      }
    });

    router.post('/oauth/consent', express.urlencoded({ extended: false }), async (req, res) => {
      const id = typeof req.body?.session === 'string' ? req.body.session : '';
      const session = await this.session(id);
      if (!session || !session.userId) {
        res.status(400).send(messagePage('Sign-in expired', 'This sign-in has expired. Start the connection again from your assistant.'));
        return;
      }
      await this.o.pool.query('DELETE FROM oauth_sessions WHERE id = $1', [id]);
      if (req.body?.decision !== 'allow') {
        await this.redirectError(res, session, 'access_denied', 'You cancelled the connection');
        return;
      }
      await this.o.users.recordConsent(session.userId);
      const code = token();
      const p = session.params;
      await this.o.pool.query(
        `INSERT INTO oauth_codes (code, client_id, user_id, code_challenge, redirect_uri, resource, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [code, session.clientId, session.userId, p.codeChallenge, p.redirectUri, p.resource ?? null, new Date(Date.now() + CODE_TTL_MS)],
      );
      const target = new URL(p.redirectUri as string);
      target.searchParams.set('code', code);
      if (p.state) target.searchParams.set('state', p.state as string);
      res.redirect(target.toString());
    });

    return router;
  }

  private async session(id: string): Promise<{
    clientId: string;
    params: Record<string, unknown>;
    userId: number | null;
  } | null> {
    if (!id) return null;
    const res = await this.o.pool.query(
      'SELECT client_id, params, user_id FROM oauth_sessions WHERE id = $1 AND expires_at > now()',
      [id],
    );
    const r = res.rows[0];
    if (!r) return null;
    return { clientId: r.client_id as string, params: r.params as Record<string, unknown>, userId: (r.user_id as number | null) ?? null };
  }

  private async redirectError(
    res: Response,
    session: { params: Record<string, unknown> },
    error: string,
    description: string,
  ): Promise<void> {
    const target = new URL(session.params.redirectUri as string);
    target.searchParams.set('error', error);
    target.searchParams.set('error_description', description);
    if (session.params.state) target.searchParams.set('state', session.params.state as string);
    res.redirect(target.toString());
  }

  private async codeRow(client: OAuthClientInformationFull, code: string): Promise<Record<string, unknown>> {
    const res = await this.o.pool.query(
      'SELECT * FROM oauth_codes WHERE code = $1 AND client_id = $2 AND expires_at > now()',
      [code, client.client_id],
    );
    if (!res.rows[0]) throw new InvalidGrantError('invalid or expired authorization code');
    return res.rows[0] as Record<string, unknown>;
  }

  private async issue(clientId: string, userId: number, resource: string | null): Promise<OAuthTokens> {
    const access = token();
    const refresh = token();
    const now = Date.now();
    for (const [kind, t, ttl] of [
      ['access', access, ACCESS_TTL_S],
      ['refresh', refresh, REFRESH_TTL_S],
    ] as const) {
      await this.o.pool.query(
        'INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, resource, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [sha256(t), kind, clientId, userId, resource, new Date(now + ttl * 1000)],
      );
    }
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
  }
}
