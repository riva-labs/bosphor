import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Fetch a user-supplied URL without letting it reach anything but the public
 * internet. The address check runs inside the connection's own DNS lookup, so
 * the IP that is checked is the IP that is dialed (no DNS-rebinding window).
 * Redirects are followed by hand so each hop is checked again.
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True when the address is not a routable public unicast address. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // An IPv4-mapped IPv6 address is judged by its IPv4 part.
    const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1]!, 'ipv4');
    if (/^::ffff:/i.test(address) || /^64:ff9b::/i.test(address)) return true;
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

export class UnsafeUrlError extends Error {}

type LookupFn = typeof dnsLookup;

/** A DNS lookup that refuses to return a blocked address. */
export function guardedLookup(base: LookupFn = dnsLookup, isBlocked = isBlockedAddress): LookupFn {
  return ((hostname: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | { address: string; family: number }[],
      family?: number,
    ) => void;
    const opts = typeof options === 'function' ? {} : (options as object);
    base(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return cb(err, '', 0);
      const list = addresses as unknown as { address: string; family: number }[];
      const bad = list.find((a) => isBlocked(a.address));
      if (list.length === 0 || bad) {
        return cb(new UnsafeUrlError(`${hostname} resolves to a non-public address`), '', 0);
      }
      if ((opts as { all?: boolean }).all) return cb(null, list);
      cb(null, list[0]!.address, list[0]!.family);
    });
  }) as LookupFn;
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Injected for tests. */
  lookup?: LookupFn;
  /** Injected for tests: allows http:// (production is https only). */
  allowHttp?: boolean;
  /** Injected for tests: the address policy (defaults to isBlockedAddress). */
  isBlocked?: (address: string) => boolean;
}

export interface FetchedFile {
  bytes: Uint8Array;
  finalUrl: string;
}

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<FetchedFile> {
  const maxRedirects = opts.maxRedirects ?? 3;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const dispatcher = new Agent({ connect: { lookup: guardedLookup(opts.lookup, opts.isBlocked) } });
  try {
    const isBlocked = opts.isBlocked ?? isBlockedAddress;
    let url = checkUrl(rawUrl, opts.allowHttp ?? false, isBlocked);
    for (let hop = 0; ; hop++) {
      const res = (await undiciFetch(url, { redirect: 'manual', signal, dispatcher })) as unknown as Response;
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location) throw new UnsafeUrlError(`redirect without a location from ${url.host}`);
        if (hop >= maxRedirects) throw new UnsafeUrlError('too many redirects');
        url = checkUrl(new URL(location, url).toString(), opts.allowHttp ?? false, isBlocked);
        continue;
      }
      if (!res.ok) throw new Error(`the server answered HTTP ${res.status}`);
      const declared = Number(res.headers.get('content-length') ?? 'NaN');
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        await res.body?.cancel();
        throw new UnsafeUrlError(`the file is larger than ${opts.maxBytes} bytes`);
      }
      return { bytes: await readCapped(res, opts.maxBytes), finalUrl: url.toString() };
    }
  } catch (err) {
    throw unwrap(err);
  } finally {
    await dispatcher.close();
  }
}

function checkUrl(raw: string, allowHttp: boolean, isBlocked: (a: string) => boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('not a valid URL');
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new UnsafeUrlError('only https:// links are supported');
  }
  if (url.username || url.password) throw new UnsafeUrlError('links with credentials are not supported');
  // A literal IP host skips DNS, so check it here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isBlocked(host)) throw new UnsafeUrlError('link points to a non-public address');
  return url;
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new UnsafeUrlError(`the file is larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** fetch wraps connection errors in a TypeError; surface our own reason. */
function unwrap(err: unknown): unknown {
  let e: unknown = err;
  for (let i = 0; i < 4 && e instanceof Error; i++) {
    if (e instanceof UnsafeUrlError) return e;
    e = (e as Error & { cause?: unknown }).cause;
  }
  return err;
}
