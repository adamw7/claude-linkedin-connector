import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, onTestFinished } from 'vitest';
import { CLAUDE_REDIRECT_URIS, type RemoteConfig } from '../../src/config.js';
import { DEFAULT_SCOPES } from '../../src/linkedin/scopes.js';
import { ApiVersion } from '../../src/linkedin/versions.js';
import { createRemoteApp, type RemoteApp } from '../../src/remote/app.js';
import { API_BASE, FakeLinkedIn, OAUTH_BASE } from './fake-linkedin.js';
import { startServer } from './http.js';
import { authorizeUrl, Browser, connect, consentForm, destination, postJson, registerClient, type RemoteServer } from './oauth-client.js';

export const SECRET = 'test-secret-that-is-at-least-32-characters-long';

export interface Remote extends RemoteServer {
  linkedin: FakeLinkedIn;
  logs: Array<Record<string, unknown>>;
  /** Replaces the app behind the same URL with one using changed settings, like a redeploy. */
  restart: (changes: Partial<RemoteConfig>) => Promise<void>;
}

/** Starts the remote server for the test that calls it: it is closed when that ends. */
export async function startRemote(overrides: Partial<RemoteConfig> = {}, fetchClientMetadata?: (url: string) => Promise<string>): Promise<Remote> {
  const linkedin = new FakeLinkedIn();
  let remote: RemoteApp;
  const { url, close } = await startServer((req, res) => remote.app(req, res));
  const publicUrl = new URL(url);
  const config: RemoteConfig = {
    clientId: 'test-client',
    clientSecret: 'test-secret',
    scopes: DEFAULT_SCOPES,
    apiVersion: undefined,
    apiBaseUrl: API_BASE,
    oauthBaseUrl: OAUTH_BASE,
    publicUrl,
    host: '127.0.0.1',
    port: Number(publicUrl.port),
    secret: SECRET,
    previousSecret: undefined,
    allowedRedirectUris: [...CLAUDE_REDIRECT_URIS, 'loopback'],
    allowedMembers: ['*'],
    allowedHosts: undefined,
    trustProxy: false,
    oauthRateLimit: 0,
    mcpRateLimit: 0,
    shutdownTimeoutMs: 1000,
    keepAliveTimeoutMs: 5000,
    mediaMemoryBytes: 200 * 1024 * 1024,
    // The tests of approval turn it on.
    askApproval: false,
    language: undefined,
    ...overrides,
  };
  const logs: Array<Record<string, unknown>> = [];
  const create = (settings: RemoteConfig) =>
    createRemoteApp({
      config: settings,
      version: new ApiVersion('202609'),
      fetch: linkedin.fetch,
      allowPrivateNetwork: true,
      logger: (level, event, fields) => logs.push({ level, event, ...fields }),
      ...(fetchClientMetadata ? { fetchClientMetadata } : {}),
    });
  remote = create(config);
  onTestFinished(async () => {
    await remote.close();
    await close();
  });
  return {
    base: publicUrl.origin,
    mcpUrl: remote.mcpUrl,
    linkedin,
    logs,
    scopes: config.scopes,
    restart: async (changes) => {
      await remote.close();
      remote = create({ ...config, ...changes });
    },
  };
}

/** Submits the consent page's form, from a page of `origin`. */
export const submit = (remote: Remote, browser: Browser, form: Record<string, string>, origin = remote.base) =>
  browser.post(`${remote.base}/authorize`, form, origin);

/** Where LinkedIn sends the user back to once they approved the sign-in that `decided`, the answer to the consent form, led to. */
export const approvedCallback = (remote: Remote, decided: Response) =>
  `${remote.base}/oauth/callback?code=li-code&state=${destination(decided).searchParams.get('state')}`;

/** What an MCP client says it takes back. */
export const MCP_ACCEPT = 'application/json, text/event-stream';

/** What /mcp says about a request it turns down. */
export const rpcError = (message: string, code = -32600) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

export const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`;

/** Registers a public client and opens the consent page in `browser`; returns the page and its form, ready to approve. */
export async function openConsent(remote: Remote, browser: Browser, params: Record<string, string> = {}, metadata: Record<string, unknown> = {}) {
  const clientId = await registerClient(remote, metadata);
  const page = await browser.get(authorizeUrl(remote, { client_id: clientId, ...params }));
  expect(page.status).toBe(200);
  const html = await page.text();
  return { clientId, page, html, form: consentForm(html) };
}

export const accessToken = async (remote: Remote): Promise<string> => (await connect(remote)).bearer;

export const signedInTransport = async (remote: Remote) =>
  new StreamableHTTPClientTransport(remote.mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${await accessToken(remote)}` } } });

/** An MCP client that is signed in, until the test ends. */
export async function signedInClient(remote: Remote): Promise<Client> {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  onTestFinished(() => client.close());
  await client.connect(await signedInTransport(remote));
  return client;
}

/** A GET with a chosen Host header, which fetch() won't send. */
export function getWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request(url, { headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on('error', reject)
      .end();
  });
}

/** Sends a request to /mcp without an MCP client, for its answer as it comes over HTTP. */
export function mcp(remote: Remote, bearer: string, method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  return postJson(remote.mcpUrl, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${bearer}`, Accept: MCP_ACCEPT }, signal);
}
export const ping = (remote: Remote, bearer: string) => mcp(remote, bearer, 'ping');
export const profile = (remote: Remote, bearer: string) => mcp(remote, bearer, 'tools/call', { name: 'linkedin_get_profile', arguments: {} });

export const logged = (remote: Remote, event: string) => remote.logs.filter((entry) => entry.event === event);

/** What the server logged about the OAuth requests it refused, without the fields all of them have. */
export function refusals(remote: Remote): Array<Record<string, unknown>> {
  return logged(remote, 'oauth_refused').map(({ level: _level, event: _event, requestId: _requestId, ...rest }) => rest);
}
