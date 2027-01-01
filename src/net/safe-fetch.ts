import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { pipeline, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib';
import { USER_AGENT } from '../version.js';
import { embeddedIPv4 } from './address.js';
import { isLoopbackUrl } from './loopback.js';
import { nodeHttp, nodeHttps } from './node-http.js';
import { isTlsVersionRefused, MIN_TLS_VERSION } from './tls.js';

/** The URL is malformed, unreachable, too large, or points somewhere it may not. */
export class FetchError extends Error {
  override readonly name = 'FetchError';

  /** `code` tells the log why, as the message quotes the URL: "HTTP 403", or a network error's code such as "ENOTFOUND". */
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * IPv6 addresses that tunnel an IPv4 one are checked as that address first (see `embeddedIPv4`); `::/8` then takes the
 * rest of the IETF's reserved block: the unspecified and loopback addresses, IPv4-translated ones (`::ffff:0:a.b.c.d`)
 * and local-use NAT64.
 */
const BLOCKED_RANGES = {
  ipv4: '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4',
  ipv6: '::/8 100::/64 2001::/32 2001:db8::/32 fc00::/7 fe80::/10 fec0::/10 ff00::/8',
} as const;

// One list per family: a BlockList also checks IPv4 addresses against its IPv6 rules, as IPv4-mapped ones
// (::ffff:a.b.c.d), which `::/8` holds, so a shared list would block every IPv4 address.
const BLOCKED = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const [family, ranges] of Object.entries(BLOCKED_RANGES) as Array<['ipv4' | 'ipv6', string]>) {
  for (const range of ranges.split(' ')) {
    const [network, prefix] = range.split('/');
    BLOCKED[family].addSubnet(network!, Number(prefix), family);
  }
}

/** True for loopback, private, link-local, multicast and other non-public addresses. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare.split('%')[0]!);
  if (family === 4) return BLOCKED.ipv4.check(bare, 'ipv4');
  if (family === 6) {
    const ipv4 = embeddedIPv4(bare);
    if (ipv4 !== undefined) return BLOCKED.ipv4.check(ipv4, 'ipv4');
    return BLOCKED.ipv6.check(bare.split('%')[0]!, 'ipv6');
  }
  return true;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** DNS lookup that refuses hostnames resolving to non-public addresses (checked at connect time, so DNS rebinding can't bypass it). */
function guardedLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '');
    const list = addresses as LookupAddress[];
    const blocked = list.find((entry) => isBlockedAddress(entry.address));
    if (blocked || list.length === 0) {
      return callback(new FetchError(`Refusing to fetch from ${hostname}: it resolves to a private or reserved address.`), '');
    }
    if (options.all) callback(null, list);
    else callback(null, list[0]!.address, list[0]!.family);
  });
}

export interface SafeFetchOptions {
  maxBytes: number;
  /** Return the first `maxBytes` instead of failing when the body is larger. */
  truncate?: boolean;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Permit loopback/private targets. Only for tests and trusted local setups. */
  allowPrivateNetwork?: boolean;
  accept?: string;
  /** Stops the fetch when aborted, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface SafeFetchResult {
  data: Buffer;
  contentType: string | undefined;
  /** The Content-Disposition header, which can name the file a download link serves. */
  contentDisposition: string | undefined;
  /** Final URL after redirects. */
  url: string;
}

interface Target {
  url: URL;
  /** Whether it was an http link, so that the site may have no https at all. */
  upgraded: boolean;
}

/**
 * What to ask for `input`. Nothing is fetched over plain http, where anyone on the way could swap it: such a link is tried over
 * https instead, as browsers do. Addresses of this machine stay as they are, as nothing sent to them leaves it.
 */
function parseTarget(input: string): Target {
  const url = URL.parse(input);
  if (!url) throw new FetchError(`"${input}" is not a valid URL.`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError(`Only http(s) URLs can be fetched, got "${url.protocol}".`);
  }
  if (url.username || url.password) throw new FetchError('URLs with embedded credentials are not allowed.');
  const upgraded = url.protocol === 'http:' && !isLoopbackUrl(url);
  if (upgraded) url.protocol = 'https:';
  return { url, upgraded };
}

