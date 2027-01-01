import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isBlockedAddress, safeFetch, UnsafeUrlError } from './safe-fetch.ts';

test('blocks private, loopback, link-local and mapped addresses', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
    assert.equal(isBlockedAddress(a), true, a);
  }
});

test('allows public addresses', () => {
  for (const a of ['1.1.1.1', '140.82.112.3', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

test('rejects non-https, credentials and literal private IPs before any request', async () => {
  await assert.rejects(safeFetch('http://example.com/a.png', { maxBytes: 10 }), /only https/);
  await assert.rejects(safeFetch('https://u:p@example.com/', { maxBytes: 10 }), /credentials/);
  await assert.rejects(safeFetch('https://127.0.0.1/', { maxBytes: 10 }), /non-public/);
  await assert.rejects(safeFetch('https://[::1]/', { maxBytes: 10 }), /non-public/);
});

// A local server stands in for "the internet". The injected lookup maps the
// test hostnames: public.test resolves to a "public" address that the guard
// allows but the OS routes to loopback via the real lookup below.
let server: Server;
let port = 0;
before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/ok') return res.end('hello');
    if (req.url === '/big') return res.end('x'.repeat(100));
    if (req.url === '/to-private') {
      res.writeHead(302, { location: `http://private.test:${port}/ok` });
      return res.end();
    }
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' });
      return res.end();
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

// In tests "public" means loopback and "private" means 10/8, so the real local
// server stands in for a public host and 10.x for an internal one.
const testPolicy = (a: string) => a.startsWith('10.');
const fakeLookup = ((hostname: string, _opts: unknown, cb: (e: Error | null, a: unknown) => void) => {
  if (hostname === 'public.test') return cb(null, [{ address: '127.0.0.1', family: 4 }]);
  if (hostname === 'private.test') return cb(null, [{ address: '10.0.0.7', family: 4 }]);
  cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
}) as never;
const opts = (maxBytes = 100) => ({ maxBytes, allowHttp: true, lookup: fakeLookup, isBlocked: testPolicy });

test('fetches a public file', async () => {
  const r = await safeFetch(`http://public.test:${port}/ok`, opts());
  assert.equal(new TextDecoder().decode(r.bytes), 'hello');
});

test('a host resolving to a private address is refused at connect time', async () => {
  await assert.rejects(safeFetch(`http://private.test:${port}/ok`, opts()), (e: unknown) => e instanceof UnsafeUrlError);
});

test('a redirect to a private host is re-checked and refused', async () => {
  await assert.rejects(safeFetch(`http://public.test:${port}/to-private`, opts()), (e: unknown) => e instanceof UnsafeUrlError);
});

test('redirect loops are capped', async () => {
  await assert.rejects(safeFetch(`http://public.test:${port}/loop`, opts()), /too many redirects/);
});

test('files over the cap are refused while streaming', async () => {
  await assert.rejects(safeFetch(`http://public.test:${port}/big`, opts(10)), /larger than 10 bytes/);
});
