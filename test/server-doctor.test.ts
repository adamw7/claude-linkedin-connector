import dns from 'node:dns';
import { type IncomingMessage, request, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_REDIRECT_URIS, type RemoteConfig } from '../src/config.js';
import { DEFAULT_SCOPES } from '../src/linkedin/scopes.js';
import { ConfigError } from '../src/errors.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import type { probe } from '../src/net/probe.js';
import { createRemoteApp } from '../src/remote/app.js';
import { Sealer } from '../src/remote/crypto.js';
import { REPORT_HEADER, reportTicket } from '../src/remote/self-report.js';
import { examineServer } from '../src/server-doctor.js';
import { VERSION } from '../src/version.js';
import { API_BASE, FakeLinkedIn, OAUTH_BASE } from './helpers/fake-linkedin.js';
import { freePort, serve } from './helpers/http.js';
import { SECRET } from './helpers/remote.js';

const HOST = 'linkedin-mcp.test';
/** The servers that take TLS 1.2 as well, by name. */
const outdated = vi.hoisted(() => new Set<string>());
/** What offering a server only older versions of TLS leads to, where it isn't refused for that. */
const oldTlsFailures = vi.hoisted(() => new Map<string, Error>());
/** How requests to an address fail. */
const failures = vi.hoisted(() => new Map<string, Error>());
/** Stands for the proxy with the certificate: the server's own address, which has to be https, leads to a port here. */
vi.mock('../src/net/probe.js', async (original) => {
  const actual = await original<{ probe: typeof probe }>();
  return {
    probe: async (url: URL, options: Parameters<typeof probe>[1] = {}) => {
      const failure = failures.get(url.hostname);
      if (failure) throw failure;
      if (options.oldTls) {
        asked.push(url.href);
        if (!outdated.has(url.hostname)) throw oldTlsFailures.get(url.hostname) ?? new Error('write EPROTO 40:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:');
      }
      return url.hostname === HOST ? actual.probe(new URL(url.href.replace(`https://${HOST}`, 'http://127.0.0.1')), { ...options, headers: { ...options.headers, Host: url.host } }) : actual.probe(url, options);
    },
  };
});
/** What was asked with an older version of TLS. */
const asked = vi.hoisted((): string[] => []);
afterEach(() => {
  vi.restoreAllMocks();
  outdated.clear();
  oldTlsFailures.clear();
  asked.length = 0;
});

type Pass = (req: IncomingMessage, res: ServerResponse, headers: Record<string, string | string[] | undefined>) => boolean | void;
interface Deployment {
  /** The server's settings, where they aren't those the doctor has. */
  running?: Partial<RemoteConfig>;
  settings?: Partial<RemoteConfig>;
  /** The proxies in front, the first the one clients reach: each changes the headers it passes on, and returns true if it has answered itself. */
  proxies?: Pass[];
  linkedin?: FakeLinkedIn;
  hostname?: string;
}

