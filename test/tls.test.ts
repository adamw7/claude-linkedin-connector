import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, globalAgent, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls, { type SecureVersion } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { safeFetch } from '../src/net/safe-fetch.js';
import { ConfigError } from '../src/errors.js';
import { probe } from '../src/net/probe.js';
import { isTlsVersionRefused, MIN_TLS_VERSION, requireCertificateChecks, requireModernTls } from '../src/net/tls.js';
import { publishing } from '../src/mcp/publishing.js';
import type { RemoteConfig } from '../src/config.js';
import { examineServer } from '../src/server-doctor.js';
import { serve } from './helpers/http.js';

// Real HTTPS servers on loopback with a throwaway self-signed certificate. A client that gets past version
// negotiation then rejects the certificate, so the two errors tell apart "refused TLS 1.2" from "spoke TLS 1.3".
// Each takes 1.2 as well, up to the version it goes by here; the one of `strict` takes 1.3 only.
const dir = mkdtempSync(join(tmpdir(), 'tls-test-'));
const servers = new Map<SecureVersion, { server: Server; url: string }>();
const urlFor = (maxVersion: SecureVersion) => servers.get(maxVersion)!.url;
const originalMin = tls.DEFAULT_MIN_VERSION;
let strict: { server: Server; url: string };
let requests = 0;

beforeAll(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
  const options = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
  const listening = async (minVersion: SecureVersion, maxVersion: SecureVersion) => {
    const server = createServer({ ...options, minVersion, maxVersion }, (_req, res) => {
      requests += 1;
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/` };
  };
  for (const maxVersion of ['TLSv1.2', 'TLSv1.3'] as const) servers.set(maxVersion, await listening('TLSv1.2', maxVersion));
  strict = await listening('TLSv1.3', 'TLSv1.3');
});

afterEach(() => {
  tls.DEFAULT_MIN_VERSION = originalMin;
});

afterAll(() => {
  for (const { server } of [...servers.values(), strict]) server.close();
  rmSync(dir, { recursive: true, force: true });
});

const fetchErrorCode = (url: string) =>
  fetch(url).then(() => 'connected', (error: Error) => (error.cause as NodeJS.ErrnoException).code);

describe('TLS', () => {
  it('requires TLS 1.3', () => {
    expect(MIN_TLS_VERSION).toBe('TLSv1.3');
  });

  it('makes the global fetch refuse servers older than TLS 1.3', async () => {
    expect(await fetchErrorCode(urlFor('TLSv1.2'))).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
    requireModernTls();
    expect(tls.DEFAULT_MIN_VERSION).toBe('TLSv1.3');
    expect(await fetchErrorCode(urlFor('TLSv1.2'))).toBe('ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');
    expect(await fetchErrorCode(urlFor('TLSv1.3'))).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
  });

  it('has published nothing when the connection was refused for its certificate or TLS version', async () => {
    requireModernTls();
    for (const [version, code] of [['TLSv1.3', 'DEPTH_ZERO_SELF_SIGNED_CERT'], ['TLSv1.2', 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION']] as const) {
      const post = publishing(() => fetch(urlFor(version), { method: 'POST', body: 'My news' }), () => 'It may have been published.');
      await expect(post).rejects.toMatchObject({ message: 'fetch failed', cause: { code } });
    }
    expect(requests).toBe(0);
  });

  it('makes safeFetch refuse servers older than TLS 1.3 without the process-wide setting', async () => {
    const open = { maxBytes: 1_000, allowPrivateNetwork: true };
    const tls12 = urlFor('TLSv1.2');
    await expect(safeFetch(tls12, open)).rejects.toThrow(`Fetching ${tls12} failed: the site doesn't support TLS 1.3, which the connector requires.`);
    await expect(safeFetch(urlFor('TLSv1.3'), open)).rejects.toThrow(`Fetching ${urlFor('TLSv1.3')} failed: self-signed certificate`);
  });

  it('has the doctor say what is wrong with the certificate or TLS version of a server', async () => {
    const address = async (version: SecureVersion) => {
      const config = { publicUrl: new URL(urlFor(version)), allowedMembers: ['ada'] } as unknown as RemoteConfig;
      return (await examineServer({ loadConfig: () => config })).at(-1)!.message;
    };
    expect(await address('TLSv1.2')).toContain("can't be reached: it offers only TLS versions older than 1.3. Turn on TLS 1.3 in your proxy.");
    expect(await address('TLSv1.3')).toContain("can't be reached: its certificate isn't accepted (self-signed certificate). Claude won't connect either: get one from a public authority for 127.0.0.1.");
  });

  it('finds out for the doctor whether a server takes TLS 1.2 as well', async () => {
    requireModernTls();
    // The code of a refusal depends on whether it comes while the request is still being written.
    const outcome = (url: string, oldTls?: boolean) =>
      probe(new URL(url), { oldTls }).then(() => 'connected', (error: NodeJS.ErrnoException) => (isTlsVersionRefused(error) ? 'version refused' : error.code));
    const taken = 'DEPTH_ZERO_SELF_SIGNED_CERT';
    expect(await Promise.all([outcome(urlFor('TLSv1.3'), true), outcome(urlFor('TLSv1.2'), true), outcome(strict.url, true)])).toEqual([taken, taken, 'version refused']);
    expect(await Promise.all([outcome(urlFor('TLSv1.3')), outcome(urlFor('TLSv1.2')), outcome(strict.url)])).toEqual([taken, 'version refused', taken]);
  });

  it('refuses the setting that has Node.js take any certificate', () => {
    expect(() => requireCertificateChecks({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toThrow(
      new ConfigError(
        'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the check of certificates, so others on the network could read your LinkedIn token and Client Secret. ' +
          'Remove it, then start this again. If your company inspects connections, set NODE_EXTRA_CA_CERTS to the file with its certificate instead: ' +
          'https://github.com/adamw7/claude-linkedin-connector#behind-a-company-proxy',
      ),
    );
    // Node.js goes on checking with any other.
    for (const env of [{}, { NODE_TLS_REJECT_UNAUTHORIZED: '1' }, { NODE_TLS_REJECT_UNAUTHORIZED: '' }]) expect(() => requireCertificateChecks(env)).not.toThrow();
  });

  it('makes safeFetch hold servers behind a proxy to the same', async () => {
    const proxy = await serve(() => {});
    proxy.server.on('connect', (req, socket, head) => {
      const target = connect(Number(req.url!.split(':')[1]), '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        target.write(head);
        target.pipe(socket).pipe(target);
      });
      for (const end of [socket, target]) end.on('error', () => {});
    });
    globalAgent.options.proxyEnv = { HTTPS_PROXY: proxy.url };
    onTestFinished(() => void (globalAgent.options.proxyEnv = undefined));
    const open = { maxBytes: 1_000, allowPrivateNetwork: true };
    await expect(safeFetch(urlFor('TLSv1.2'), open)).rejects.toThrow("failed: the site doesn't support TLS 1.3, which the connector requires.");
    await expect(safeFetch(urlFor('TLSv1.3'), open)).rejects.toThrow('failed: self-signed certificate');
  });
});