/** GETs a public URL, always over https, with size, time, redirect and network-range limits. */
export async function safeFetch(input: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let target = parseTarget(input);
  for (let redirects = 0; ; redirects++) {
    const { url } = target;
    const result = await requestOnce(target, options, deadline);
    if (!('redirect' in result)) return { ...result, url: url.toString() };
    if (redirects >= (options.maxRedirects ?? 5)) throw new FetchError(`Too many redirects fetching ${input}.`);
    const next = URL.parse(result.redirect, url.href);
    if (!next) throw new FetchError(`Fetching ${url.toString()} failed: it redirected to an invalid URL.`);
    target = parseTarget(next.toString());
    // It would go on like this until there are too many.
    if (target.upgraded && target.url.href === url.href) {
      throw new FetchError(`Fetching ${url.toString()} failed: the site offers it only over http, which isn't encrypted, so the connector doesn't use it.`);
    }
  }
}

/** Node reads header bytes as Latin-1, but servers send names beyond ASCII as UTF-8: decodes those, keeping real Latin-1. */
function headerText(value: string): string {
  const decoded = Buffer.from(value, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? value : decoded;
}

type SingleResponse = { redirect: string } | Omit<SafeFetchResult, 'url'>;

/**
 * How to unpack what a site compressed. It is asked not to (see `requestOnce`), but some do all the same. A name that
 * isn't here is ignored, since sites also send ones that say nothing about compression, such as "UTF-8" or "none".
 */
const DECODERS = new Map<string, () => Transform>([
  ['gzip', createGunzip],
  ['x-gzip', createGunzip],
  ['deflate', createInflate],
  ['br', createBrotliDecompress],
  ['zstd', createZstdDecompress],
]);

/** The codes of the errors those decoders give (gzip and deflate, Brotli, Zstandard). */
const UNPACKING_FAILED = /^(Z_|ERR__|ZSTD_)/;

/** What may be the matter with a link that was tried over https although it is an http one. */
const UPGRADED = 'The link starts with http://, but the connector only fetches over https, which the site may not offer.';

/** Why a request failed, in words. */
function reason(error: Error, { url: { hostname }, upgraded }: Target): string {
  const { code, hostname: missing = hostname, statusCode } = error as NodeJS.ErrnoException & { hostname?: string; statusCode?: number };
  if (code !== undefined && UNPACKING_FAILED.test(code)) return 'the site sent it compressed, and it could not be unpacked. Save the file and use that instead.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    // The site's own name was looked up before, so another one is the proxy's.
    if (missing !== hostname) return `the proxy ${missing} can't be found. Check HTTPS_PROXY and HTTP_PROXY.`;
    const lookedUp = proxySettings() ? "this computer can't look it up, which the connector needs even with a proxy" : "it can't be looked up now";
    return `there is no site at ${hostname}, or ${lookedUp}. Check the link for typos.`;
  }
  // Node's message has the proxy's address, which is nothing to tell the users of a remote server.
  if (code === 'ERR_PROXY_TUNNEL') return `the proxy didn't let the connector through${statusCode ? ` (HTTP ${statusCode})` : ''}.`;
  if (isTlsVersionRefused(error)) return `the site doesn't support ${MIN_TLS_VERSION.replace('v', ' ')}, which the connector requires.`;
  // What OpenSSL makes of an answer in plain http.
  const message = /wrong version number/i.test(error.message) ? "the site doesn't use https there" : error.message;
  return upgraded ? `${message}. ${UPGRADED}` : message;
}

/** What an HTTP status other than success means for whoever gave the link, where that isn't plain from "failed". */
function statusMeaning(status: number): string {
  if (status === 404 || status === 410) return ': there is nothing at that address. Check the link.';
  if (status === 401 || status === 403) return ": the site doesn't let the connector read it, perhaps because it needs a sign-in.";
  return status >= 500 ? ': the site has a problem. Try again later.' : '.';
}

