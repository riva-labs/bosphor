import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testPool } from './test-pool.ts';
import { DEFAULT_POLICY, type GithubProfile } from './eligibility.ts';
import { UserRepo } from './users.ts';
import { BosphorOAuthProvider, PgClientsStore } from './oauth.ts';
import { PgStoreRepo } from './store-repo.ts';
import { StoreService, type BosphorClientLike } from './store-service.ts';
import { Uploads } from './uploads.ts';
import { createMetrics } from './metrics.ts';
import { createApp } from './server.ts';
import { ReceiptService } from './receipt-service.ts';
import type { GithubOAuth } from './github.ts';

/**
 * End-to-end through HTTP: a client registers (DCR), authorizes through a fake
 * GitHub and the consent page, exchanges the code with PKCE, then calls tools
 * over MCP. Only the chain and GitHub are faked.
 */

let server: Server;
let base: URL;
let pool: pg.Pool;
let service: StoreService;
const profiles = new Map<string, GithubProfile>();

const fakeGithub: GithubOAuth = {
  authorizeUrl: (state, redirectUri) => `https://github.test/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
  async profileFromCode(code) {
    const p = profiles.get(code);
    if (!p) throw new Error('bad code');
    return p;
  },
};

const fakeClient: BosphorClientLike = {
  async encode() { return {}; },
  async priceQuote() { return { escrowNative: 900n, forwardNative: 100n, totalNative: 1000n }; },
  async submitPaid() { return { intentId: `0x${randomBytes(32).toString('hex')}`, txHash: '0xfeed' }; },
  async upload() {},
  async awaitProof() { return { blobId: '0xb10b', endEpoch: 900n }; },
};

before(async () => {
  pool = await testPool();
  const users = new UserRepo(pool, DEFAULT_POLICY);
  const storeRepo = new PgStoreRepo(pool);
  service = new StoreService({
    repo: storeRepo,
    wallets: { forUser: async () => ({ address: '0x00000000000000000000000000000000000000aa', client: fakeClient }) },
    funder: { ensureFunds: async () => {} },
    limit: 10,
    maxBytes: 5 * 1024 * 1024,
    proofTimeoutMs: 1000,
    waitForSubmitMs: 2000,
  });
  const uploads = new Uploads(pool);
  // Listen first so the base URL (and OAuth issuer) has the real port.
  const express = (await import('express')).default;
  const shell = express();
  server = shell.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const oauth = new BosphorOAuthProvider({ pool, users, github: fakeGithub, clients: new PgClientsStore(pool), baseUrl: base });
  shell.use(
    createApp({
      baseUrl: base,
      oauth,
      uploads,
      metrics: createMetrics(),
      receipts: new ReceiptService({
        getByIntent: (i) => storeRepo.getByIntent(i),
        hops: async () => null,
        readBlob: async () => new TextEncoder().encode('hello walrus'),
        payment: async () => ({ status: 'success', from: '0x00000000000000000000000000000000000000aa', valueWei: 1000n, feeWei: 21n, blockNumber: 123, timestamp: 1_798_800_000 }),
        links: { evmTx: (h) => `tx:${h}`, receipt: (i) => `receipt:${i}`, walruscanBlob: (b) => `walruscan:${b}` },
      }),
      tools: {
        users,
        stores: service,
        storeRepo,
        wallets: { addressFor: async () => '0x00000000000000000000000000000000000000aa', balanceOf: async () => 10n ** 16n },
        uploads,
        quote: async () => ({ totalWei: 1000n, breakdownUsd: { walrus: 0.001 } }),
        fetchUrl: async () => { throw new Error('offline'); },
        readBlob: async () => new TextEncoder().encode('hello walrus'),
        intentHops: async () => null,
        baseUrl: base,
        links: { evmTx: (h) => `tx:${h}`, receipt: (i) => `receipt:${i}`, evmAddress: (a) => `addr:${a}`, walruscanBlob: (b) => `walruscan:${b}` },
      },
    }),
  );
});

after(async () => {
  await service.drain();
  server.close();
});

const REDIRECT = 'http://127.0.0.1:9/callback';

async function register(): Promise<string> {
  const res = await fetch(new URL('/register', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'none' }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Walk authorize -> GitHub -> consent, returning the client redirect. */
async function authorize(clientId: string, githubCode: string, verifier: string, decision = 'allow'): Promise<{ status: number; location: string | null; html: string }> {
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const auth = new URL('/authorize', base);
  auth.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'bosphor',
  }).toString();
  const r1 = await fetch(auth, { redirect: 'manual' });
  assert.equal(r1.status, 302);
  const gh = new URL(r1.headers.get('location')!);
  assert.equal(gh.host, 'github.test');
  const cb = new URL('/oauth/github/callback', base);
  cb.search = new URLSearchParams({ code: githubCode, state: gh.searchParams.get('state')! }).toString();
  const r2 = await fetch(cb);
  const html = await r2.text();
  if (r2.status !== 200) return { status: r2.status, location: null, html };
  const session = /name="session" value="([^"]+)"/.exec(html)![1]!;
  const r3 = await fetch(new URL('/oauth/consent', base), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ session, decision }).toString(),
  });
  return { status: r3.status, location: r3.headers.get('location'), html };
}

async function token(clientId: string, code: string, verifier: string) {
  return fetch(new URL('/token', base), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }).toString(),
  });
}

async function signIn(login: string, id: number): Promise<string> {
  profiles.set(`code-${login}`, { id, login, createdAt: '2019-01-01T00:00:00Z', publicRepos: 5 });
  const clientId = await register();
  const verifier = randomBytes(32).toString('base64url');
  const { location } = await authorize(clientId, `code-${login}`, verifier);
  const code = new URL(location!).searchParams.get('code')!;
  const res = await token(clientId, code, verifier);
  assert.equal(res.status, 200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function mcpClient(accessToken: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(base, { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  return client;
}

test('a browser gets the landing page on the connector URL', async () => {
  const res = await fetch(base, { headers: { accept: 'text/html' } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Copy link/);
  assert.match(html, /#f7f6f3/);
});

test('an MCP request without a token is told where the resource metadata is', async () => {
  const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  const meta = await (await fetch(new URL('/.well-known/oauth-authorization-server', base))).json() as Record<string, unknown>;
  assert.equal(meta.client_id_metadata_document_supported, true);
  assert.ok(meta.registration_endpoint);
});

test('sign-in, consent and PKCE token exchange', async () => {
  profiles.set('code-bob', { id: 7, login: 'bob', createdAt: '2019-01-01T00:00:00Z', publicRepos: 2 });
  const clientId = await register();
  const verifier = randomBytes(32).toString('base64url');
  const { status, location, html } = await authorize(clientId, 'code-bob', verifier);
  assert.match(html, /github\.com\/bob/);
  assert.match(html, /may use your GitHub username/);
  assert.equal(status, 302);
  const redirect = new URL(location!);
  assert.equal(redirect.searchParams.get('state'), 'xyz');
  const code = redirect.searchParams.get('code')!;
  assert.equal((await token(clientId, code, 'wrong-verifier-wrong-verifier-wrong-verifier')).status, 400);
  const ok = await token(clientId, code, verifier);
  assert.equal(ok.status, 200);
  assert.equal((await token(clientId, code, verifier)).status, 400, 'codes are single use');
  const consent = await pool.query("SELECT consented_at FROM users WHERE github_login = 'bob'");
  assert.ok(consent.rows[0].consented_at);
});

test('cancelling consent returns access_denied to the client', async () => {
  profiles.set('code-carol', { id: 8, login: 'carol', createdAt: '2019-01-01T00:00:00Z', publicRepos: 2 });
  const clientId = await register();
  const { location } = await authorize(clientId, 'code-carol', randomBytes(32).toString('base64url'), 'deny');
  assert.equal(new URL(location!).searchParams.get('error'), 'access_denied');
});

test('an ineligible GitHub account is stopped with a plain reason', async () => {
  profiles.set('code-newbie', { id: 9, login: 'newbie', createdAt: new Date().toISOString(), publicRepos: 0 });
  const clientId = await register();
  const r = await authorize(clientId, 'code-newbie', randomBytes(32).toString('base64url'));
  assert.equal(r.status, 403);
  assert.match(r.html, /at least 30 days old/);
});

test('tools: whoami, store_text, status, list and read back', async () => {
  const client = await mcpClient(await signIn('dave', 10));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const name of ['whoami', 'quote', 'store_text', 'store_url', 'open_uploader', 'store_uploaded_files', 'store_attachment', 'store_status', 'list_my_files', 'read_file']) {
    assert.ok(tools.includes(name), name);
  }
  const attachment = (await client.listTools()).tools.find((t) => t.name === 'store_attachment')!;
  assert.deepEqual(attachment._meta?.['openai/fileParams'], ['file']);

  const who = await client.callTool({ name: 'whoami', arguments: {} });
  assert.match((who.content as { text: string }[])[0]!.text, /github\.com\/dave/);
  assert.equal((who.structuredContent as { storesLeft: number }).storesLeft, 10);

  const stored = await client.callTool({ name: 'store_text', arguments: { text: 'a haiku about walrus', filename: 'haiku.txt' } });
  assert.notEqual(stored.isError, true);
  const id = String((stored.structuredContent as { id: number }).id);
  await service.drain();

  const status = await client.callTool({ name: 'store_status', arguments: { id } });
  assert.equal((status.structuredContent as { status: string }).status, 'proven');
  assert.match((status.content as { text: string }[])[0]!.text, /walruscan:0xb10b/);
  assert.doesNotMatch((status.content as { text: string }[])[0]!.text, /LayerZero|lz:/);

  const list = await client.callTool({ name: 'list_my_files', arguments: {} });
  assert.match((list.content as { text: string }[])[0]!.text, /haiku\.txt/);

  const read = await client.callTool({ name: 'read_file', arguments: { id } });
  assert.match((read.content as { text: string }[])[0]!.text, /hello walrus/);

  // No id needed: the latest store is used, so the assistant never has to ask.
  const latest = await client.callTool({ name: 'store_status', arguments: {} });
  assert.equal(String((latest.structuredContent as { id: number }).id), id);
  const latestRead = await client.callTool({ name: 'read_file', arguments: {} });
  assert.match((latestRead.content as { text: string }[])[0]!.text, /hello walrus/);
  const price = await client.callTool({ name: 'quote', arguments: {} });
  assert.equal((price.structuredContent as { sizeBytes: number }).sizeBytes, 1024 * 1024);
  await client.close();
});

test('users only see their own stores', async () => {
  const eve = await mcpClient(await signIn('eve', 11));
  const status = await eve.callTool({ name: 'store_status', arguments: { id: '1' } });
  assert.equal(status.isError, true);
  await eve.close();
});

test('the picker takes many files, any number of times, until the allowance runs out', async () => {
  const client = await mcpClient(await signIn('frank', 12));
  const tools = (await client.listTools()).tools;
  const uri = (tools.find((t) => t.name === 'open_uploader')!._meta as { ui: { resourceUri: string } }).ui.resourceUri;
  assert.match(uri, /^ui:\/\/bosphor\/upload-[0-9a-f]{12}\.html$/, 'versioned so hosts refetch after a deploy');
  const legacy = await client.readResource({ uri: 'ui://bosphor/upload.html' });
  assert.match((legacy.contents[0] as { text: string }).text, /multiple/, 'the old URI serves the current picker');
  const res = await client.readResource({ uri });
  const content = res.contents[0] as { mimeType: string; text: string; _meta?: { ui?: { csp?: { connectDomains?: string[] } } } };
  assert.equal(content.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(content._meta?.ui?.csp?.connectDomains, [base.origin]);
  assert.match(content.text, /globalThis\.McpApps/);
  assert.match(content.text, /multiple/);

  const opened = await client.callTool({ name: 'open_uploader', arguments: {} });
  const picker = opened.structuredContent as { uploadUrl: string; maxFiles: number; storesLeft: number };
  assert.equal(picker.maxFiles, 10);
  assert.equal(picker.storesLeft, 10);

  const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
  const put = async (name: string, n: number) => {
    const r = await fetch(`${picker.uploadUrl}?filename=${name}`, { method: 'PUT', body: png(n) });
    assert.equal(r.status, 200);
    return ((await r.json()) as { uploadId: string }).uploadId;
  };

  // First pick: three files in one go.
  const first = await Promise.all([put('a.png', 1), put('b.png', 2), put('c.png', 3)]);
  const r1 = await client.callTool({ name: 'store_uploaded_files', arguments: { uploadIds: first } });
  const s1 = r1.structuredContent as { stores: { status: string; filename: string; mimeType: string }[]; storesLeft: number };
  assert.equal(s1.stores.length, 3);
  assert.ok(s1.stores.every((s) => s.status !== 'failed' && s.mimeType === 'image/png'));
  assert.equal(s1.storesLeft, 7);

  // Same picker again: it still accepts files (no "expired or used" error).
  const second = await Promise.all(Array.from({ length: 8 }, (_, i) => put(`d${i}.png`, 10 + i)));
  const r2 = await client.callTool({ name: 'store_uploaded_files', arguments: { uploadIds: second } });
  const s2 = r2.structuredContent as { stores: { status: string; error?: string }[]; storesLeft: number };
  assert.equal(s2.stores.filter((s) => s.status !== 'failed').length, 7);
  assert.match(s2.stores.at(-1)!.error!, /used all 10 stores/);
  assert.equal(s2.storesLeft, 0);

  // Each uploaded file is single use.
  const again = await client.callTool({ name: 'store_uploaded_files', arguments: { uploadIds: [first[0]!] } });
  assert.equal((again.structuredContent as { stores: { status: string }[] }).stores[0]!.status, 'failed');
  await service.drain();
  await client.close();
});

test('a picker cached before multi-file support still stores its file', async () => {
  const client = await mcpClient(await signIn('grace', 13));
  const opened = await client.callTool({ name: 'open_uploader', arguments: {} });
  // The old picker PUTs one file to uploadUrl, then sends the result's uploadId.
  const slot = opened.structuredContent as { uploadUrl: string; uploadId: string };
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
  assert.equal((await fetch(`${slot.uploadUrl}?filename=old.png`, { method: 'PUT', body: png })).status, 200);
  const stored = await client.callTool({ name: 'store_uploaded_file', arguments: { uploadId: slot.uploadId } });
  assert.notEqual(stored.isError, true);
  assert.equal((stored.structuredContent as { filename: string }).filename, 'old.png');
  await service.drain();
  await client.close();
});

test('a store has a public receipt with the payment, the hops and the file', async () => {
  const client = await mcpClient(await signIn('heidi', 14));
  const stored = await client.callTool({ name: 'store_text', arguments: { text: 'receipt me', filename: 'note.txt' } });
  const { intentId } = stored.structuredContent as { intentId: string };
  await service.drain();
  const status = await client.callTool({ name: 'store_status', arguments: {} });
  assert.match((status.content as { text: string }[])[0]!.text, new RegExp(`Receipt: receipt:${intentId}`));
  assert.doesNotMatch((status.content as { text: string }[])[0]!.text, /Etherscan/);

  const page = await fetch(new URL(`/r/${intentId}`, base));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /note\.txt/);
  assert.match(html, /Stored on Walrus/);
  assert.match(html, /Payment on Sepolia/);
  assert.match(html, /Proof returned to origin/);
  assert.doesNotMatch(html, /heidi/, 'no GitHub identity on a public page');

  const file = await fetch(new URL(`/r/${intentId}/file`, base));
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await file.text(), 'hello walrus');

  assert.equal((await fetch(new URL(`/r/0x${'0'.repeat(64)}`, base))).status, 404);
  assert.equal((await fetch(new URL('/r/not-an-intent', base))).status, 404);
  await client.close();
});
