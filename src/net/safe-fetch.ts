import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { USER_AGENT } from '../version.js';
import { MIN_TLS_VERSION } from './tls.js';

/** The URL is malformed, unreachable, too large, or points somewhere it may not. */
export class FetchError extends Error {
  override readonly name = 'FetchError';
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

function ipv6Hextets(address: string): number[] | undefined {
  // WHATWG URL parsing canonicalizes IPv6, including dotted IPv4 suffixes.
  const host = URL.parse(`http://[${address.split('%')[0]}]`)?.hostname.slice(1, -1);
  if (host === undefined) return undefined;
  const [head = '', tail] = host.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array<string>(zeros).fill('0'), ...tailParts];
  return parts.length === 8 ? parts.map((part) => Number.parseInt(part, 16)) : undefined;
}

/** IPv4 address tunnelled inside an IPv6 one (mapped, compatible, NAT64 or 6to4). */
function embeddedIPv4(address: string): string | undefined {
  const h = ipv6Hextets(address);
  if (!h) return undefined;
  const toIPv4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const zeroPrefix = h.slice(0, 5).every((x) => x === 0);
  if (zeroPrefix && (h[5] === 0xffff || h[5] === 0)) return toIPv4(h[6]!, h[7]!);
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return toIPv4(h[6]!, h[7]!);
  if (h[0] === 0x2002) return toIPv4(h[1]!, h[2]!);
  return undefined;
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

/**
 * The network an address counts as when limiting what one visitor may do: an IPv4 address itself, also when it is written
 * as an IPv6 one, but for IPv6 the /64 around it, as every connection gets at least that many addresses to pick from.
 */
export function networkOf(address: string): string {
  if (isIP(address.split('%')[0]!) !== 6) return address;
  const network = ipv6Hextets(address)!.slice(0, 4).map((part) => part.toString(16)).join(':');
  return embeddedIPv4(address) ?? `${network}::/64`;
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
}

export interface SafeFetchResult {
  data: Buffer;
  contentType: string | undefined;
  /** The Content-Disposition header, which can name the file a download link serves. */
  contentDisposition: string | undefined;
  /** Final URL after redirects. */
  url: string;
}

function parseHttpUrl(input: string): URL {
  const url = URL.parse(input);
  if (!url) throw new FetchError(`"${input}" is not a valid URL.`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError(`Only http(s) URLs can be fetched, got "${url.protocol}".`);
  }
  if (url.username || url.password) throw new FetchError('URLs with embedded credentials are not allowed.');
  return url;
}

/** GETs a public http(s) URL with size, time, redirect and network-range limits. */
export async function safeFetch(input: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let url = parseHttpUrl(input);
  for (let redirects = 0; ; redirects++) {
    const result = await requestOnce(url, options, deadline);
    if (result.redirect === undefined) {
      return { data: result.data, contentType: result.contentType, contentDisposition: result.contentDisposition, url: url.toString() };
    }
    if (redirects >= (options.maxRedirects ?? 5)) throw new FetchError(`Too many redirects fetching ${input}.`);
    const next = URL.parse(result.redirect, url.href);
    if (!next) throw new FetchError(`Fetching ${url.toString()} failed: it redirected to an invalid URL.`);
    url = parseHttpUrl(next.toString());
  }
}

/** Node reads header bytes as Latin-1, but servers send names beyond ASCII as UTF-8: decodes those, keeping real Latin-1. */
function headerText(value: string): string {
  const decoded = Buffer.from(value, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? value : decoded;
}

interface SingleResponse {
  redirect?: string;
  data: Buffer;
  contentType?: string;
  contentDisposition?: string;
}

/**
 * Why a request failed, in words. OpenSSL reports a site that only offers TLS versions older than the connector's
 * minimum as a line of error codes ("…:tlsv1 alert protocol version:…" or "…:unsupported protocol:…").
 */
function reason(error: Error): string {
  if (/alert protocol version|unsupported protocol/i.test(error.message)) {
    return `the site doesn't support ${MIN_TLS_VERSION.replace('v', ' ')}, which the connector requires.`;
  }
  return error.message;
}

async function readResponse(response: http.IncomingMessage, url: URL, { maxBytes, truncate }: SafeFetchOptions): Promise<SingleResponse> {
  const { statusCode: status = 0, headers } = response;
  if (status >= 300 && status < 400 && headers.location) {
    response.resume();
    return { redirect: headerText(headers.location), data: Buffer.alloc(0) };
  }
  if (status < 200 || status >= 300) {
    response.resume();
    throw new FetchError(`Fetching ${url.toString()} failed with HTTP ${status}.`);
  }
  const tooLarge = () => new FetchError(`${url.toString()} is larger than the ${maxBytes} byte limit.`);
  if (!truncate && Number(headers['content-length']) > maxBytes) {
    response.destroy();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early closes the connection.
  for await (const chunk of response as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size <= maxBytes) continue;
    if (!truncate) throw tooLarge();
    break;
  }
  const disposition = headers['content-disposition'];
  return {
    data: Buffer.concat(chunks).subarray(0, maxBytes),
    contentType: headers['content-type'],
    contentDisposition: disposition && headerText(disposition),
  };
}

function requestOnce(url: URL, options: SafeFetchOptions, deadline: number): Promise<SingleResponse> {
  const allowPrivate = options.allowPrivateNetwork ?? false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && isIP(hostname) && isBlockedAddress(hostname)) {
    return Promise.reject(new FetchError(`Refusing to fetch from ${url.host}: it is a private or reserved address.`));
  }
  const timedOut = () => new FetchError(`Timed out fetching ${url.toString()}.`);
  const asFetchError = (error: Error) =>
    error instanceof FetchError ? error : new FetchError(`Fetching ${url.toString()} failed: ${reason(error)}`);
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(timedOut());

  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, Accept: options.accept ?? '*/*', 'Accept-Encoding': 'identity' },
        agent: false,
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
    request.on('close', () => clearTimeout(timer));
    request.on('timeout', () => request.destroy(timedOut()));
    request.on('error', (error) => reject(asFetchError(error)));
    request.end();
  });
}