async function readResponse(response: IncomingMessage, url: URL, { maxBytes, truncate }: SafeFetchOptions): Promise<SingleResponse> {
  const { statusCode: status = 0, headers } = response;
  // An answer whose body isn't needed is hung up on: reading it to its end would download any amount, past `maxBytes`.
  if (status >= 300 && status < 400 && headers.location) {
    response.destroy();
    return { redirect: headerText(headers.location) };
  }
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new FetchError(`Fetching ${url.toString()} failed with HTTP ${status}${statusMeaning(status)}`, `HTTP ${status}`);
  }
  const tooLarge = () => new FetchError(`${url.toString()} is larger than ${maxBytes / 1024 / 1024} MB.`);
  if (!truncate && Number(headers['content-length']) > maxBytes) {
    response.destroy();
    throw tooLarge();
  }
  const decoder = DECODERS.get(headers['content-encoding']?.trim().toLowerCase() ?? '')?.();
  // Failures of either reach whoever reads the decoder, and leaving it early closes the connection too.
  const body = decoder ? pipeline(response, decoder, () => {}) : response;
  // A body whose length is known is put together as it comes: joining the chunks of a 100 MB video at the end would take
  // 200 MB. Node's parser never hands on more than the length says. For a compressed one, it is the length before unpacking.
  const length = decoder ? NaN : Number(headers['content-length']);
  const whole = length > 0 && length <= maxBytes ? Buffer.allocUnsafe(length) : undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early closes the connection. Counted once unpacked, so a small body can't unpack to one of any size.
  for await (const chunk of body as AsyncIterable<Buffer>) {
    if (whole) chunk.copy(whole, size);
    else chunks.push(chunk);
    size += chunk.length;
    if (size <= maxBytes) continue;
    if (!truncate) throw tooLarge();
    break;
  }
  const disposition = headers['content-disposition'];
  return {
    data: whole ? whole.subarray(0, size) : Buffer.concat(chunks).subarray(0, maxBytes),
    contentType: headers['content-type'],
    contentDisposition: disposition && headerText(disposition),
  };
}

/**
 * The proxy settings Node uses for requests to LinkedIn as well: HTTP_PROXY, HTTPS_PROXY and NO_PROXY when started with
 * NODE_USE_ENV_PROXY=1 (or --use-env-proxy), undefined otherwise.
 */
const proxySettings = () => nodeHttps().globalAgent.options.proxyEnv;

async function requestOnce(target: Target, options: SafeFetchOptions, deadline: number): Promise<SingleResponse> {
  const { url, upgraded } = target;
  const allowPrivate = options.allowPrivateNetwork ?? false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && isIP(hostname) && isBlockedAddress(hostname)) {
    throw new FetchError(`Refusing to fetch from ${url.host}: it is a private or reserved address.`);
  }
  const timedOut = () => new FetchError(`Timed out fetching ${url.toString()}.${upgraded ? ` ${UPGRADED}` : ''}`, 'ETIMEDOUT');
  const asFetchError = (error: Error) =>
    error instanceof FetchError ? error : new FetchError(`Fetching ${url.toString()} failed: ${reason(error, target)}`, (error as NodeJS.ErrnoException).code);
  const { signal } = options;
  signal?.throwIfAborted();
  const proxyEnv = proxySettings();
  if (proxyEnv && !allowPrivate) {
    // A proxy looks the name up itself, and may reach private addresses this computer can't, so the name is checked here first.
    await new Promise<void>((resolve, reject) => {
      guardedLookup(hostname, {}, (error) => (error ? reject(asFetchError(error)) : resolve()));
    });
    signal?.throwIfAborted();
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timedOut();

  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? nodeHttps() : nodeHttp();
    const request = transport.request(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, Accept: options.accept ?? '*/*', 'Accept-Encoding': 'identity' },
        // A connection of its own either way, which ends with the request. With a proxy, Node looks up the proxy's name by
        // itself, and calls `lookup` for sites it connects to directly, as NO_PROXY can have it do.
        agent: proxyEnv ? new transport.Agent({ proxyEnv }) : false,
        minVersion: MIN_TLS_VERSION,
        timeout: remaining,
        ...(allowPrivate ? {} : { lookup: guardedLookup }),
      },
      (response) => {
        // A failed or destroyed request settles this first, with the more telling error.
        readResponse(response, url, options).then(resolve, (error: Error) => reject(asFetchError(error)));
      },
    );
    const timer = setTimeout(() => request.destroy(timedOut()), remaining);
    const abort = () => {
      reject(signal!.reason as Error);
      request.destroy();
    };
    signal?.addEventListener('abort', abort, { once: true });
    request.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    });
    request.on('timeout', () => request.destroy(timedOut()));
    request.on('error', (error) => reject(asFetchError(error)));
    request.end();
  });
}