/** A proxy as it should be: it says who the client is, after what the client itself said. */
const adds: Pass = (req, _res, headers) => {
  headers['x-forwarded-for'] = [headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
};
/** One that doesn't believe clients, such as Caddy. */
const replaces: Pass = (req, _res, headers) => {
  headers['x-forwarded-for'] = req.socket.remoteAddress;
};

/** Has the doctor look at a server that runs like this. */
async function visit({ running = {}, settings = {}, proxies = [], linkedin = new FakeLinkedIn(), hostname = HOST }: Deployment = {}) {
  let app: ReturnType<typeof createRemoteApp>['app'];
  let next = await serve((req, res) => void app(req, res));
  for (const pass of proxies.toReversed()) {
    const target = next.url;
    next = await serve((req, res) => {
      const headers = { ...req.headers };
      if (pass(req, res, headers)) return void req.resume();
      const passedOn = request(new URL(req.url!, target), { method: req.method, headers, agent: false }, (answer) => {
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      });
      passedOn.on('error', () => res.destroy());
      req.pipe(passedOn);
    });
  }
  const publicUrl = new URL(`${hostname === HOST ? 'https' : 'http'}://${hostname}:${new URL(next.url).port}`);
  const config: RemoteConfig = {
    clientId: 'test-client', clientSecret: 'test-secret', scopes: DEFAULT_SCOPES, apiVersion: undefined, apiBaseUrl: API_BASE, oauthBaseUrl: OAUTH_BASE,
    askApproval: true, language: undefined, publicUrl, host: '0.0.0.0', port: 3000, secret: SECRET, previousSecret: undefined,
    allowedRedirectUris: [...CLAUDE_REDIRECT_URIS], allowedMembers: ['ada@example.com', 'abc123'], allowedHosts: [HOST], trustProxy: false,
    oauthRateLimit: 60, mcpRateLimit: 0, shutdownTimeoutMs: 1000, keepAliveTimeoutMs: 5000, mediaMemoryBytes: 1024,
    ...settings,
  };
  ({ app } = createRemoteApp({ config: { ...config, ...running }, version: new ApiVersion('202609'), fetch: linkedin.fetch }));
  const findings = await examineServer({ loadConfig: () => config, fetch: linkedin.fetch });
  const about = (what: string) => findings.find(({ message }) => message.startsWith(`${what}: `));
  return { findings, about, origin: publicUrl.origin, linkedin };
}
const fine = (message: string) => ({ result: 'fine', message });
const note = (message: string) => ({ result: 'note', message });
const problem = (message: string) => ({ result: 'problem', message });

describe('the doctor for servers', () => {
  it('finds nothing wrong where nothing is', async () => {
    const { findings, origin, linkedin } = await visit({ settings: { trustProxy: 1 }, proxies: [adds] });
    expect(findings).toEqual([
      fine(`Settings: complete, for ${origin}.`),
      fine('Members: 2 may connect (LINKEDIN_ALLOWED_MEMBERS).'),
      fine('LinkedIn app: LinkedIn accepts the Client ID and Client Secret.'),
      fine(`Redirect URL: your LinkedIn app has to list ${origin}/oauth/callback, exactly as written, on its Auth tab; only LinkedIn can tell whether it does.`),
      fine(`Address: the connector answers at ${origin}.`),
      fine('TLS: the server takes TLS 1.3, and refuses 1.2.'),
      fine(`Host names: the server takes requests for ${HOST}, and refuses those for others.`),
      fine('Files: requests with a photo in them get through.'),
      fine('Secret: the server has this SERVER_SECRET.'),
      fine('Clients: the server sees where each is, with TRUST_PROXY=1; this computer is at 127.0.0.1.'),
    ]);
    // Only asks LinkedIn about the app.
    expect(linkedin.requests.map(({ url }) => url.pathname)).toEqual(['/oauth/v2/introspectToken']);
  });

  it('says what the settings lack, and looks no further', async () => {
    const loadConfig = () => {
      throw new ConfigError('Missing required environment variables: PUBLIC_URL.');
    };
    expect(await examineServer({ loadConfig })).toEqual([problem('Settings: Missing required environment variables: PUBLIC_URL.')]);
    await expect(examineServer({ loadConfig: () => { throw new Error('a bug'); } })).rejects.toThrow('a bug');
  });

  it('passes on what the server warns of, and says when anyone may connect', async () => {
    const open = await visit({ settings: { allowedMembers: ['*'], allowedHosts: undefined } });
    expect(open.about('Members')).toEqual(note('Members: LINKEDIN_ALLOWED_MEMBERS is *, so whoever finds the address can connect, and use up what LinkedIn allows your app in a day. List who may instead.'));
    expect(open.about('Host names')).toEqual(note(`Host names: the server takes requests for any. Set ALLOWED_HOSTS=${HOST} to have it refuse those for others.`));
    // On this computer, neither matters, nor does where clients are.
    const own = await visit({ hostname: 'localhost', settings: { allowedMembers: ['*'], allowedHosts: undefined, host: '127.0.0.1' } });
    expect(own.findings.map(({ result, message }) => [result, message.split(':')[0]])).toEqual(['Settings', 'LinkedIn app', 'Redirect URL', 'Address', 'Host names', 'Files', 'Secret'].map((what) => ['fine', what]));
    const publicUrl = new URL(`http://127.0.0.1:${await freePort()}`);
    const config = { publicUrl, allowedMembers: ['*'], clientId: 'test-client', clientSecret: 'wrong', scopes: [], oauthBaseUrl: OAUTH_BASE } as unknown as RemoteConfig;
    const findings = await examineServer({
      loadConfig: (warn) => {
        warn('SERVER_SECRET is not set.');
        return config;
      },
      fetch: new FakeLinkedIn().fetch,
    });
    expect(findings[1]).toEqual(note('Settings: SERVER_SECRET is not set.'));
    expect(findings[2]).toEqual(problem('LinkedIn app: Client authentication failed. Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.'));
  });

  it('says why the address does not lead to the server, and asks it nothing then', async () => {
    const at = async (url: string) => {
      const config = { publicUrl: new URL(url), allowedMembers: ['ada'], clientId: 'test-client', clientSecret: 'test-secret', scopes: [], oauthBaseUrl: OAUTH_BASE } as unknown as RemoteConfig;
      const findings = await examineServer({ loadConfig: () => config, fetch: new FakeLinkedIn().fetch });
      expect(findings).toHaveLength(5);
      return findings.at(-1);
    };
    const elsewhere = "Some networks don't let a server reach its own public address: if Claude can connect, run this with the same settings on another computer.";
    const port = await freePort();
    expect(await at(`http://127.0.0.1:${port}`)).toEqual(
      problem(`Address: http://127.0.0.1:${port} can't be reached: nothing accepts connections there. Check that the proxy with your certificate runs, and that port ${port} is open. ${elsewhere}`),
    );
    vi.spyOn(dns, 'lookup').mockImplementation(((_name: string, _options: unknown, callback: (error: Error) => void) => callback(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))) as never);
    expect(await at('https://nowhere.test')).toEqual(
      problem(`Address: https://nowhere.test can't be reached: there is no DNS entry for nowhere.test, or it can't be looked up from here. Point the domain at your server. ${elsewhere}`),
    );
    vi.restoreAllMocks();
    const plain = await serve((_req, res) => void res.end('<h1>Welcome to nginx!</h1>'));
    expect(await at(plain.url)).toEqual(problem(`Address: something other than the connector answers at ${plain.url} (HTTP 200 for /healthz). Check where the domain leads, and that your proxy passes on all paths.`));
    const error = await serve((_req, res) => void res.writeHead(505).end());
    expect((await at(error.url))!.message).toContain('something other than the connector answers');
    for (const status of [502, 504]) {
      const down = await serve((_req, res) => void res.writeHead(status).end('Bad gateway'));
      expect(await at(down.url)).toEqual(
        problem(`Address: a proxy answers at ${down.url}, but can't reach the connector (HTTP ${status}). Check that it runs, and that the proxy passes requests on to its PORT; from another container or computer, that takes HOST=0.0.0.0.`),
      );
    }
    const down = await serve((_req, res) => void res.writeHead(502).end('Bad gateway'));
    expect(await at(down.url)).toEqual(
      problem(`Address: a proxy answers at ${down.url}, but can't reach the connector (HTTP 502). Check that it runs, and that the proxy passes requests on to its PORT; from another container or computer, that takes HOST=0.0.0.0.`),
    );
  });

  it('says what each failure means, and which port to open', async () => {
    const elsewhere = "Some networks don't let a server reach its own public address: if Claude can connect, run this with the same settings on another computer.";
    const failing = async (error: Error, url = 'https://down.test') => {
      failures.set('down.test', error);
      const config = { publicUrl: new URL(url), allowedMembers: ['ada'] } as unknown as RemoteConfig;
      return (await examineServer({ loadConfig: () => config })).at(-1)!.message.replace(`Address: ${new URL(url).origin} can't be reached: `, '');
    };
    const coded = (code: string, message = code) => Object.assign(new Error(message), { code });
    const named = (name: string) => Object.assign(new Error('no'), { name });
    const unknown = `there is no DNS entry for down.test, or it can't be looked up from here. Point the domain at your server. ${elsewhere}`;
    for (const code of ['ENOTFOUND', 'EAI_AGAIN']) expect(await failing(coded(code))).toBe(unknown);
    const silent = `it does not answer. Check the firewall, and that the domain points at your server. ${elsewhere}`;
    for (const error of [coded('ETIMEDOUT'), named('TimeoutError'), named('AbortError')]) expect(await failing(error)).toBe(silent);
    const closed = (port: number) => `nothing accepts connections there. Check that the proxy with your certificate runs, and that port ${port} is open. ${elsewhere}`;
    for (const [url, port] of [['https://down.test', 443], ['http://down.test', 80], ['https://down.test:8443', 8443]] as const) expect(await failing(coded('ECONNREFUSED'), url)).toBe(closed(port));
    expect(await failing(coded('CERT_HAS_EXPIRED', 'certificate has expired'))).toBe("its certificate isn't accepted (certificate has expired). Claude won't connect either: get one from a public authority for down.test.");
    expect(await failing(new Error('Something else'))).toBe('Something else.');
    failures.clear();
  });

  it('says when the server takes older versions of TLS too, and nothing when that cannot be told', async () => {
    outdated.add(HOST);
    const { about, origin } = await visit();
    expect(about('TLS')).toEqual(note('TLS: the server takes TLS 1.3, but 1.2 as well. If you can set that in your proxy, have it take 1.3 only (in nginx: ssl_protocols TLSv1.3).'));
    expect(asked).toEqual([`${origin}/healthz`]);
    outdated.clear();
    oldTlsFailures.set(HOST, new Error('socket hang up'));
    expect((await visit()).about('TLS')).toBeUndefined();
    // Without https, as on this computer, there is no TLS at all.
    asked.length = 0;
    expect((await visit({ hostname: 'localhost' })).about('TLS')).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('tells a Host header that a proxy changes from a name that is missing in the settings', async () => {
    const renamed = await visit({ proxies: [(req, _res, headers) => { adds(req, _res, headers); headers.host = 'connector:3000'; }], settings: { trustProxy: 1 } });
    expect(renamed.about('Host names')).toEqual(
      problem(`Host names: the server refuses requests for ${HOST}. Your proxy sends another name as the Host header: have it pass on the original one. The log has it, as host_refused.`),
    );
    const missing = await visit({ settings: { allowedHosts: ['old.example', 'other.example'] } });
    expect(missing.about('Host names')).toEqual(problem(`Host names: the server refuses requests for ${HOST}. Add it to ALLOWED_HOSTS, which is old.example, other.example.`));
  });

  it('says when the server was started with another address, or a proxy keeps a path to itself', async () => {
    const { about, origin } = await visit({ running: { publicUrl: new URL('https://old.example') } });
    expect(about('Sign-in')).toEqual(problem(`Sign-in: the server that answers was started with another PUBLIC_URL than these settings have: it takes itself for https://old.example/mcp, not ${origin}/mcp. Restart it with these.`));
    // What isn't the connector's own answer may be JSON all the same.
    const other = await visit({ proxies: [(req, res) => req.url!.startsWith('/.well-known/') && (res.end('{"resource":1}'), true)] });
    expect(other.about('Sign-in')!.message).toContain('(HTTP 200 for /.well-known/oauth-protected-resource)');
    const kept = await visit({ proxies: [(req, res) => req.url!.startsWith('/.well-known/') && (res.writeHead(404).end(), true)] });
    expect(kept.about('Sign-in')).toEqual(problem("Sign-in: Claude can't find out how to sign in (HTTP 404 for /.well-known/oauth-protected-resource). Have your proxy pass on all paths, that one included."));
  });

  it('says when a proxy lets no files through', async () => {
    const small: Pass = (req, res) => Number(req.headers['content-length']) > 1024 * 1024 && (res.writeHead(413).end(), true);
    expect((await visit({ proxies: [small] })).about('Files')).toEqual(problem('Files: your proxy refuses requests of 2 MB, and so most photos. Have it take up to 100 MB (in nginx: client_max_body_size 100m).'));
    const hangsUp: Pass = (req) => req.method === 'POST' && (req.socket.destroy(), true);
    expect((await visit({ proxies: [hangsUp] })).about('Files')).toBeUndefined();
    // Refused for another reason, which says nothing about the size.
    expect((await visit({ proxies: [(req, res) => req.method === 'POST' && (res.writeHead(500).end(), true)] })).about('Files')).toBeUndefined();
  });

  it('says when the server, or one of several, has another secret', async () => {
    const other = await visit({ running: { secret: 'another-secret-that-is-at-least-32-characters' } });
    expect(other.about('Secret')).toEqual(problem(`Secret: the server that answers has another SERVER_SECRET than these settings, or is older than version ${VERSION}. Restart it with these settings and this version.`));
    expect(other.about('Clients')).toBeUndefined();
    // While the secret is rotated, the old one still counts.
    const rotated = await visit({ running: { secret: 'another-secret-that-is-at-least-32-characters', previousSecret: SECRET } });
    expect(rotated.about('Secret')).toEqual(fine('Secret: the server has this SERVER_SECRET.'));
    let asked = 0;
    const mixed = await visit({ proxies: [(req, res) => req.url!.startsWith('/doctor') && ++asked % 2 === 0 && (res.writeHead(404).end(), true)] });
    expect(mixed.about('Secret')).toEqual(problem('Secret: not all replicas of the server have this SERVER_SECRET, or this version, so connections fail now and then. Give all of them the same.'));
    expect(asked).toBe(6);
    expect((await visit({ running: { oauthRateLimit: 3 } })).about('Secret')).toEqual(note('Secret: not checked, as this computer has reached RATE_LIMIT_OAUTH. Try again in a minute.'));
  });

  it('says when the server runs another version', async () => {
    const versions = ['0.9.1', VERSION];
    const old: Pass = (req, res) => {
      if (!req.url!.startsWith('/doctor')) return;
      versions.push(versions.shift()!);
      res.end(JSON.stringify({ version: versions[0], ip: '93.184.216.34', peer: '::ffff:93.184.216.34' }));
      return true;
    };
    const { about } = await visit({ proxies: [old] });
    expect(about('Version')).toEqual(note(`Version: the server runs ${[VERSION, '0.9.1'].sort().join(' and ')}; this is ${VERSION}.`));
    expect(about('Clients')).toEqual(fine('Clients: the server sees where each is; this computer is at 93.184.216.34.'));
  });

  describe('finds out whether the server can tell clients apart', () => {
    const clients = async (trustProxy: RemoteConfig['trustProxy'], ...proxies: Pass[]) => (await visit({ settings: { trustProxy }, proxies })).about('Clients');
    const believes = 'Clients: the server believes whatever address a client claims to be at';

    it('with as many proxies as there are', async () => {
      const seen = (setting: string) => fine(`Clients: the server sees where each is, with TRUST_PROXY=${setting}; this computer is at 127.0.0.1.`);
      expect(await clients(1, replaces)).toEqual(seen('1'));
      expect(await clients(true, replaces)).toEqual(seen('true'));
      expect(await clients(2, adds, adds)).toEqual(seen('2'));
    });

    it('with too few', async () => {
      const named: Pass = (_req, _res, headers) => void (headers['x-forwarded-for'] = `${headers['x-forwarded-for']}, 203.0.113.9`);
      const shared = (proxy: string, setting: string, count: number) =>
        problem(`Clients: the server takes all of them for the proxy at ${proxy} (TRUST_PROXY=${setting}), so they share one limit, and get "Too many requests" together. Set TRUST_PROXY=${count}.`);
      expect(await clients(false, named)).toEqual(shared('127.0.0.1', 'false', 1));
      expect(await clients(1, named, adds)).toEqual(shared('127.0.0.1', '1', 2));
    });

    it('with too many, or any at all', async () => {
      expect(await clients(2, adds)).toEqual(problem(`${believes} (TRUST_PROXY=2), so anyone can get around its limits. Set TRUST_PROXY=1, the number of proxies there are.`));
      expect(await clients(true, adds, adds)).toEqual(problem(`${believes} (TRUST_PROXY=true), so anyone can get around its limits. Set TRUST_PROXY=2, the number of proxies there are.`));
      expect(await clients(1)).toEqual(problem(`${believes} (TRUST_PROXY=1), so anyone can get around its limits. No proxy sets X-Forwarded-For: have yours do so or, if there is none, remove TRUST_PROXY.`));
    });

    it('without one that says so', async () => {
      const unsure = "Unless that is this computer's own address, it is your proxy's, and all clients share one limit: have the proxy set X-Forwarded-For, and set TRUST_PROXY=1.";
      expect(await clients(false)).toEqual(note(`Clients: the server takes this one to be at 127.0.0.1. ${unsure}`));
    });

    it('but not from inside a network that it trusts as a whole', async () => {
      const covered = "covers this computer too, so whether the server knows where others are can't be told from here. Run this with the same settings on a computer outside your network.";
      expect(await clients('loopback', adds)).toEqual(note(`Clients: TRUST_PROXY=loopback ${covered}`));
      expect(await clients('loopback')).toEqual(note(`Clients: TRUST_PROXY=loopback ${covered}`));
    });
  });

  it('reports a connection that breaks halfway', async () => {
    const { findings, origin } = await visit({ proxies: [(req) => /^\/(doctor|\.well-known)/.test(req.url!) && (req.socket.destroy(), true)] });
    expect(findings.filter(({ result }) => result === 'problem')).toEqual(Array(2).fill(problem(`Address: the connection to ${origin} broke: socket hang up. Try again.`)));
  });
});

describe('what the server says about itself', () => {
  it('is only for whoever has its secret, and for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const publicUrl = new URL('http://localhost');
      const config = { publicUrl, secret: SECRET, scopes: [], allowedMembers: ['*'], allowedRedirectUris: [], trustProxy: false, host: '127.0.0.1', oauthRateLimit: 0, mcpRateLimit: 0, mediaMemoryBytes: 1 } as unknown as RemoteConfig;
      const { app } = createRemoteApp({ config, version: new ApiVersion() });
      const { url } = await serve((req, res) => void app(req, res));
      const ask = (ticket?: string) => fetch(`${url}/doctor`, { headers: ticket === undefined ? {} : { [REPORT_HEADER]: ticket } });
      const ticket = reportTicket(new Sealer(SECRET));
      const answer = await ask(ticket);
      expect([answer.status, answer.headers.get('cache-control')]).toEqual([200, 'no-store']);
      expect(await answer.json()).toEqual({ version: VERSION, ip: '127.0.0.1', peer: '127.0.0.1' });
      for (const wrong of [undefined, 'made-up', reportTicket(new Sealer('x'.repeat(32))), new Sealer(SECRET).seal('access', { exp: Date.now() + 1000 })]) expect((await ask(wrong)).status).toBe(404);
      vi.setSystemTime(Date.now() + 60_000);
      expect((await ask(ticket)).status).toBe(200);
      vi.setSystemTime(Date.now() + 1);
      expect((await ask(ticket)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });
});
