import type { LookupAddress } from 'node:dns';
import { EventEmitter } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FetchError, isBlockedAddress, safeFetch } from '../src/net/safe-fetch.js';
import { USER_AGENT } from '../src/version.js';
import { fakeTransport } from './helpers/fake-transport.js';
import { serve, startServer, type TestServer } from './helpers/http.js';

/** What DNS answers for these names; any other name is looked up for real. */
const dnsAnswers = vi.hoisted(() => new Map<string, LookupAddress[] | NodeJS.ErrnoException>());
vi.mock('node:dns', async (importOriginal) => {
  const dns = await importOriginal<typeof import('node:dns')>();
  const lookup = (hostname: string, options: object, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => {
    const answer = dnsAnswers.get(hostname);
    if (answer === undefined) return dns.lookup(hostname, { ...options, all: true }, callback);
    queueMicrotask(() => (answer instanceof Error ? callback(answer, []) : callback(null, answer)));
  };
  return { ...dns, lookup };
});

/** The first address of the 6to4 network of an IPv4 address: 2002:<its 32 bits>::. */
function sixToFour(ipv4: string): string {
  const [a = 0, b = 0, c = 0, d = 0] = ipv4.split('.').map(Number);
  return `2002:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}::`;
}

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::a00:1',
    '2002:c0a8:0101::1',
    '[::1]',
    // IPv4-translated (SIIT): a translator in front would reach 127.0.0.1, then 8.8.8.8, both through the reserved block.
    '::ffff:0:7f00:1',
    '::ffff:0:8.8.8.8',
    '0:0:0:1::1',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '13.107.42.14', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '0100:0:0:1::1'])('allows %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  // Every range by its edges: the first and last address in it, and the ones just outside, where those are public.
  it.each<[range: string, first: string, last: string, before: string | undefined, after: string | undefined]>([
    ['0.0.0.0/8', '0.0.0.0', '0.255.255.255', undefined, '1.0.0.0'],
    ['10.0.0.0/8', '10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
    ['100.64.0.0/10', '100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
    ['127.0.0.0/8', '127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
    ['169.254.0.0/16', '169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
    ['172.16.0.0/12', '172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
    ['192.0.0.0/24', '192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
    ['192.0.2.0/24', '192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
    ['192.88.99.0/24', '192.88.99.0', '192.88.99.255', '192.88.98.255', '192.88.100.0'],
    ['192.168.0.0/16', '192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
    ['198.18.0.0/15', '198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
    ['198.51.100.0/24', '198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
    ['203.0.113.0/24', '203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
    ['224.0.0.0/4', '224.0.0.0', '239.255.255.255', '223.255.255.255', undefined],
    ['240.0.0.0/4', '240.0.0.0', '255.255.255.255', undefined, undefined],
    ['::/8', '::', 'ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined, undefined],
    ['100::/64', '100::', '100::ffff:ffff:ffff:ffff', undefined, '100:0:0:1::'],
    ['2001::/32', '2001::', '2001:0:ffff:ffff:ffff:ffff:ffff:ffff', '2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '2001:1::'],
    ['2001:db8::/32', '2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db9::'],
    ['fc00::/7', 'fc00::', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe00::'],
    ['fe80::/10', 'fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined],
    ['fec0::/10', 'fec0::', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined, undefined],
    ['ff00::/8', 'ff00::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', undefined, undefined],
  ])('blocks all of %s and nothing next to it', (_range, first, last, before, after) => {
    const inside = [first, last];
    const outside = [before, after].filter((address) => address !== undefined);
    // Nor by writing an IPv4 address as an IPv6 one that leads to it: mapped, compatible, NAT64 or 6to4.
    const spellings = (address: string) => (address.includes(':') ? [address] : [address, `::ffff:${address}`, `::${address}`, `64:ff9b::${address}`, sixToFour(address)]);
    expect(inside.flatMap(spellings).filter((address) => !isBlockedAddress(address))).toEqual([]);
    expect(outside.flatMap(spellings).filter((address) => isBlockedAddress(address))).toEqual([]);
  });

  it('reads IPv6 addresses written out in full, without "::"', () => {
    expect(isBlockedAddress('2606:4700:4700:1:2:3:4:5')).toBe(false);
    expect(isBlockedAddress('fd00:1:2:3:4:5:6:7')).toBe(true);
    // 6to4 for 192.168.1.1, then for 8.8.8.8.
    expect(isBlockedAddress('2002:c0a8:101:1:2:3:4:5')).toBe(true);
    expect(isBlockedAddress('2002:808:808:1:2:3:4:5')).toBe(false);
  });

  it('ignores an IPv6 zone, which names a network interface rather than an address', () => {
    expect(isBlockedAddress('fe80::1%eth0')).toBe(true);
    expect(isBlockedAddress('2606:4700:4700::1111%eth0')).toBe(false);
  });

  it.each(['example.com', '', '1.2.3', '::ffff:1.2.3'])('blocks %j, which is not an IP address', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });
});

describe('safeFetch', () => {
  let server: TestServer;
  /** The answers to /announced, which only the client can end. */
  const announced: ServerResponse[] = [];

  it('follows a redirect whose address is sent as raw UTF-8', async () => {
    const site = await serve((req, res) => {
      if (req.url === '/start') res.writeHead(302, { Location: Buffer.from('/łódź').toString('latin1') }).end();
      else res.end(req.url);
    });
    const result = await safeFetch(`${site.url}/start`, { maxBytes: 100, allowPrivateNetwork: true });
    expect(result.data.toString()).toBe('/%C5%82%C3%B3d%C5%BA');
  });

  beforeAll(async () => {
    server = await startServer((req, res) => {
      if (req.url === '/hello') res.end('hello world');
      else if (req.url === '/big') res.end(Buffer.alloc(10_000, 'a'));
      else if (req.url === '/chunked') {
        // No Content-Length, so the limit can only be enforced while reading.
        res.write(Buffer.alloc(800, 'a'));
        setTimeout(() => res.end(Buffer.alloc(800, 'b')), 10);
      } else if (req.url === '/drip') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        const timer = setInterval(() => res.write('x'), 50);
        res.on('close', () => clearInterval(timer));
      } else if (req.url === '/announced') {
        // Says how much is coming, but sends none of it.
        res.writeHead(200, { 'Content-Length': 1_001 }).flushHeaders();
        announced.push(res);
      } else if (req.url === '/exact') res.end(Buffer.alloc(1_000, 'a'));
      else if (req.url === '/headers') res.end(JSON.stringify(req.headers));
      else if (req.url?.startsWith('/located/')) res.writeHead(Number(req.url.split('/')[2]), { Location: '/hello' }).end('here');
      else if (req.url === '/to-file') res.writeHead(302, { Location: 'file:///etc/passwd' }).end();
      else if (req.url === '/to-nowhere') res.writeHead(302, { Location: 'http://[' }).end();
      else if (req.url?.startsWith('/redirect/')) {
        const remaining = Number(req.url.split('/')[2]);
        res.writeHead(302, { Location: remaining > 0 ? `/redirect/${remaining - 1}` : '/hello' }).end();
      } else res.writeHead(Number(req.url?.split('/')[2])).end();
    });
  });
  afterAll(() => server.close());

  const open = { maxBytes: 1_000, allowPrivateNetwork: true };

  it('fetches a body and follows redirects', async () => {
    const result = await safeFetch(`${server.url}/redirect/2`, open);
    expect(result.data.toString()).toBe('hello world');
    expect(result.url).toBe(`${server.url}/hello`);
  });

  it('limits redirects', async () => {
    await expect(safeFetch(`${server.url}/redirect/9`, { ...open, maxRedirects: 3 })).rejects.toThrow(/Too many redirects/);
    // Five, unless told otherwise: /redirect/4 takes as many.
    expect((await safeFetch(`${server.url}/redirect/4`, open)).data.toString()).toBe('hello world');
    await expect(safeFetch(`${server.url}/redirect/5`, open)).rejects.toThrow(new FetchError(`Too many redirects fetching ${server.url}/redirect/5.`));
  });

  it('takes only a 3xx answer for a redirect, whatever address another one names', async () => {
    expect(await safeFetch(`${server.url}/located/200`, open)).toMatchObject({ url: `${server.url}/located/200`, data: Buffer.from('here') });
    await expect(safeFetch(`${server.url}/located/400`, open)).rejects.toThrow(`Fetching ${server.url}/located/400 failed with HTTP 400.`);
    expect((await safeFetch(`${server.url}/located/300`, open)).url).toBe(`${server.url}/hello`);
    await expect(safeFetch(`${server.url}/status/300`, open)).rejects.toThrow(`Fetching ${server.url}/status/300 failed with HTTP 300.`);
  });

  it('says who is asking, for anything, uncompressed: a small compressed body could unpack to one of any size', async () => {
    const { data } = await safeFetch(`${server.url}/headers`, open);
    expect(JSON.parse(data.toString())).toMatchObject({ 'user-agent': USER_AGENT, accept: '*/*', 'accept-encoding': 'identity' });
  });

  it("stops when its signal is aborted, with the signal's reason", async () => {
    let requests = 0;
    let closed = false;
    const slow = await serve((_req, res) => {
      requests += 1;
      res.on('close', () => (closed = true));
      res.write('some');
      setTimeout(() => controller.abort(reason), 20);
    });
    const controller = new AbortController();
    const reason = new Error('No longer needed');
    const options = { maxBytes: 100, allowPrivateNetwork: true, signal: controller.signal };
    await expect(safeFetch(slow.url, options)).rejects.toBe(reason);
    await vi.waitFor(() => expect(closed).toBe(true));
    await expect(safeFetch(slow.url, options)).rejects.toBe(reason);
    expect(requests).toBe(1);
  });

  it('enforces the size limit, or truncates when asked', async () => {
    await expect(safeFetch(`${server.url}/big`, open)).rejects.toThrow(/larger than/);
    await expect(safeFetch(`${server.url}/big`, { ...open, maxBytes: 8 * 1024 })).rejects.toThrow(
      new FetchError(`${server.url}/big is larger than 0.0078125 MB.`),
    );
    const truncated = await safeFetch(`${server.url}/big`, { ...open, truncate: true });
    expect(truncated.data.length).toBe(1_000);
  });

  it('takes a body of exactly the limit', async () => {
    expect((await safeFetch(`${server.url}/exact`, open)).data).toHaveLength(1_000);
    expect((await safeFetch(`${server.url}/chunked`, { ...open, maxBytes: 1_600 })).data).toHaveLength(1_600);
  });

  it('refuses a body that says it is too large before reading it, and hangs up', async () => {
    await expect(safeFetch(`${server.url}/announced`, { ...open, timeoutMs: 5_000 })).rejects.toThrow(/larger than/);
    await vi.waitFor(() => expect(announced[0]!.closed).toBe(true));
  });

  it.each([
    ['a redirect', 302, { timeoutMs: 5_000, maxRedirects: 0 }, /Too many redirects/],
    ['an error page', 404, { timeoutMs: 5_000 }, /failed with HTTP 404/],
  ])('hangs up on %s instead of downloading its body, which no size limit covers', async (_name, status, limits, message) => {
    let closed = false;
    const site = await serve((_req, res) => {
      res.on('close', () => (closed = true));
      // A body that never ends: only hanging up stops it.
      res.writeHead(status, { Location: '/hello' }).write('some');
    });
    await expect(safeFetch(site.url, { ...open, ...limits })).rejects.toThrow(message);
    // Well before the timeout, which would close it too.
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1_000 });
  });

  it('enforces the size limit on bodies without a Content-Length', async () => {
    await expect(safeFetch(`${server.url}/chunked`, open)).rejects.toThrow(/larger than/);
    const truncated = await safeFetch(`${server.url}/chunked`, { ...open, truncate: true });
    expect(truncated.data.toString()).toBe('a'.repeat(800) + 'b'.repeat(200));
  });

  it('gives up on a slowly trickling body at the overall deadline', async () => {
    const start = Date.now();
    await expect(safeFetch(`${server.url}/drip`, { ...open, timeoutMs: 300 })).rejects.toThrow(/Timed out/);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it('re-checks redirect targets', async () => {
    await expect(safeFetch(`${server.url}/to-file`, open)).rejects.toThrow(/Only http/);
  });

  it('reports a redirect to an invalid URL as a fetch failure', async () => {
    const failure = safeFetch(`${server.url}/to-nowhere`, open);
    await expect(failure).rejects.toThrow(FetchError);
    await expect(failure).rejects.toThrow(`Fetching ${server.url}/to-nowhere failed: it redirected to an invalid URL.`);
  });

  it.each([
    [401, ": the site doesn't let the connector read it, perhaps because it needs a sign-in."],
    [403, ": the site doesn't let the connector read it, perhaps because it needs a sign-in."],
    [404, ': there is nothing at that address. Check the link.'],
    [410, ': there is nothing at that address. Check the link.'],
    [418, '.'],
    [499, '.'],
    [500, ': the site has a problem. Try again later.'],
    [503, ': the site has a problem. Try again later.'],
  ])('reports HTTP %i and what it means', async (status, meaning) => {
    await expect(safeFetch(`${server.url}/status/${status}`, open)).rejects.toThrow(
      new FetchError(`Fetching ${server.url}/status/${status} failed with HTTP ${status}${meaning}`, `HTTP ${status}`),
    );
  });

  it('refuses loopback and private targets by default, including via DNS', async () => {
    await expect(safeFetch(`${server.url}/hello`, { maxBytes: 1_000 })).rejects.toThrow(/private or reserved/);
    const viaName = server.url.replace('127.0.0.1', 'localhost');
    await expect(safeFetch(`${viaName}/hello`, { maxBytes: 1_000 })).rejects.toThrow(/private or reserved/);
    await expect(safeFetch('http://[::ffff:169.254.169.254]/latest/meta-data/', { maxBytes: 1_000 })).rejects.toThrow(FetchError);
  });

  it('only fetches http(s) URLs without credentials', async () => {
    await expect(safeFetch('file:///etc/passwd', open)).rejects.toThrow(/Only http/);
    for (const credentials of ['user:pass', 'user', ':pass']) {
      await expect(safeFetch(`https://${credentials}@example.com/`, open), credentials).rejects.toThrow('URLs with embedded credentials are not allowed.');
    }
    await expect(safeFetch('not a url', open)).rejects.toThrow(/not a valid URL/);
  });
});

describe('safeFetch from a site that compresses although asked not to', () => {
  const page = Buffer.from('<title>Hello</title>'.repeat(200));
  let answer: { encoding: string; body: Buffer; chunked?: boolean };
  let hungUp = 0;
  let site: TestServer;
  beforeAll(async () => {
    site = await startServer((_req, res) => {
      res.on('close', () => (hungUp += res.writableFinished ? 0 : 1));
      res.writeHead(200, { 'Content-Encoding': answer.encoding, ...(answer.chunked ? {} : { 'Content-Length': answer.body.length }) });
      res.write(answer.body);
      if (!answer.chunked) res.end();
    });
  });
  afterAll(() => site.close());
  const open = { maxBytes: 10_000, allowPrivateNetwork: true };
  const get = (encoding: string, body: Buffer, options = {}) => {
    answer = { encoding, body };
    return safeFetch(site.url, { ...open, ...options });
  };

  it.each([
    ['gzip', gzipSync],
    ['x-gzip', gzipSync],
    [' GZIP ', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
    ['zstd', zstdCompressSync],
  ])('unpacks %s', async (encoding, compress) => {
    expect((await get(encoding, compress(page))).data.equals(page)).toBe(true);
  });

  it.each(['UTF-8', 'none', 'identity', ''])('ignores an encoding that says nothing about compression (%j)', async (encoding) => {
    expect((await get(encoding, page)).data.equals(page)).toBe(true);
  });

  it('counts what is unpacked towards the size limit', async () => {
    expect((await get('gzip', gzipSync(Buffer.alloc(10_000)))).data).toHaveLength(10_000);
    const small = gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(small.length).toBeLessThan(100_000);
    await expect(get('gzip', small, { maxBytes: 1024 * 1024 })).rejects.toThrow(new FetchError(`${site.url}/ is larger than 1 MB.`));
    expect((await get('gzip', small, { maxBytes: 1024 * 1024, truncate: true })).data).toEqual(Buffer.alloc(1024 * 1024));
  });

  it('hangs up once it has enough', async () => {
    hungUp = 0;
    answer = { encoding: 'gzip', body: gzipSync(page), chunked: true };
    expect((await safeFetch(site.url, { ...open, maxBytes: 100, truncate: true })).data).toEqual(page.subarray(0, 100));
    await vi.waitFor(() => expect(hungUp).toBe(1));
  });

  it.each([
    ['gzip', page, 'Z_DATA_ERROR'],
    ['gzip', gzipSync(page).subarray(0, 30), 'Z_BUF_ERROR'],
    ['br', page, 'ERR__ERROR_FORMAT_RESERVED'],
    ['zstd', page, 'ZSTD_error_prefix_unknown'],
  ])('says so when it cannot be unpacked (%s)', async (encoding, body, code) => {
    await expect(get(encoding, body)).rejects.toThrow(
      new FetchError(`Fetching ${site.url}/ failed: the site sent it compressed, and it could not be unpacked. Save the file and use that instead.`, code),
    );
  });

  it('reports a connection that broke halfway as that', async () => {
    const broken = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.write(gzipSync(page).subarray(0, 30), () => res.destroy());
    });
    await expect(safeFetch(broken.url, open)).rejects.toThrow(new FetchError(`Fetching ${broken.url}/ failed: aborted`, 'ECONNRESET'));
  });
});

describe('safeFetch through a proxy', () => {
  const proxied: string[] = [];
  const proxy = createServer((req, res) => {
    proxied.push(`${req.method} ${req.url}`);
    res.end('through the proxy');
  }).on('connect', (req, socket) => {
    proxied.push(`CONNECT ${req.url}`);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const { options } = https.globalAgent;
  beforeAll(() => new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve)));
  afterAll(() => void proxy.close());
  afterEach(() => {
    vi.restoreAllMocks();
    options.proxyEnv = undefined;
    dnsAnswers.clear();
    proxied.length = 0;
  });
  /** As Node sets its agents up when started with NODE_USE_ENV_PROXY=1. */
  const useProxy = (env: Record<string, string> = {}, address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`) => {
    options.proxyEnv = { HTTP_PROXY: address, HTTPS_PROXY: address, ...env };
    dnsAnswers.set('site.example', [{ address: '8.8.8.8', family: 4 }]);
    dnsAnswers.set('intranet.example', [{ address: '10.0.0.5', family: 4 }]);
  };

  it('sends requests to it when Node uses one', async () => {
    useProxy();
    // Through a tunnel also for an http link, which the proxy could read and change otherwise.
    for (const link of ['https://site.example/a', 'http://site.example/a']) {
      await expect(safeFetch(link, { maxBytes: 1_000 })).rejects.toThrow(
        new FetchError("Fetching https://site.example/a failed: the proxy didn't let the connector through (HTTP 403).", 'ERR_PROXY_TUNNEL'),
      );
    }
    expect(proxied).toEqual(['CONNECT site.example:443', 'CONNECT site.example:443']);
    expect((await safeFetch('http://127.0.0.1:1/a', { maxBytes: 1_000, allowPrivateNetwork: true })).data.toString()).toBe('through the proxy');
    expect(proxied.at(-1)).toBe('GET http://127.0.0.1:1/a');
  });

  it('asks it for nothing on a private network, whose addresses it may reach', async () => {
    useProxy();
    const refused = (host: string) => new FetchError(`Refusing to fetch from ${host}: it resolves to a private or reserved address.`);
    await expect(safeFetch('http://intranet.example/', { maxBytes: 1_000 })).rejects.toThrow(refused('intranet.example'));
    await expect(safeFetch('https://localhost/', { maxBytes: 1_000 })).rejects.toThrow(refused('localhost'));
    await expect(safeFetch('http://10.0.0.5/', { maxBytes: 1_000 })).rejects.toThrow('Refusing to fetch from 10.0.0.5: it is a private or reserved address.');
    expect(proxied).toEqual([]);
    const requests = fakeTransport(() => ({ status: 302, headers: { Location: 'http://intranet.example/' } }), ['site.example', 'intranet.example']);
    await expect(safeFetch('https://site.example/moved', { maxBytes: 1_000 })).rejects.toThrow(refused('intranet.example'));
    expect(requests.map(({ url }) => url.href)).toEqual(['https://site.example/moved']);
  });

  it('needs to look the name up itself, to know that it is not private', async () => {
    useProxy();
    dnsAnswers.set('site.example', Object.assign(new Error('getaddrinfo ENOTFOUND site.example'), { code: 'ENOTFOUND', hostname: 'site.example' }));
    await expect(safeFetch('http://site.example/', { maxBytes: 1_000 })).rejects.toThrow(
      new FetchError(
        "Fetching https://site.example/ failed: there is no site at site.example, or this computer can't look it up, which the connector needs even with a proxy. Check the link for typos.",
        'ENOTFOUND',
      ),
    );
    expect(proxied).toEqual([]);
  });

  it('guards the sites it connects to directly as well', async () => {
    useProxy({ NO_PROXY: 'site.example' });
    // The name leads elsewhere the second time, when Node connects.
    const answers = [[{ address: '8.8.8.8', family: 4 }], [{ address: '127.0.0.1', family: 4 }]];
    vi.spyOn(dnsAnswers, 'get').mockImplementation(() => answers.shift());
    await expect(safeFetch('http://site.example/', { maxBytes: 1_000 })).rejects.toThrow(
      new FetchError('Refusing to fetch from site.example: it resolves to a private or reserved address.'),
    );
    vi.restoreAllMocks();
    expect([answers, proxied]).toEqual([[], []]);
  });

  it('names a proxy that cannot be found', async () => {
    useProxy({}, 'http://proxy.invalid:8080');
    await expect(safeFetch('http://site.example/', { maxBytes: 1_000 })).rejects.toThrow(
      new FetchError("Fetching https://site.example/ failed: the proxy proxy.invalid can't be found. Check HTTPS_PROXY and HTTP_PROXY.", 'ENOTFOUND'),
    );
  });

  it('sends nothing once aborted while the name was looked up', async () => {
    useProxy();
    const reason = new Error('No longer needed');
    const controller = new AbortController();
    const fetching = safeFetch('http://site.example/', { maxBytes: 1_000, signal: controller.signal });
    controller.abort(reason);
    await expect(fetching).rejects.toBe(reason);
    expect(proxied).toEqual([]);
  });
});

describe('safeFetch redirects from a public site', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['http://127.0.0.1:8080/admin', 'http://169.254.169.254/latest/meta-data/', 'http://[::ffff:10.0.0.1]/', 'http://[fd00::1]/'])(
    'refuses a redirect to %s without connecting to it',
    async (target) => {
      const requests = fakeTransport(() => ({ status: 302, headers: { Location: target } }));
      await expect(safeFetch('https://public.example/link', { maxBytes: 1_000 })).rejects.toThrow(/private or reserved address/);
      expect(requests.map((request) => request.url.hostname)).toEqual(['public.example']);
    },
  );

  it('refuses a redirect to a hostname that resolves to a private address', async () => {
    const requests = fakeTransport(() => ({ status: 302, headers: { Location: 'http://localhost:8080/admin' } }));
    await expect(safeFetch('https://public.example/link', { maxBytes: 1_000 })).rejects.toThrow(/localhost: it resolves to a private or reserved address/);
    expect(requests).toHaveLength(1);
  });

  it('follows a redirect to another public site', async () => {
    fakeTransport(({ url }) => (url.hostname === 'public.example' ? { status: 301, headers: { Location: 'https://cdn.example/a.png' } } : { status: 200, body: 'ok' }), [
      'public.example',
      'cdn.example',
    ]);
    const result = await safeFetch('https://public.example/link', { maxBytes: 1_000 });
    expect(result).toMatchObject({ url: 'https://cdn.example/a.png', data: Buffer.from('ok') });
  });
});

describe('safeFetch of an http link', () => {
  afterEach(() => vi.restoreAllMocks());
  const HINT = 'The link starts with http://, but the connector only fetches over https, which the site may not offer.';
  /** Has every connection fail with `error`. */
  const failing = (error: Error) => {
    vi.spyOn(https, 'request').mockImplementation((() => {
      const request = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => request.emit('error', error)), destroy: () => {} });
      return request;
    }) as unknown as typeof https.request);
  };

  it('asks over https instead, also when it is redirected to one', async () => {
    const requests = fakeTransport(({ url }) => (url.pathname === '/' ? { status: 302, headers: { Location: 'http://public.example:8080/a.png' } } : { status: 200, body: 'ok' }));
    expect(await safeFetch('http://public.example/', { maxBytes: 1_000 })).toMatchObject({ url: 'https://public.example:8080/a.png', data: Buffer.from('ok') });
    expect(requests.map(({ url }) => url.href)).toEqual(['https://public.example/', 'https://public.example:8080/a.png']);
  });

  it('says when the site sends whoever comes over https back to http', async () => {
    const requests = fakeTransport(({ url }) => ({ status: 301, headers: { Location: url.href.replace('https:', 'http:') } }));
    await expect(safeFetch('https://public.example/a', { maxBytes: 1_000 })).rejects.toThrow(
      new FetchError("Fetching https://public.example/a failed: the site offers it only over http, which isn't encrypted, so the connector doesn't use it."),
    );
    expect(requests).toHaveLength(1);
  });

  it('counts redirects to the same https address like any others', async () => {
    const requests = fakeTransport(({ url }) => ({ status: 302, headers: { Location: url.href } }));
    await expect(safeFetch('http://public.example/a', { maxBytes: 1_000, maxRedirects: 2 })).rejects.toThrow('Too many redirects fetching http://public.example/a.');
    expect(requests).toHaveLength(3);
  });

  it('says that the site may have no https when it cannot be reached, unless that was asked for', async () => {
    failing(Object.assign(new Error('connect ECONNREFUSED 8.8.8.8:443'), { code: 'ECONNREFUSED' }));
    const refused = 'Fetching https://public.example/ failed: connect ECONNREFUSED 8.8.8.8:443';
    await expect(safeFetch('http://public.example/', { maxBytes: 1_000 })).rejects.toThrow(new FetchError(`${refused}. ${HINT}`, 'ECONNREFUSED'));
    await expect(safeFetch('https://public.example/', { maxBytes: 1_000 })).rejects.toThrow(new FetchError(refused, 'ECONNREFUSED'));
  });

  it('says the same when it does not answer in time', async () => {
    const late = (link: string) => safeFetch(link, { maxBytes: 1_000, timeoutMs: 0 });
    await expect(late('http://public.example/')).rejects.toThrow(new FetchError(`Timed out fetching https://public.example/. ${HINT}`, 'ETIMEDOUT'));
    await expect(late('https://public.example/')).rejects.toThrow(new FetchError('Timed out fetching https://public.example/.', 'ETIMEDOUT'));
  });

  it('says so instead of quoting OpenSSL when the answer is in plain http', async () => {
    const { url } = await serve((_req, res) => void res.end('ok'));
    const address = url.replace('http:', 'https:');
    await expect(safeFetch(address, { maxBytes: 1_000, allowPrivateNetwork: true })).rejects.toThrow(new FetchError(`Fetching ${address}/ failed: the site doesn't use https there`, 'EPROTO'));
  });

  it('leaves this computer as it is, where nothing goes over a network', async () => {
    const { url } = await serve((_req, res) => void res.end('ok'));
    expect(await safeFetch(url, { maxBytes: 1_000, allowPrivateNetwork: true })).toMatchObject({ url: `${url}/`, data: Buffer.from('ok') });
  });
});

describe('safeFetch name resolution', () => {
  afterEach(() => {
    dnsAnswers.clear();
    vi.restoreAllMocks();
  });

  /** The lookup safeFetch gives the connection, which Node calls for every address (`all`) or for one. */
  async function guardedLookup(): Promise<LookupFunction> {
    let lookup: LookupFunction | undefined;
    vi.spyOn(https, 'request').mockImplementation(((_url: URL, options: { lookup: LookupFunction }) => {
      lookup = options.lookup;
      throw new Error('not connecting');
    }) as unknown as typeof https.request);
    await safeFetch('https://public.example/', { maxBytes: 1_000 }).catch(() => {});
    return lookup!;
  }

  function resolve(lookup: LookupFunction, hostname: string, all: boolean) {
    return new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number }>((done) =>
      lookup(hostname, { all }, (error, address, family) => done({ error, address, family })),
    );
  }

  it('connects to a public name by any of its addresses, or by the first', async () => {
    const addresses = [
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    dnsAnswers.set('cdn.example', addresses);
    const lookup = await guardedLookup();
    expect(await resolve(lookup, 'cdn.example', true)).toEqual({ error: null, address: addresses, family: undefined });
    expect(await resolve(lookup, 'cdn.example', false)).toEqual({ error: null, address: '8.8.8.8', family: 4 });
  });

  it.each<[string, LookupAddress[]]>([
    ['one of its addresses is private', [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]],
    ['it maps to a private IPv4 address', [{ address: '::ffff:169.254.169.254', family: 6 }]],
    ['it has no address', []],
  ])('refuses a name when %s', async (_, addresses) => {
    dnsAnswers.set('rebind.example', addresses);
    const { error } = await resolve(await guardedLookup(), 'rebind.example', true);
    expect(error).toEqual(new FetchError('Refusing to fetch from rebind.example: it resolves to a private or reserved address.'));
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN'])('reports a name that does not resolve (%s)', async (code) => {
    const notFound = Object.assign(new Error(`getaddrinfo ${code} missing.example`), { code });
    dnsAnswers.set('missing.example', notFound);
    expect((await resolve(await guardedLookup(), 'missing.example', true)).error).toBe(notFound);
    vi.restoreAllMocks();
    fakeTransport(() => ({ status: 200, body: 'ok' }), []);
    await expect(safeFetch('https://missing.example/a.png', { maxBytes: 1_000 })).rejects.toThrow(
      new FetchError('Fetching https://missing.example/a.png failed: there is no site at missing.example, or it can\'t be looked up now. Check the link for typos.', code),
    );
  });
});

describe('safeFetch deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('counts the time spent on every redirect, and does not follow one past the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requests = fakeTransport(
      () => {
        vi.setSystemTime(Date.now() + 1_500);
        return { status: 302, headers: { Location: 'https://cdn.example/a.png' } };
      },
      ['public.example', 'cdn.example'],
    );
    await expect(safeFetch('https://public.example/link', { maxBytes: 1_000, timeoutMs: 1_000 })).rejects.toThrow(
      new FetchError('Timed out fetching https://cdn.example/a.png.', 'ETIMEDOUT'),
    );
    expect(requests.map((request) => request.url.hostname)).toEqual(['public.example']);
  });
});

describe('safeFetch from a site without TLS 1.3', () => {
  afterEach(() => vi.restoreAllMocks());

  // A server that knows TLS 1.3 but has it turned off sends a protocol_version alert (see tls.test.ts). One too old to
  // know it answers in TLS 1.2, which OpenSSL refuses as an "unsupported protocol".
  it('says so instead of quoting OpenSSL', async () => {
    const failure = new Error(
      'write EPROTO 40A8C3B6:error:0A000102:SSL routines:ssl_choose_client_version:unsupported protocol:../deps/openssl/openssl/ssl/statem/statem_lib.c:1956:\n',
    );
    vi.spyOn(https, 'request').mockImplementation((() => {
      const request = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
      request.end = () =>
        queueMicrotask(() => {
          request.emit('error', failure);
          request.emit('close');
        });
      request.destroy = () => {};
      return request;
    }) as unknown as typeof https.request);
    await expect(safeFetch('https://public.example/old.png', { maxBytes: 1_000 })).rejects.toThrow(
      "Fetching https://public.example/old.png failed: the site doesn't support TLS 1.3, which the connector requires.",
    );
  });
});
