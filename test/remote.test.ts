import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { connect as connectTo } from 'node:net';
import { text } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CLAUDE_REDIRECT_URIS, DEFAULT_SCOPES, loadRemoteConfig, type RemoteConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { FetchError } from '../src/net/safe-fetch.js';
import { createRemoteApp, type RemoteApp } from '../src/remote/app.js';
import { Sealer } from '../src/remote/crypto.js';
import { HOMEPAGE } from '../src/version.js';
import { API_BASE, FakeLinkedIn, fetchFailed, MEMBER, OAUTH_BASE } from './helpers/fake-linkedin.js';
import { dataUri, MP4, PDF, PNG, serve, startServer } from './helpers/http.js';
import { mp4Lasting } from './helpers/media.js';
import { HEIC } from './helpers/images.js';
import { approve, authorizeUrl, Browser, connect, consentForm, destination, jsonOf, obtainCode, pkce, postJson, REDIRECT, register, registerClient, type RemoteServer, token } from './helpers/oauth-client.js';
import { oauthProvider } from './helpers/oauth-provider.js';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

interface Remote extends RemoteServer {
  linkedin: FakeLinkedIn;
  logs: Array<Record<string, unknown>>;
  /** Replaces the app behind the same URL with one using changed settings, like a redeploy. */
  restart: (changes: Partial<RemoteConfig>) => Promise<void>;
}

/** Starts the remote server for the test that calls it: it is closed when that ends. */
async function startRemote(overrides: Partial<RemoteConfig> = {}, fetchClientMetadata?: (url: string) => Promise<string>): Promise<Remote> {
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
const submit = (remote: Remote, browser: Browser, form: Record<string, string>, origin = remote.base) =>
  browser.post(`${remote.base}/authorize`, form, origin);

/** Where LinkedIn sends the user back to once they approved the sign-in that `decided`, the answer to the consent form, led to. */
const approvedCallback = (remote: Remote, decided: Response) =>
  `${remote.base}/oauth/callback?code=li-code&state=${destination(decided).searchParams.get('state')}`;

/** What an MCP client says it takes back. */
const MCP_ACCEPT = 'application/json, text/event-stream';

/** What /mcp says about a request it turns down. */
const rpcError = (message: string, code = -32600) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`;

/** Registers a public client and opens the consent page in `browser`; returns the page and its form, ready to approve. */
async function openConsent(remote: Remote, browser: Browser, params: Record<string, string> = {}, metadata: Record<string, unknown> = {}) {
  const clientId = await registerClient(remote, metadata);
  const page = await browser.get(authorizeUrl(remote, { client_id: clientId, ...params }));
  expect(page.status).toBe(200);
  const html = await page.text();
  return { clientId, page, html, form: consentForm(html) };
}

const accessToken = async (remote: Remote): Promise<string> => (await connect(remote)).bearer;

const signedInTransport = async (remote: Remote) =>
  new StreamableHTTPClientTransport(remote.mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${await accessToken(remote)}` } } });

/** An MCP client that is signed in, until the test ends. */
async function signedInClient(remote: Remote): Promise<Client> {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  onTestFinished(() => client.close());
  await client.connect(await signedInTransport(remote));
  return client;
}

/** A GET with a chosen Host header, which fetch() won't send. */
function getWithHost(url: string, host: string): Promise<number> {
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
function mcp(remote: Remote, bearer: string, method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  return postJson(remote.mcpUrl, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${bearer}`, Accept: MCP_ACCEPT }, signal);
}
const ping = (remote: Remote, bearer: string) => mcp(remote, bearer, 'ping');
const profile = (remote: Remote, bearer: string) => mcp(remote, bearer, 'tools/call', { name: 'linkedin_get_profile', arguments: {} });

const logged = (remote: Remote, event: string) => remote.logs.filter((entry) => entry.event === event);

/** What the server logged about the OAuth requests it refused, without the fields all of them have. */
function refusals(remote: Remote): Array<Record<string, unknown>> {
  return logged(remote, 'oauth_refused').map(({ level: _level, event: _event, requestId: _requestId, ...rest }) => rest);
}

describe('remote connector end to end', () => {
  it('lets an MCP client discover, register, authorize and post', async () => {
    const remote = await startRemote();
    const { provider, saved } = oauthProvider(REDIRECT, 'Claude (test)');

    const first = new Client({ name: 'e2e', version: '1.0.0' });
    await expect(first.connect(new StreamableHTTPClientTransport(remote.mcpUrl, { authProvider: provider }))).rejects.toThrow(UnauthorizedError);
    expect(saved.client?.client_id).toBeDefined();
    const authorizationUrl = saved.authorizationUrl!;
    expect(authorizationUrl.searchParams.get('resource')).toBe(remote.mcpUrl.href);
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const landing = await approve(new Browser(), authorizationUrl.href);
    expect(landing.origin + landing.pathname).toBe(REDIRECT);
    expect(landing.searchParams.get('iss')).toBe(remote.base);
    const transport = new StreamableHTTPClientTransport(remote.mcpUrl, { authProvider: provider });
    await transport.finishAuth(landing.searchParams);
    expect(saved.tokens?.token_type).toBe('Bearer');
    expect(saved.tokens?.access_token).not.toContain('li-token');

    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'linkedin_get_profile',
      'linkedin_read_connections',
      'linkedin_preview_post',
      'linkedin_create_post',
      'linkedin_edit_post',
      'linkedin_delete_post',
      'linkedin_get_upload_link',
      'linkedin_auth_status',
    ]);

    const status = await client.callTool({ name: 'linkedin_auth_status', arguments: {} });
    expect(status.structuredContent).toMatchObject({ authenticated: true, source: 'connector', name: 'Ada Lovelace' });

    const steps: unknown[] = [];
    const post = await client.callTool(
      { name: 'linkedin_create_post', arguments: { text: 'Hello from Claude' } },
      { onprogress: ({ progress, message }) => steps.push([progress, message]) },
    );
    expect(steps).toEqual([[1, 'Checking the post'], [2, 'Publishing the post']]);
    expect(post.isError).not.toBe(true);
    expect(post.structuredContent).toMatchObject({ author: 'urn:li:person:abc123' });
    const sent = remote.linkedin.find('POST', '/rest/posts')[0]!;
    expect(sent.headers.get('authorization')).toBe('Bearer li-token');
    // The member was resolved during sign-in, so no userinfo call was needed when posting.
    expect(remote.linkedin.find('GET', '/v2/userinfo')).toHaveLength(1);
    // A failure is logged by its kind: its message would quote the arguments, here an image URL's signature.
    const failed = await client.callTool({
      name: 'linkedin_create_post',
      arguments: { text: 'Hello with a picture', images: [{ source: 'http://127.0.0.1:1/photo.png?X-Amz-Signature=signed-url-secret' }] },
    });
    expect(failed.isError).toBe(true);
    // A post LinkedIn may have published anyway is logged with what LinkedIn answered.
    remote.linkedin.on('POST /rest/posts', () => Response.json({ message: 'Gateway Timeout' }, { status: 504, headers: { 'x-li-uuid': 'li-504' } }));
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Hello once more' } })).isError).toBe(true);
    await client.close();

    expect(remote.logs).toContainEqual(expect.objectContaining({ level: 'info', event: 'member_authorized', member: 'abc123', requestId: expect.any(String) }));
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ level: 'info', event: 'tool_call', tool: 'linkedin_create_post', ok: true, member: 'abc123' }),
    );
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'tool_call', tool: 'linkedin_create_post', ok: false, member: 'abc123', error: 'FetchError: ECONNREFUSED' }),
    );
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ event: 'tool_call', tool: 'linkedin_create_post', ok: false, error: 'UnconfirmedError: LinkedInApiError: HTTP 504', linkedinRequestId: 'li-504' }),
    );
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', method: 'GET', path: '/oauth/callback', status: 302 }));
    // Each tool call can be matched with the request that carried it.
    const call = remote.logs.find((entry) => entry.event === 'tool_call' && entry.tool === 'linkedin_create_post')!;
    expect(call.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', method: 'POST', path: '/mcp', requestId: call.requestId }));
    // Neither tokens, codes nor post text reach the logs.
    const everything = JSON.stringify(remote.logs);
    for (const secret of ['li-token', 'li-code', saved.tokens!.access_token, 'Hello from Claude', 'Hello with a picture', 'Hello once more', 'signed-url-secret']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('works with a Client ID Metadata Document instead of registration', async () => {
    const clientId = 'https://client.example/oauth/metadata.json';
    const remote = await startRemote({}, async (url) => {
      expect(url).toBe(clientId);
      return JSON.stringify({ client_id: clientId, client_name: 'Metadata Client', redirect_uris: [REDIRECT] });
    });
    const { verifier, challenge } = pkce();
    const browser = new Browser();
    const url = authorizeUrl(remote, { client_id: clientId, code_challenge: challenge });
    const consent = await (await browser.get(url)).text();
    expect(consent).toContain('Connect LinkedIn to Metadata Client');
    expect(consent).toContain('client.example');
    expect(consent).toContain('localhost');
    const landing = await approve(new Browser(), url);
    const result = await token(remote, {
      grant_type: 'authorization_code',
      code: landing.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ token_type: 'Bearer', expires_in: expect.any(Number) });
  });
});

describe('remote connector discovery', () => {
  it('challenges unauthenticated MCP requests with the resource metadata URL', async () => {
    const remote = await startRemote();
    const response = await postJson(remote.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Accept: MCP_ACCEPT });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${remote.base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('answers CORS preflights for browser-based clients', async () => {
    const remote = await startRemote();
    const response = await fetch(remote.mcpUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://inspector.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type, mcp-protocol-version' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization');
    expect(response.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
  });

  it('answers CORS preflights to the token and registration endpoints', async () => {
    const remote = await startRemote();
    for (const path of ['/token', '/register']) {
      const response = await fetch(`${remote.base}${path}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://inspector.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(response.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type, MCP-Protocol-Version');
    }
  });

  it('rejects forged tokens', async () => {
    const remote = await startRemote();
    const response = await postJson(remote.mcpUrl, {}, { Authorization: 'Bearer forged' });
    expect(response.status).toBe(401);
  });

  it('rejects tokens issued by another deployment, even one sharing SERVER_SECRET', async () => {
    const [first, second] = await Promise.all([startRemote(), startRemote()]);
    const bearer = await accessToken(first);
    expect((await ping(first, bearer)).status).toBe(200);
    expect((await ping(second, bearer)).status).toBe(401);
  });

  it('serves protected resource and authorization server metadata', async () => {
    const remote = await startRemote();
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const response = await fetch(`${remote.base}${path}`);
      expect(response.headers.get('access-control-allow-origin'), path).toBe('*');
      expect(await response.json()).toMatchObject({ resource: remote.mcpUrl.href, authorization_servers: [remote.base], resource_name: 'LinkedIn' });
    }
    // Clients choose how to connect by what this says, so it has to be right in full.
    expect(await (await fetch(`${remote.base}/.well-known/oauth-authorization-server`)).json()).toEqual({
      issuer: remote.base,
      authorization_endpoint: `${remote.base}/authorize`,
      token_endpoint: `${remote.base}/token`,
      registration_endpoint: `${remote.base}/register`,
      revocation_endpoint: `${remote.base}/revoke`,
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: HOMEPAGE,
    });
  });

  it('serves a landing page and health check', async () => {
    const remote = await startRemote();
    expect(await (await fetch(remote.base)).text()).toContain(remote.mcpUrl.href);
    expect(await (await fetch(`${remote.base}/healthz`)).json()).toEqual({ status: 'ok' });
  });

  it('shows the landing page to people who open the MCP address in a browser, and only to them', async () => {
    const remote = await startRemote();
    const get = (accept: string) => fetch(remote.mcpUrl, { headers: { Accept: accept } });
    const page = await get('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(await (await fetch(remote.base)).text());
    // MCP clients ask for these, and learn from the 401 where to sign in.
    for (const accept of ['text/event-stream', 'application/json, text/event-stream', '*/*']) {
      const response = await get(accept);
      expect(response.status, accept).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    }
  });

  it('answers health checks whatever the Host header, which every other endpoint checks', async () => {
    const remote = await startRemote({ allowedHosts: ['linkedin-mcp.example.com'] });
    // Kubernetes probes and load balancers send the container's address.
    expect(await getWithHost(`${remote.base}/healthz`, '10.0.0.7:3000')).toBe(200);
    expect(await getWithHost(`${remote.base}/`, '10.0.0.7:3000')).toBe(403);
    expect(await getWithHost(`${remote.base}/.well-known/oauth-authorization-server`, 'evil.example')).toBe(403);
    expect(await getWithHost(`${remote.base}/`, 'linkedin-mcp.example.com')).toBe(200);
    // The operator sees which name to allow, or to have the proxy pass on.
    const refused = (host: string) => ({ level: 'warn', event: 'host_refused', host, requestId: expect.any(String) });
    expect(logged(remote, 'host_refused')).toEqual([refused('10.0.0.7:3000'), refused('evil.example')]);
    expect(await getWithHost(`${remote.base}/`, 'x'.repeat(300))).toBe(403);
    expect(logged(remote, 'host_refused')[2]).toEqual(refused('x'.repeat(255)));
    // HTTP/1.0 has requests without one.
    const socket = connectTo(Number(new URL(remote.base).port), '127.0.0.1');
    socket.end('GET / HTTP/1.0\r\n\r\n');
    expect(await text(socket)).toMatch(/^HTTP\/1\.1 403 /);
    expect(logged(remote, 'host_refused')[3]).toEqual({ ...refused(''), host: undefined });
    expect(logged(remote, 'unhandled_error')).toEqual([]);
  });

  it('on a loopback address, answers only to local names and its public one, so a website cannot reach it by DNS rebinding', async () => {
    const remote = await startRemote({ publicUrl: new URL('https://tunnel.example') });
    expect(await getWithHost(`${remote.base}/`, 'evil.example')).toBe(403);
    for (const host of ['tunnel.example', 'localhost:3000', '127.0.0.1:3000', '[::1]:3000']) {
      expect(await getWithHost(`${remote.base}/`, host), host).toBe(200);
    }
  });

  it('behind a proxy, answers to any name unless LINKEDIN_ALLOWED_HOSTS lists some', async () => {
    const remote = await startRemote({ host: '0.0.0.0' });
    expect(await getWithHost(`${remote.base}/`, 'internal-name.example')).toBe(200);
  });

  it('does not say what it runs on', async () => {
    const remote = await startRemote();
    expect((await fetch(remote.base)).headers.has('x-powered-by')).toBe(false);
  });

  it('tags responses and logs with a request ID, keeping a proxy\'s if it looks like one', async () => {
    const remote = await startRemote();
    const generated = (await fetch(remote.base)).headers.get('x-request-id');
    expect(generated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect((await fetch(remote.base, { headers: { 'X-Request-Id': 'lb-1:a7f.3' } })).headers.get('x-request-id')).toBe('lb-1:a7f.3');
    for (const unsuitable of ['has spaces', '<script>', 'x'.repeat(129)]) {
      const id = (await fetch(remote.base, { headers: { 'X-Request-Id': unsuitable } })).headers.get('x-request-id');
      expect(id, unsuitable).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect((await fetch(`${remote.base}/healthz`)).headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    await expect.poll(() => logged(remote, 'http_request')).toHaveLength(5);
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', path: '/', requestId: generated }));
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', path: '/', requestId: 'lb-1:a7f.3' }));
  });

  it('reports oversized and malformed bodies as JSON, not an HTML stack trace', async () => {
    const remote = await startRemote();
    const post = (path: string, body: string) =>
      fetch(`${remote.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

    const huge = JSON.stringify({ data: 'x'.repeat(31 * 1024 * 1024) });
    // Bodies are only read once the caller has authenticated.
    expect((await post('/mcp', huge)).status).toBe(401);

    const tooLarge = await fetch(remote.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(remote)}`, 'Content-Type': 'application/json' },
      body: huge,
    });
    expect(await jsonOf(tooLarge)).toEqual({
      status: 413,
      body: rpcError('The request is larger than 30 MB. Pass large images, documents or videos as an http(s) URL instead of a data: URI.'),
    });

    const tooLargeRegistration = await post('/register', JSON.stringify({ redirect_uris: [REDIRECT], padding: 'x'.repeat(100 * 1024) }));
    expect(await jsonOf(tooLargeRegistration)).toEqual({ status: 413, body: { error: 'invalid_request', error_description: 'The request body is too large.' } });
    const malformed = await post('/register', '{bad');
    expect(await jsonOf(malformed)).toEqual({ status: 400, body: { error: 'invalid_request', error_description: 'The request body is not valid JSON.' } });
  });

  it('answers other unreadable bodies with a generic JSON error', async () => {
    const remote = await startRemote();
    const response = await fetch(`${remote.base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=latin1' }, body: '{}' });
    expect(await jsonOf(response)).toEqual({ status: 415, body: { error: 'invalid_request', error_description: 'The request could not be processed.' } });
    expect(remote.logs.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  it('takes tool calls that carry images, far larger than the bodies Express accepts by default', async () => {
    const remote = await startRemote();
    const response = await mcp(remote, await accessToken(remote), 'ping', { _meta: { padding: 'x'.repeat(5 * 1024 * 1024) } });
    expect(response.status).toBe(200);
  });

  it.each([undefined, 200, 600])('answers an unexpected error (status %s) with a plain 500, and logs what went wrong', async (status) => {
    const boom = Object.assign(new Error('secret detail'), { status });
    const remote = await startRemote({}, () => {
      throw boom;
    });
    const response = await fetch(authorizeUrl(remote, { client_id: 'https://client.example/doc.json', state: 'private-state' }));
    expect(await jsonOf(response)).toEqual({ status: 500, body: { error: 'server_error', error_description: 'Internal server error.' } });
    const requestId = response.headers.get('x-request-id');
    expect(remote.logs).toContainEqual({ level: 'error', event: 'unhandled_error', method: 'GET', path: '/authorize', requestId, error: boom });
    await expect.poll(() => remote.logs).toContainEqual(expect.objectContaining({ level: 'error', event: 'http_request', path: '/authorize', status: 500 }));
    expect(JSON.stringify(remote.logs)).not.toContain('private-state');
  });

  it('takes only small bodies that do not say how large they are, in chunks or compressed', async () => {
    const remote = await startRemote();
    const Authorization = `Bearer ${await accessToken(remote)}`;
    const padded = (bytes: number) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: { padding: 'x'.repeat(bytes) } } });
    const chunked = (body: string) => ({ body: new Blob([body]).stream(), duplex: 'half' });
    const compressed = (body: string) => ({ body: gzipSync(body), headers: { 'Content-Encoding': 'gzip' } });
    for (const sent of [chunked, compressed]) {
      const post = (bytes: number) => {
        const { body, headers, ...init } = { headers: {}, ...sent(padded(bytes)) };
        return fetch(remote.mcpUrl, {
          method: 'POST',
          headers: { Authorization, 'Content-Type': 'application/json', Accept: MCP_ACCEPT, ...headers },
          body,
          ...init,
        } as RequestInit);
      };
      expect((await post(200 * 1024)).status).toBe(200);
      expect(await jsonOf(await post(256 * 1024))).toEqual({
        status: 413,
        body: rpcError(
          'Requests larger than 256 KB must say how large they are: send them uncompressed and with a Content-Length header. ' +
            'Or pass large images, documents or videos as an http(s) URL instead of a data: URI.',
        ),
      });
    }
  });

  /** Has the server work on a request of 16 MB from `bearer` until `answer` is called; `post` sends another. */
  async function largeUnderWay(remote: Remote, bearer: string) {
    const post = (from: string) =>
      mcp(remote, from, 'tools/call', { name: 'linkedin_get_profile', arguments: {}, _meta: { padding: 'x'.repeat(16 * 1024 * 1024) } });
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      remote.linkedin.on('/', async () => {
        resolve();
        await new Promise<void>((go) => (answer = go));
        return undefined;
      });
    });
    const first = post(bearer);
    await asked;
    return { first, post, answer: () => answer() };
  }

  it('takes 30 MB of large requests at a time from one account', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    const { first, post, answer } = await largeUnderWay(remote, bearer);
    expect(await jsonOf(await post(bearer))).toEqual({
      status: 429,
      body: rpcError('You have too many large requests under way. Try again once they are done, or pass large images, documents or videos as an http(s) URL instead of a data: URI.'),
    });
    // Others are served as ever.
    expect((await ping(remote, bearer)).status).toBe(200);
    answer();
    expect((await first).status).toBe(200);
  });

  it('has the large requests of other accounts wait, for 20 seconds at most', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    let sub: string | undefined = 'someone-else';
    remote.linkedin.on('/v2/userinfo', () => (sub ? Response.json({ ...MEMBER, sub }) : undefined));
    const other = await accessToken(remote);
    sub = undefined;
    const { first, post, answer } = await largeUnderWay(remote, bearer);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const second = post(other);
      const wait = () => timers.mock.calls.find(([, ms]) => ms === 20_000);
      await vi.waitFor(() => expect(wait()).toBeDefined());
      // The time is up.
      wait()![0]();
      expect(await jsonOf(await second)).toEqual({
        status: 503,
        body: rpcError('The connector is busy with other images, documents and videos. Nothing was published: try again in a minute.', -32603),
      });
    } finally {
      timers.mockRestore();
      answer();
    }
    expect((await first).status).toBe(200);
  });

  it.each<[string, Record<string, string>, unknown, number, string]>([
    ['that is not JSON-RPC', {}, { jsonrpc: '2.0', id: 1 }, 400, 'not a valid JSON-RPC message'],
    ['for a protocol version it does not support', { 'MCP-Protocol-Version': '1999-01-01' }, { jsonrpc: '2.0', id: 1, method: 'ping' }, 400, 'Unsupported protocol version'],
    ['that cannot take a stream back', { Accept: 'application/json' }, { jsonrpc: '2.0', id: 1, method: 'ping' }, 406, 'Not Acceptable'],
  ])('logs an MCP request %s, once', async (_, headers, body, status, message) => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    expect((await ping(remote, bearer)).status).toBe(200);
    const response = await postJson(remote.mcpUrl, body, { Authorization: `Bearer ${bearer}`, Accept: MCP_ACCEPT, ...headers });
    expect(response.status).toBe(status);
    expect(logged(remote, 'mcp_error')).toEqual([
      { level: 'warn', event: 'mcp_error', requestId: response.headers.get('x-request-id'), error: expect.objectContaining({ message: expect.stringContaining(message) }) },
    ]);
  });

  it('refuses compressed bodies on the endpoints anyone can call before signing in', async () => {
    const remote = await startRemote();
    const post = (path: string, type: string, body: string) =>
      fetch(`${remote.base}${path}`, { method: 'POST', headers: { 'Content-Type': type, 'Content-Encoding': 'gzip' }, body: gzipSync(body) });
    const refused = { status: 415, body: { error: 'invalid_request', error_description: 'This Content-Encoding is not supported here. Send the request body uncompressed.' } };
    expect(await jsonOf(await post('/register', 'application/json', JSON.stringify({ redirect_uris: [REDIRECT] })))).toEqual(refused);
    for (const path of ['/token', '/authorize']) {
      expect(await jsonOf(await post(path, 'application/x-www-form-urlencoded', 'grant_type=authorization_code'))).toEqual(refused);
    }
  });
});

describe('SERVER_SECRET rotation', () => {
  const OLD = 'old-secret-that-is-at-least-32-characters';
  const NEW = 'new-secret-that-is-at-least-32-characters';

  it('keeps connections and registrations working while the previous secret is listed', async () => {
    const remote = await startRemote({ secret: OLD });
    const before = await accessToken(remote);
    const clientId = await registerClient(remote);
    const consent = () => new Browser().get(authorizeUrl(remote, { client_id: clientId }));

    await remote.restart({ secret: NEW, previousSecret: OLD });
    expect((await ping(remote, before)).status).toBe(200);
    expect((await consent()).status).toBe(200);
    const after = await accessToken(remote);

    // Dropping the previous secret ends what was issued with it, but not what came after the rotation.
    await remote.restart({ secret: NEW });
    expect((await ping(remote, before)).status).toBe(401);
    expect((await consent()).status).toBe(400);
    expect((await ping(remote, after)).status).toBe(200);
  });
});

describe('dynamic client registration', () => {
  it('registers Claude and loopback clients', async () => {
    const remote = await startRemote();
    const claude = await register(remote, { client_name: 'Claude', redirect_uris: [CLAUDE_REDIRECT_URIS[0]] });
    expect(claude.status).toBe(201);
    expect(claude.body).toMatchObject({ token_endpoint_auth_method: 'client_secret_basic', grant_types: ['authorization_code', 'refresh_token'], client_secret: expect.any(String) });
    const local = await register(remote, { redirect_uris: ['http://127.0.0.1:5555/cb'], token_endpoint_auth_method: 'none' });
    expect(local.status).toBe(201);
    expect(local.body.client_secret).toBeUndefined();
  });

  it.each([
    [{ redirect_uris: ['https://evil.example/callback'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: ['http://evil.example/callback'] }, 'invalid_redirect_uri'],
    [{ redirect_uris: [] }, 'invalid_redirect_uri'],
    [{ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' }, 'invalid_client_metadata'],
    [{ redirect_uris: [REDIRECT], grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
  ])('rejects %j', async (metadata, error) => {
    const remote = await startRemote();
    const result = await register(remote, metadata);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe(error);
  });

  it('keeps registrations, which can hold a client secret, out of caches', async () => {
    const remote = await startRemote();
    for (const redirect of [REDIRECT, 'https://evil.example/callback']) {
      const response = await postJson(`${remote.base}/register`, { redirect_uris: [redirect] });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('honours a custom redirect allowlist', async () => {
    const remote = await startRemote({ allowedRedirectUris: ['https://app.example/oauth/*'] });
    expect((await register(remote, { redirect_uris: ['https://app.example/oauth/callback'] })).status).toBe(201);
    expect((await register(remote, { redirect_uris: [REDIRECT] })).status).toBe(400);
    expect((await register(remote, { redirect_uris: ['https://app.example/oauth/../evil'] })).status).toBe(400);
    // By code alone: the description quotes the address.
    expect(refusals(remote)).toEqual(Array(2).fill({ path: '/register', error: 'invalid_redirect_uri' }));
  });
});

describe('authorization endpoint', () => {
  const PKCE_REQUIRED = 'PKCE with code_challenge_method=S256 is required.';

  it('shows an error page instead of redirecting for unknown clients or redirect URIs', async () => {
    const remote = await startRemote();
    const clientId = await registerClient(remote);
    for (const params of [
      { client_id: 'made-up' },
      { client_id: clientId, redirect_uri: 'https://evil.example/cb' },
      { client_id: `${clientId}x` },
    ]) {
      const response = await fetch(authorizeUrl(remote, params), { redirect: 'manual' });
      expect(response.status).toBe(400);
      const html = await response.text();
      expect(html).toContain('<h1>Unknown application</h1>');
      expect(html).toContain('<svg class="outcome problem"');
    }
    const unknown = { path: '/authorize', error: 'invalid_client', reason: 'The client is unknown, or none of its redirect addresses are allowed.' };
    expect(refusals(remote)).toEqual([
      unknown,
      { path: '/authorize', error: 'invalid_redirect_uri', reason: 'The redirect address is not one the client registered.', clientId },
      unknown,
    ]);
    expect(JSON.stringify(remote.logs)).not.toMatch(/evil\.example|made-up/);
  });

  it("logs why a client's metadata document couldn't be fetched, which the client isn't told", async () => {
    const remote = await startRemote({}, async () => {
      throw new FetchError("Fetching https://client.example/doc.json failed: there is no site at client.example, or it can't be looked up now.", 'ENOTFOUND');
    });
    // The document is needed to open the consent page and to authenticate at /token.
    const opened = await fetch(authorizeUrl(remote, { client_id: 'https://client.example/doc.json' }));
    expect(await opened.text()).toContain('<h1>Unknown application</h1>');
    expect((await token(remote, { grant_type: 'authorization_code', client_id: 'https://client.example/other.json' })).body.error).toBe('invalid_client');
    const failure = { level: 'warn', event: 'client_metadata_failed', requestId: expect.any(String), error: 'FetchError: ENOTFOUND' };
    expect(logged(remote, 'client_metadata_failed')).toEqual([{ ...failure, requestId: opened.headers.get('x-request-id') }, failure]);
    expect(refusals(remote)).toHaveLength(2);
    // Anyone can send an address.
    expect(JSON.stringify(remote.logs)).not.toContain('client.example');
  });

  it('shows an error page for a request without client_id or redirect_uri', async () => {
    const remote = await startRemote();
    const clientId = await registerClient(remote);
    for (const params of [{}, { client_id: clientId, redirect_uri: undefined }, { client_id: '' }]) {
      const response = await fetch(authorizeUrl(remote, params), { redirect: 'manual' });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('The authorization request is missing client_id or redirect_uri.');
    }
    expect(refusals(remote)).toEqual(Array(3).fill({ path: '/authorize', error: 'invalid_request', reason: 'client_id or redirect_uri is missing.' }));
  });

  it('shows the address to add to Claude on its home page', async () => {
    const remote = await startRemote();
    const response = await fetch(`${remote.base}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`<p><code class="address">${remote.base}/mcp</code></p>`);
    expect(html).not.toContain('<svg');
  });

  it('lists what connecting allows, including comments and Pages when they are turned on', async () => {
    const consent = async (scopes: string[]) => {
      const remote = await startRemote({ scopes });
      const { html } = await openConsent(remote, new Browser());
      return [...html.matchAll(/<li>([^<]*)<\/li>/g)].map((match) => match[1]);
    };
    const basics = ['See your name, email address and profile photo', 'Publish posts on your behalf, and edit or delete them'];
    expect(await consent(DEFAULT_SCOPES)).toEqual(basics);
    expect(await consent([...DEFAULT_SCOPES, 'w_member_social_feed', 'w_organization_social', 'r_member_postAnalytics', 'rw_organization_admin', 'r_organization_social'])).toEqual([
      ...basics,
      'Comment on and react to posts on your behalf, and take that back',
      'Turn comments on your posts off, which deletes them, and on again',
      'Post, comment and react as LinkedIn Pages you administer, and turn comments on their posts off, which deletes them, and on again',
      'See how your posts did',
      'See which LinkedIn Pages you have a role on, how the posts of those you administer did, and how many follow them',
      'Read the posts of LinkedIn Pages you administer, and the comments on them',
    ]);
  });

  it('shows a client name as text, whatever it holds, as anyone can register one', async () => {
    const remote = await startRemote();
    const { html } = await openConsent(remote, new Browser(), {}, { client_name: '<img src=x onerror=alert(1)>"&' });
    expect(html).not.toContain('<img');
    const name = '&#60;img src=x onerror=alert(1)&#62;&#34;&#38;';
    expect(html).toContain(`<title>Connect LinkedIn to ${name}</title>`);
    expect(html).toContain(`<h1>Connect LinkedIn to ${name}</h1>`);
    expect(html).toContain(`<strong>${name}</strong> wants to use your LinkedIn account`);
  });

  it('names an application that gave no name by its host, if it has one', async () => {
    const remote = await startRemote();
    expect((await openConsent(remote, new Browser())).html).toContain('<h1>Connect LinkedIn to An application</h1>');
    const clientId = 'https://client.example/oauth/metadata.json';
    const documented = await startRemote({}, async () => JSON.stringify({ client_id: clientId, redirect_uris: [REDIRECT] }));
    const { html } = await openConsent(documented, new Browser(), { client_id: clientId });
    expect(html).toContain('<strong>client.example</strong> wants to use your LinkedIn account');
  });

  it('warns about applications on the user’s own computer, which anything running there could have started', async () => {
    const remote = await startRemote();
    const warning = '<p class="warning">This application receives the result on your own computer (localhost).';
    expect((await openConsent(remote, new Browser())).html).toContain(warning);
    const [claude] = CLAUDE_REDIRECT_URIS;
    const { html } = await openConsent(remote, new Browser(), { redirect_uri: claude! }, { redirect_uris: [claude] });
    expect(html).toContain(`then send you back to <strong>${new URL(claude!).host}</strong>.`);
    expect(html).not.toContain('class="warning"');
  });

  it('keeps other sites from framing the consent page, where a click connects the account, and runs no scripts', async () => {
    const remote = await startRemote();
    const { page } = await openConsent(remote, new Browser());
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('cache-control')).toBe('no-store');
  });

  it('lets a client use any of the redirect addresses it registered', async () => {
    const remote = await startRemote();
    const other = 'http://localhost:7777/other';
    for (const redirect_uri of [REDIRECT, other]) {
      const { html } = await openConsent(remote, new Browser(), { redirect_uri }, { redirect_uris: [REDIRECT, other] });
      expect(html).toContain('Continue to LinkedIn');
    }
  });

  it('takes other spellings of its own address as the resource', async () => {
    const remote = await startRemote();
    for (const resource of [`${remote.mcpUrl.href}/`, `${remote.mcpUrl.href}#fragment`, remote.mcpUrl.href.replace('http:', 'HTTP:'), '']) {
      expect((await openConsent(remote, new Browser(), { resource })).html, resource).toContain('Continue to LinkedIn');
    }
  });

  it('over plain http, sets cookies a browser will take, and removes each once it is used', async () => {
    const remote = await startRemote();
    const browser = new Browser();
    const { page, form } = await openConsent(remote, browser);
    expect(page.headers.getSetCookie()).toEqual([expect.stringMatching(/^csrf=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Strict$/)]);
    const decided = await submit(remote, browser, form);
    expect(decided.headers.getSetCookie()).toEqual([
      'csrf=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly',
      expect.stringMatching(/^auth=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax$/),
    ]);
    const callback = approvedCallback(remote, decided);
    const back = await browser.get(callback);
    expect(back.status).toBe(302);
    expect(back.headers.getSetCookie()).toEqual(['auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly']);
    // Neither step can be taken again.
    expect((await submit(remote, browser, form)).status).toBe(400);
    expect((await browser.get(callback)).status).toBe(400);
  });

  it('keeps the addresses it redirects to, which carry codes and state, out of caches', async () => {
    const remote = await startRemote();
    const browser = new Browser();
    const { form } = await openConsent(remote, browser);
    const decided = await submit(remote, browser, form);
    expect(decided.headers.get('cache-control')).toBe('no-store');
    expect((await browser.get(approvedCallback(remote, decided))).headers.get('cache-control')).toBe('no-store');
  });

  it('over https, uses __Host- cookies, which only this host can set, and marks them Secure', async () => {
    const remote = await startRemote({ publicUrl: new URL('https://linkedin-mcp.example.com') });
    const browser = new Browser();
    const { page, form } = await openConsent(remote, browser);
    expect(page.headers.get('set-cookie')).toMatch(/^__Host-csrf=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; Secure; SameSite=Strict$/);

    // The same value under the unprefixed name, as a sibling subdomain could set it, doesn't count.
    const planted = new Browser();
    planted.cookies.set('csrf', browser.cookies.get('__Host-csrf')!);
    expect((await planted.post(`${remote.base}/authorize`, form)).status).toBe(400);

    const decided = await submit(remote, browser, form, 'https://linkedin-mcp.example.com');
    expect(decided.status).toBe(302);
    expect(decided.headers.getSetCookie()).toEqual([
      // Browsers ignore a removal of a __Host- cookie that isn't Secure or has another path.
      '__Host-csrf=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure',
      expect.stringMatching(/^__Host-auth=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$/),
    ]);
    const back = await browser.get(approvedCallback(remote, decided));
    expect(back.status).toBe(302);
    expect(destination(back).searchParams.get('code')).toBeTruthy();
  });

  it('accepts any port for loopback redirect URIs', async () => {
    const remote = await startRemote();
    const response = await fetch(authorizeUrl(remote, { client_id: await registerClient(remote), redirect_uri: 'http://localhost:9999/callback' }));
    expect(response.status).toBe(200);
  });

  it.each([
    [{ code_challenge_method: 'plain' }, 'invalid_request', PKCE_REQUIRED],
    [{ code_challenge: undefined }, 'invalid_request', PKCE_REQUIRED],
    [{ code_challenge: 'x'.repeat(42) }, 'invalid_request', PKCE_REQUIRED],
    [{ code_challenge: 'x'.repeat(44) }, 'invalid_request', PKCE_REQUIRED],
    [{ code_challenge: `${'x'.repeat(42)}=` }, 'invalid_request', PKCE_REQUIRED],
    [{ response_type: 'token' }, 'unsupported_response_type', 'Only response_type=code is supported.'],
    [{ resource: 'https://other.example/mcp' }, 'invalid_target', 'This server only issues tokens for <resource>.'],
    [{ resource: 'not a URL' }, 'invalid_target', 'This server only issues tokens for <resource>.'],
  ])('redirects protocol errors back to the client: %j', async (override, error, description) => {
    const remote = await startRemote();
    const clientId = await registerClient(remote);
    const response = await fetch(authorizeUrl(remote, { client_id: clientId, state: 's1', ...override }), { redirect: 'manual' });
    expect(response.status).toBe(302);
    const location = destination(response);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    const reason = description.replace('<resource>', remote.mcpUrl.href);
    expect(Object.fromEntries(location.searchParams)).toEqual({ error, error_description: reason, state: 's1', iss: remote.base });
    expect(refusals(remote)).toEqual([{ path: '/authorize', error, reason, clientId }]);
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'oauth_refused', level: 'warn', requestId: response.headers.get('x-request-id') }));
  });

  it('protects the consent form against cross-site submission', async () => {
    const remote = await startRemote();
    const browser = new Browser();
    const { form } = await openConsent(remote, browser);
    // An attacker's page can replay the form fields, but not the victim's SameSite cookie.
    const attacker = await submit(remote, new Browser(), form);
    expect(attacker.status).toBe(400);
    expect(await attacker.text()).toContain('<h1>This page has expired</h1><p>Go back to Claude and start connecting LinkedIn again.</p>');
    const crossOrigin = await submit(remote, browser, form, 'https://evil.example');
    expect(crossOrigin.status).toBe(400);
    expect(refusals(remote)).toEqual(
      Array(2).fill({ path: '/authorize', error: 'invalid_request', reason: 'The consent page expired or was not opened in this browser.' }),
    );
  });

  it('takes an approval only for the page it was given on', async () => {
    const remote = await startRemote();
    const theirs = await openConsent(remote, new Browser());
    const browser = new Browser();
    const { form } = await openConsent(remote, browser);
    const csrf = browser.cookies.get('csrf')!;
    const { consent: _consent, ...withoutConsent } = form;
    const { csrf: _csrf, ...withoutToken } = form;
    for (const [label, wrong] of Object.entries({
      'the consent of another page': { ...form, consent: theirs.form.consent },
      'a tampered consent': { ...form, consent: `x${form.consent}` },
      'no consent': withoutConsent,
      'the CSRF token of another page': { ...form, csrf: theirs.form.csrf },
      'no CSRF token': withoutToken,
    })) {
      browser.cookies.set('csrf', csrf);
      expect((await submit(remote, browser, wrong)).status, label).toBe(400);
    }
    browser.cookies.set('csrf', csrf);
    expect((await submit(remote, browser, form)).status).toBe(302);
  });

  it('re-checks the client when the consent is approved', async () => {
    const allowedRedirectUris = [...CLAUDE_REDIRECT_URIS, 'loopback'];
    const remote = await startRemote({ allowedRedirectUris });
    const browser = new Browser();
    const { clientId, form } = await openConsent(remote, browser);
    // The operator stops allowing loopback redirects while the consent page is open.
    allowedRedirectUris.splice(allowedRedirectUris.indexOf('loopback'), 1);
    const response = await submit(remote, browser, form);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('no longer allowed to connect');
    expect(refusals(remote)).toEqual([{ path: '/authorize', error: 'invalid_client', reason: 'The client is no longer allowed.', clientId }]);
  });

  it('accepts an approval sent with an opaque Origin, since the CSRF cookie is what protects it', async () => {
    const remote = await startRemote();
    const browser = new Browser();
    const { form } = await openConsent(remote, browser);
    expect((await submit(remote, browser, form, 'null')).status).toBe(302);
  });

  it('reports a declined consent or LinkedIn sign-in to the client', async () => {
    const remote = await startRemote();
    const clientId = await registerClient(remote);
    const params = { client_id: clientId, state: 'abc' };
    const declined = await approve(new Browser(), authorizeUrl(remote, params), { decision: 'deny' });
    expect(Object.fromEntries(declined.searchParams)).toEqual({ error: 'access_denied', error_description: 'You declined access.', state: 'abc', iss: remote.base });
    const cancelled = await approve(new Browser(), authorizeUrl(remote, params), { linkedInQuery: { error: 'user_cancelled_authorize' } });
    expect(Object.fromEntries(cancelled.searchParams)).toMatchObject({ error: 'access_denied', error_description: 'LinkedIn sign-in was cancelled.', state: 'abc' });
    const described = await approve(new Browser(), authorizeUrl(remote, params), {
      linkedInQuery: { error: 'user_cancelled_login', error_description: 'The user &quot;cancelled&quot; LinkedIn login' },
    });
    expect(described.searchParams.get('error_description')).toBe('The user "cancelled" LinkedIn login');
    for (const error of ['server_error', 'x'.repeat(64), 'x'.repeat(65), 'a private note']) {
      const failed = await approve(new Browser(), authorizeUrl(remote, params), { linkedInQuery: { error, error_description: 'Something private' } });
      expect(failed.searchParams.get('error_description')).toBe('Something private');
    }
    // Only a cancelled one is nothing to look into. What doesn't look like a code isn't logged, nor is the description.
    const failure = (level: string, error: string) => ({ level, event: 'linkedin_sign_in_failed', clientId, requestId: expect.any(String), error });
    expect(logged(remote, 'linkedin_sign_in_failed')).toEqual([
      failure('info', 'user_cancelled_authorize'),
      failure('info', 'user_cancelled_login'),
      failure('warn', 'server_error'),
      failure('warn', 'x'.repeat(64)),
      failure('warn', 'unknown'),
      failure('warn', 'unknown'),
    ]);
    expect(JSON.stringify(remote.logs)).not.toContain('private');
    remote.linkedin.on('/oauth/v2/accessToken', () =>
      Response.json({ error: 'invalid_grant', error_description: 'Unable to retrieve access token' }, { status: 400, headers: { 'x-li-uuid': 'li-400' } }),
    );
    const badCode = await approve(new Browser(), authorizeUrl(remote, params), { linkedInQuery: { code: 'wrong' } });
    expect(badCode.searchParams.get('error')).toBe('server_error');
    expect(badCode.searchParams.get('error_description')).toBe(
      'LinkedIn sign-in failed: invalid_grant: Unable to retrieve access token',
    );
    expect(logged(remote, 'linkedin_token_exchange_failed')).toEqual([
      {
        level: 'warn',
        event: 'linkedin_token_exchange_failed',
        clientId,
        requestId: expect.any(String),
        error: expect.objectContaining({ name: 'LinkedInOAuthError' }),
        linkedinRequestId: 'li-400',
      },
    ]);
  });

  it('tells the client when LinkedIn could not be reached for the token, rather than just "fetch failed"', async () => {
    const remote = await startRemote();
    const params = { client_id: await registerClient(remote), state: 'abc' };
    remote.linkedin.on('/oauth/v2/accessToken', () => {
      throw fetchFailed('ECONNREFUSED');
    });
    const back = await approve(new Browser(), authorizeUrl(remote, params));
    expect(back.searchParams.get('error_description')).toBe(
      'LinkedIn sign-in failed: Could not reach LinkedIn (ECONNREFUSED). Check the internet connection and try again.',
    );
    // The operator gets the error itself, with its cause.
    expect(remote.logs).toContainEqual(
      expect.objectContaining({ event: 'linkedin_token_exchange_failed', error: expect.objectContaining({ message: 'fetch failed', cause: expect.objectContaining({ code: 'ECONNREFUSED' }) }) }),
    );
  });

  it('tells the client when LinkedIn sends back neither a code nor an error', async () => {
    const remote = await startRemote();
    const clientId = await registerClient(remote);
    const params = { client_id: clientId, state: 'abc' };
    const back = await approve(new Browser(), authorizeUrl(remote, params), { linkedInQuery: {} });
    expect(Object.fromEntries(back.searchParams)).toEqual({
      error: 'server_error',
      error_description: 'LinkedIn did not return an authorization code.',
      state: 'abc',
      iss: remote.base,
    });
    expect(logged(remote, 'linkedin_sign_in_failed')).toEqual([
      { level: 'warn', event: 'linkedin_sign_in_failed', clientId, requestId: expect.any(String), error: 'missing_code' },
    ]);
  });

  it('tells the client, and the operator, when the LinkedIn app lacks the product for a scope', async () => {
    const remote = await startRemote({ scopes: [...DEFAULT_SCOPES, 'w_member_social_feed', 'r_ads'] });
    const clientId = await registerClient(remote);
    const params = { client_id: clientId, state: 'abc' };
    const refuse = async (scope: string) => {
      const back = await approve(new Browser(), authorizeUrl(remote, params), {
        scope: 'openid profile email w_member_social w_member_social_feed r_ads',
        // As LinkedIn sends it, quotes HTML-escaped.
        linkedInQuery: { error: 'unauthorized_scope_error', error_description: `Scope &quot;${scope}&quot; is not authorized for your application` },
      });
      expect(back.searchParams.get('error')).toBe('access_denied');
      expect(back.searchParams.get('state')).toBe('abc');
      return back.searchParams.get('error_description');
    };
    expect(await refuse('w_member_social_feed')).toBe(
      "This connector's LinkedIn app doesn't have the Community Management API product. Ask whoever runs the connector to add it or turn off LINKEDIN_COMMENTS.",
    );
    expect(await refuse('w_member_social')).toBe("This connector's LinkedIn app doesn't have the Share on LinkedIn product. Ask whoever runs the connector to add it.");
    expect(await refuse('r_ads')).toBe("This connector's LinkedIn app doesn't have the product that grants r_ads. Ask whoever runs the connector to add it.");
    expect(logged(remote, 'linkedin_scope_not_authorized')).toEqual(
      ['w_member_social_feed', 'w_member_social', 'r_ads'].map((scope) => ({ level: 'warn', event: 'linkedin_scope_not_authorized', scope, clientId, requestId: expect.any(String) })),
    );
  });

  it('rejects LinkedIn callbacks that do not belong to this browser session', async () => {
    const remote = await startRemote();
    const response = await fetch(`${remote.base}/oauth/callback?code=li-code&state=guess`, { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('<h1>Sign-in session expired</h1><p>Go back to Claude and start connecting LinkedIn again.</p>');
    // Nor does a browser that has a sign-in under way take the answer to another, which an attacker could have started.
    const browser = new Browser();
    const { form } = await openConsent(remote, browser);
    expect((await submit(remote, browser, form)).status).toBe(302);
    expect((await browser.get(`${remote.base}/oauth/callback?code=li-code&state=guess`)).status).toBe(400);
    expect(refusals(remote)).toEqual(
      Array(2).fill({ path: '/oauth/callback', error: 'invalid_request', reason: 'The sign-in expired or was not started in this browser.' }),
    );
    expect(remote.linkedin.find('POST', '/oauth/v2/accessToken')).toEqual([]);
    expect(JSON.stringify(remote.logs)).not.toMatch(/li-code|guess/);
  });

  it('can restrict which LinkedIn members may connect', async () => {
    const remote = await startRemote({ allowedMembers: ['someone@example.com'] });
    const { landing } = await obtainCode(remote);
    expect(landing.searchParams.get('error')).toBe('access_denied');
    // The ID to add, which the member can pass on: linkedin.com doesn't show it.
    expect(landing.searchParams.get('error_description')).toBe(
      'This LinkedIn account is not allowed to use this connector. Ask whoever runs it to add your LinkedIn member ID, abc123, to LINKEDIN_ALLOWED_MEMBERS.',
    );
    expect(remote.logs).toContainEqual(expect.objectContaining({ level: 'warn', event: 'member_not_allowed', member: 'abc123' }));
    const allowed = await startRemote({ allowedMembers: ['ADA@example.com'.toLowerCase()] });
    expect((await obtainCode(allowed)).landing.searchParams.get('code')).toBeTruthy();
  });

  it('matches the allowlist only against a verified email', async () => {
    const remote = await startRemote({ allowedMembers: ['ada@example.com'] });
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, email_verified: false }));
    const { landing } = await obtainCode(remote);
    expect(landing.searchParams.get('error')).toBe('access_denied');
    expect(landing.searchParams.get('error_description')).toContain('add your LinkedIn member ID, abc123, to LINKEDIN_ALLOWED_MEMBERS');
  });

  it('refuses without naming an ID when LinkedIn says nothing about the member', async () => {
    const remote = await startRemote({ allowedMembers: ['ada@example.com'] });
    remote.linkedin.on('/v2/userinfo', () => Response.json({ message: 'Not enough permissions' }, { status: 403, headers: { 'x-li-uuid': 'li-403' } }));
    const { landing, clientId } = await obtainCode(remote);
    expect(landing.searchParams.get('error')).toBe('access_denied');
    expect(landing.searchParams.get('error_description')).toBe('This LinkedIn account is not allowed to use this connector.');
    // The operator can tell this from someone missing on the list.
    const requestId = expect.any(String);
    expect(remote.logs.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', event: 'linkedin_userinfo_failed', clientId, requestId, error: 'LinkedInApiError: HTTP 403', linkedinRequestId: 'li-403' },
      { level: 'warn', event: 'member_not_allowed', clientId, requestId },
    ]);
  });

  it('expects no member from LinkedIn when the sign-in has no OpenID scopes', async () => {
    const remote = await startRemote({ scopes: ['w_member_social'] });
    remote.linkedin.grantedScope = 'w_member_social';
    remote.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    const landing = await approve(new Browser(), authorizeUrl(remote, { client_id: await registerClient(remote) }), { scope: 'w_member_social' });
    expect(landing.searchParams.get('code')).toBeTruthy();
    expect(remote.logs.filter((entry) => entry.level === 'warn')).toEqual([]);
  });

  it('cuts off issued tokens when a member is removed from the allowlist', async () => {
    const allowedMembers = ['abc123'];
    const remote = await startRemote({ allowedMembers });
    const bearer = await accessToken(remote);
    expect((await ping(remote, bearer)).status).toBe(200);
    allowedMembers.splice(0, 1, 'someone-else');
    expect((await ping(remote, bearer)).status).toBe(401);
  });
});

describe('rate limiting', () => {
  it('limits OAuth endpoints per client IP', async () => {
    const remote = await startRemote({ oauthRateLimit: 2 });
    const metadata = { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };
    expect((await register(remote, metadata)).status).toBe(201);
    expect((await register(remote, metadata)).status).toBe(201);
    const response = await postJson(`${remote.base}/register`, metadata);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    const seconds = response.headers.get('retry-after');
    expect(await response.json()).toEqual({ error: 'too_many_requests', error_description: `Too many requests. Try again in ${seconds} seconds.` });
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'http_request', path: '/register', status: 429 }));
    // Discovery and health checks are not limited.
    expect((await fetch(`${remote.base}/healthz`)).status).toBe(200);
  });

  it('limits every endpoint anyone can call before signing in, together, and not the preflights browsers add', async () => {
    const remote = await startRemote({ oauthRateLimit: 4 });
    for (const path of ['/token', '/register']) expect((await fetch(`${remote.base}${path}`, { method: 'OPTIONS' })).status).toBe(204);
    const endpoints = ['GET /authorize', 'GET /oauth/callback', 'POST /token', 'POST /register'];
    const call = async (endpoint: string) => {
      const [method, path] = endpoint.split(' ') as [string, string];
      return (await fetch(`${remote.base}${path}`, { method, redirect: 'manual' })).status;
    };
    for (const endpoint of endpoints) expect(await call(endpoint), endpoint).toBe(400);
    for (const endpoint of endpoints) expect(await call(endpoint), endpoint).toBe(429);
  });

  it('lets browser-based clients read why the token and registration endpoints turned a request down', async () => {
    const remote = await startRemote({ oauthRateLimit: 2 });
    const post = (path: string) => fetch(`${remote.base}${path}`, { method: 'POST', headers: { Origin: 'https://inspector.example', 'Content-Type': 'application/json' }, body: '{' });
    for (const status of [400, 429]) {
      for (const path of ['/token', '/register']) {
        const response = await post(path);
        expect(response.status, path).toBe(status);
        expect(response.headers.get('access-control-allow-origin'), `${path} ${status}`).toBe('*');
      }
    }
    // The pages people sign in on are not for scripts.
    expect((await fetch(`${remote.base}/authorize`)).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('counts the addresses of one IPv6 network as one client', async () => {
    const remote = await startRemote({ oauthRateLimit: 1, trustProxy: 1 });
    const from = async (address: string) => (await fetch(`${remote.base}/authorize`, { headers: { 'X-Forwarded-For': address } })).status;
    expect(await from('2001:db8:0:1::1')).toBe(400);
    expect(await from('2001:db8:0:1:abcd::2')).toBe(429);
    expect(await from('2001:db8:0:2::1')).toBe(400);
  });

  it('names TRUST_PROXY when Express cannot make sense of it', () => {
    const env = { PUBLIC_URL: 'http://localhost:3000', LINKEDIN_CLIENT_ID: 'id', LINKEDIN_CLIENT_SECRET: 'secret', SERVER_SECRET: 's'.repeat(32) };
    const start = (TRUST_PROXY: string) => createRemoteApp({ config: loadRemoteConfig({ ...env, TRUST_PROXY }), version: new ApiVersion() });
    expect(() => start('nginx')).toThrow(
      new ConfigError('TRUST_PROXY must be true, false, the number of proxies in front, or their subnets such as "loopback, 10.0.0.0/8", got "nginx".'),
    );
    expect(() => start('loopback, 10.0.0.0/8')).not.toThrow();
  });

  it('limits MCP requests per connected account', async () => {
    const remote = await startRemote({ mcpRateLimit: 1 });
    const bearer = await accessToken(remote);
    expect((await ping(remote, bearer)).status).not.toBe(429);
    const limited = await ping(remote, bearer);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32600 } });
    // Unauthenticated requests are challenged, not counted against anyone.
    expect((await fetch(remote.mcpUrl, { method: 'POST' })).status).toBe(401);
    // The log says whose request was refused: the address is Claude's, whoever uses it.
    const requests = () => logged(remote, 'http_request').filter(({ path }) => path === '/mcp').map(({ status, member }) => ({ status, member }));
    await expect.poll(requests).toEqual([{ status: 200, member: 'abc123' }, { status: 429, member: 'abc123' }, { status: 401, member: undefined }]);
  });

  it("limits each connection on its own when LinkedIn didn't say who the member is", async () => {
    const remote = await startRemote({ mcpRateLimit: 1 });
    // No member ID (as without the OpenID scopes), and a LinkedIn token of its own for each connection.
    remote.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    let issued = 0;
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: `li-token-${++issued}`, expires_in: 5_184_000 }));
    const first = await accessToken(remote);
    const second = await accessToken(remote);
    expect((await ping(remote, first)).status).not.toBe(429);
    // Everyone using the same app shares its client ID, so that can't stand for the account.
    expect((await ping(remote, second)).status).not.toBe(429);
    expect((await ping(remote, first)).status).toBe(429);
  });
});

describe('token endpoint', () => {
  it('issues a token once per code, after PKCE verification', async () => {
    const remote = await startRemote();
    const { clientId, verifier, code } = await obtainCode(remote);
    const base = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId };
    expect((await token(remote, { ...base, code_verifier: pkce().verifier })).body.error).toBe('invalid_grant');
    expect((await token(remote, { ...base, code_verifier: verifier, redirect_uri: 'http://localhost:7777/other' })).body.error).toBe('invalid_grant');
    expect((await token(remote, { ...base, code_verifier: verifier, resource: 'https://other.example/mcp' })).body.error).toBe('invalid_target');
    const ok = await token(remote, { ...base, code_verifier: verifier, resource: remote.mcpUrl.href });
    expect(ok.status).toBe(200);
    expect(ok.body.expires_in).toBeGreaterThan(59 * 24 * 3600);
    const replay = await token(remote, { ...base, code_verifier: verifier });
    expect(replay.body).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('already used') });
    expect(refusals(remote)).toEqual(
      [
        ['invalid_grant', 'PKCE verification failed.'],
        ['invalid_grant', 'redirect_uri does not match the authorization request.'],
        ['invalid_target', `This server only issues tokens for ${remote.mcpUrl.href}.`],
        ['invalid_grant', 'The authorization code was already used.'],
      ].map(([error, reason]) => ({ path: '/token', error, reason, clientId })),
    );
    for (const secret of [code, verifier]) expect(JSON.stringify(remote.logs)).not.toContain(secret);
  });

  it('keeps tokens, and why there is none, out of caches', async () => {
    const remote = await startRemote();
    const { form } = await obtainCode(remote);
    for (const status of [200, 400]) {
      const response = await fetch(`${remote.base}/token`, { method: 'POST', body: new URLSearchParams(form) });
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    }
  });

  it.each([
    ['of 42 characters', 'v'.repeat(42), 400],
    ['of 43 characters', 'v'.repeat(43), 200],
    ['of 128 characters', '~._-'.repeat(32), 200],
    ['of 129 characters', 'v'.repeat(129), 400],
    ['starting with a character RFC 7636 leaves out', `!${'v'.repeat(43)}`, 400],
    ['ending with one', `${'v'.repeat(43)}!`, 400],
  ])('takes only a PKCE verifier as RFC 7636 defines it: %s', async (_label, verifier, status) => {
    const remote = await startRemote();
    const { form } = await obtainCode(remote, { code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const result = await token(remote, { ...form, code_verifier: verifier });
    expect(result.status).toBe(status);
    if (status !== 200) expect(result.body).toEqual({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
  });

  it('accepts token requests that omit redirect_uri', async () => {
    const remote = await startRemote();
    expect((await token(remote, (await obtainCode(remote)).form)).status).toBe(200);
  });

  it('binds codes to the client they were issued to', async () => {
    const remote = await startRemote();
    const { form } = await obtainCode(remote);
    const result = await token(remote, { ...form, redirect_uri: REDIRECT, client_id: await registerClient(remote) });
    expect(result.body.error).toBe('invalid_grant');
  });

  it('authenticates confidential clients', async () => {
    const remote = await startRemote();
    const { body: client } = await register(remote, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
    const { verifier, challenge } = pkce();
    const landing = await approve(new Browser(), authorizeUrl(remote, { client_id: client.client_id, code_challenge: challenge }));
    const form = { grant_type: 'authorization_code', code: landing.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier };
    const unauthenticated = await token(remote, { ...form, client_id: client.client_id });
    expect(unauthenticated.status).toBe(401);
    const wrongSecret = await token(remote, { ...form, client_id: client.client_id, client_secret: 'nope' });
    expect(wrongSecret.status).toBe(401);
    const Authorization = basic(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`);
    // Naming the client in the body as well is fine, as long as it is the same one.
    const ok = await token(remote, { ...form, client_id: client.client_id }, { Authorization });
    expect(ok.status).toBe(200);
  });

  it('rejects a client_id that contradicts the Authorization header', async () => {
    const remote = await startRemote();
    const { form } = await obtainCode(remote);
    const result = await token(remote, form, { Authorization: basic('someone-else:secret') });
    expect(result).toEqual({ status: 400, body: { error: 'invalid_request', error_description: 'client_id does not match the Authorization header.' } });
  });

  it('issues no token for a LinkedIn grant that has already expired', async () => {
    const remote = await startRemote();
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', expires_in: 0, scope: remote.linkedin.grantedScope }));
    const result = await token(remote, (await obtainCode(remote)).form);
    expect(result.body).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('already expired') });
  });

  it('refuses a request without a code or a PKCE verifier', async () => {
    const remote = await startRemote();
    const { clientId, verifier, code } = await obtainCode(remote);
    const base = { grant_type: 'authorization_code', client_id: clientId };
    expect((await token(remote, { ...base, code_verifier: verifier })).body).toEqual({
      error: 'invalid_grant',
      error_description: 'The authorization code is invalid, expired, or was issued to another client.',
    });
    expect((await token(remote, { ...base, code })).body).toEqual({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
    // Neither attempt used up the code.
    expect((await token(remote, { ...base, code, code_verifier: verifier })).status).toBe(200);
  });

  it('authenticates nobody with an Authorization header it cannot read', async () => {
    const remote = await startRemote();
    const { body: client } = await register(remote, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
    const form = { grant_type: 'authorization_code', code: 'x', client_id: client.client_id };
    for (const credentials of [`${client.client_id}${client.client_secret}`, `%E0:${client.client_secret}`]) {
      const result = await token(remote, form, { Authorization: basic(credentials) });
      expect(result).toEqual({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed.' } });
    }
    expect((await token(remote, { ...form, client_id: '' })).status).toBe(401);
  });

  it('lets a token last 60 days when LinkedIn does not say when its own expires', async () => {
    const remote = await startRemote();
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', scope: remote.linkedin.grantedScope }));
    const result = await token(remote, (await obtainCode(remote)).form);
    expect(result.body).toMatchObject({ token_type: 'Bearer', expires_in: 60 * 24 * 60 * 60 });
  });

  it('supports no other grants than authorization_code and refresh_token', async () => {
    const remote = await startRemote();
    const reason = 'Only the authorization_code and refresh_token grants are supported.';
    expect(await token(remote, { grant_type: 'client_credentials' })).toEqual({ status: 400, body: { error: 'unsupported_grant_type', error_description: reason } });
    expect(refusals(remote)).toEqual([{ path: '/token', error: 'unsupported_grant_type', reason }]);
  });
});

describe('a connection that LinkedIn renews', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T12:00:00Z') }));
  afterEach(() => void vi.useRealTimers());
  const DAY = 24 * 60 * 60;
  const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const start = async (config: Partial<RemoteConfig> = {}) => {
    const remote = await startRemote(config);
    remote.linkedin.givesRefreshTokens = true;
    return remote;
  };
  const renew = (remote: Remote, clientId: string, refresh: string, extra: Record<string, string> = {}) =>
    token(remote, { grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId, ...extra });
  const refusal = (error_description: string, error = 'invalid_grant') => ({ status: 400, body: { error, error_description } });
  const INVALID = refusal('The refresh token is invalid, expired, revoked, or was issued to another client.');
  /** What LinkedIn was asked to renew, one form after the other. */
  const renewals = (remote: Remote) =>
    remote.linkedin
      .find('POST', '/oauth/v2/accessToken')
      .map(({ body }) => Object.fromEntries(new URLSearchParams(String(body))))
      .filter(({ grant_type }) => grant_type === 'refresh_token');

  it('gives the client no refresh token when LinkedIn gives none, as to most apps', async () => {
    const remote = await startRemote();
    const { status, body } = await token(remote, (await obtainCode(remote)).form);
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(['access_token', 'token_type', 'expires_in']);
  });

  it('goes on after 60 days without the user', async () => {
    const remote = await start();
    const { clientId, bearer, refresh } = await connect(remote);
    pass(60 * DAY + 1);
    expect((await ping(remote, bearer)).status).toBe(401);
    const { status, body } = await renew(remote, clientId, refresh, { resource: remote.mcpUrl.href });
    expect(status).toBe(200);
    expect(body).toEqual({ access_token: expect.any(String), token_type: 'Bearer', expires_in: 60 * DAY - 60, refresh_token: expect.any(String) });
    expect(renewals(remote)).toEqual([{ grant_type: 'refresh_token', refresh_token: 'li-refresh', client_id: 'test-client', client_secret: 'test-secret' }]);

    expect(await (await profile(remote, body.access_token)).text()).toContain('Ada Lovelace');
    expect(remote.linkedin.find('GET', '/v2/userinfo').at(-1)!.headers.get('authorization')).toBe('Bearer li-token-refreshed');
    expect(logged(remote, 'member_renewed')).toEqual([{ level: 'info', event: 'member_renewed', member: 'abc123', clientId, requestId: expect.any(String) }]);

    // The next one is made with the refresh token LinkedIn gave last.
    expect((await renew(remote, clientId, body.refresh_token)).status).toBe(200);
    expect(renewals(remote).map(({ refresh_token }) => refresh_token)).toEqual(['li-refresh', 'li-refresh-2']);
    for (const secret of [refresh, body.refresh_token, 'li-refresh']) expect(JSON.stringify(remote.logs)).not.toContain(secret);
  });

  it('has the client renew it in its last minute, rather than the user reconnect', async () => {
    const remote = await start();
    const { bearer } = await connect(remote);
    pass(60 * DAY - 62);
    expect(await (await profile(remote, bearer)).text()).toContain('Ada Lovelace');
    // LinkedIn's token no longer counts as good from a minute before its end.
    pass(3);
    expect((await profile(remote, bearer)).status).toBe(401);
  });

  it('keeps the refresh token, and its end, when LinkedIn sends no new one', async () => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', expires_in: 60 * DAY }));
    pass(300 * DAY);
    const { body: renewed } = await renew(remote, clientId, refresh);
    pass(64 * DAY);
    const { status, body: again } = await renew(remote, clientId, renewed.refresh_token);
    expect(status).toBe(200);
    expect(renewals(remote).map(({ refresh_token }) => refresh_token)).toEqual(['li-refresh', 'li-refresh']);
    pass(2 * DAY);
    expect(await renew(remote, clientId, again.refresh_token)).toEqual(INVALID);
    expect(renewals(remote)).toHaveLength(2);
  });

  it('lasts a year at most when LinkedIn does not say how long', async () => {
    const remote = await startRemote();
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', refresh_token: 'li-refresh' }));
    const { clientId, refresh } = await connect(remote);
    pass(365 * DAY);
    expect((await renew(remote, clientId, refresh)).status).toBe(200);
    pass(1);
    expect(await renew(remote, clientId, refresh)).toEqual(INVALID);
  });

  it('has the permissions of the sign-in when LinkedIn does not repeat them', async () => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    await remote.restart({ scopes: [...DEFAULT_SCOPES, 'w_member_social_feed'] });
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', expires_in: 60 * DAY }));
    const { body } = await renew(remote, clientId, refresh);
    const answer = await mcp(remote, body.access_token, 'tools/call', { name: 'linkedin_react_to_post', arguments: { post: 'urn:li:share:1' } });
    expect(await answer.text()).toContain('Your LinkedIn connection predates LINKEDIN_COMMENTS being turned on');
  });

  it('is renewed only for the client it belongs to, and for this server', async () => {
    const remote = await start();
    const { clientId, bearer, refresh } = await connect(remote);
    const other = await registerClient(remote, { client_name: 'Other' });
    expect(await renew(remote, other, refresh)).toEqual(INVALID);
    expect(await renew(remote, clientId, 'forged')).toEqual(INVALID);
    expect(await renew(remote, clientId, bearer)).toEqual(INVALID);
    expect(await token(remote, { grant_type: 'refresh_token', client_id: clientId })).toEqual(INVALID);
    expect(await renew(remote, clientId, refresh, { resource: 'https://other.example/mcp' })).toEqual(
      refusal(`This server only issues tokens for ${remote.mcpUrl.href}.`, 'invalid_target'),
    );
    expect((await renew(remote, 'nobody', refresh)).status).toBe(401);
    expect(renewals(remote)).toEqual([]);
    // Nor is a refresh token one for /mcp.
    expect((await ping(remote, refresh)).status).toBe(401);
  });

  it('is not renewed for a member taken off the allowlist', async () => {
    const remote = await start({ allowedMembers: ['abc123'] });
    const { clientId, refresh } = await connect(remote);
    await remote.restart({ allowedMembers: ['someone-else'] });
    expect(await renew(remote, clientId, refresh)).toEqual(refusal('This LinkedIn account is no longer allowed.'));
    expect(renewals(remote)).toEqual([]);
  });

  it('forgives a client that did not get the answer, but ends when a refresh token comes back later, as from a thief', async () => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    const { body: lost } = await renew(remote, clientId, refresh);
    pass(60);
    const { status, body: renewed } = await renew(remote, clientId, refresh);
    expect(status).toBe(200);
    expect((await ping(remote, renewed.access_token)).status).toBe(200);
    // A minute from when it was replaced first.
    pass(1);
    expect(await renew(remote, clientId, refresh)).toEqual(refusal('The refresh token was already used. This connection has ended: connect again.'));
    for (const bearer of [lost.access_token, renewed.access_token]) expect((await ping(remote, bearer)).status).toBe(401);
    expect(await renew(remote, clientId, renewed.refresh_token)).toEqual(INVALID);
    // Connecting again starts a new one.
    expect((await ping(remote, (await connect(remote)).bearer)).status).toBe(200);
  });

  // LinkedIn documents a 400, but answers an unknown authorization code with a 401.
  it.each([400, 401])('ends when LinkedIn no longer renews it (HTTP %i)', async (status) => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    remote.linkedin.on('/oauth/v2/accessToken', () =>
      Response.json({ error: 'invalid_request', error_description: 'The provided authorization grant or refresh token is invalid, expired or revoked' }, { status, headers: { 'x-li-uuid': 'li-42' } }),
    );
    expect(await renew(remote, clientId, refresh)).toEqual(refusal('LinkedIn no longer renews this connection: connect again.'));
    expect(logged(remote, 'linkedin_refresh_failed')).toEqual([
      { level: 'warn', event: 'linkedin_refresh_failed', member: 'abc123', clientId, requestId: expect.any(String), error: expect.objectContaining({ error: 'invalid_request' }), linkedinRequestId: 'li-42' },
    ]);
  });

  it('stays when LinkedIn only fails for now, or the operator has to correct the credentials', async () => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    const failures: Array<() => Response> = [
      () => Response.json({ error: 'slow_down' }, { status: 429 }),
      () => new Response('Blocked by a proxy', { status: 400 }),
      () => new Response('Sign in to the proxy', { status: 401 }),
      () => new Response('<title>Wi-Fi sign-in</title>', { status: 200 }),
      () => Response.json({ error: 'invalid_client' }, { status: 401 }),
      () => Response.json({ error: 'invalid_client_id' }, { status: 400 }),
      () => {
        throw fetchFailed('ENOTFOUND');
      },
    ];
    let failure: (() => Response) | undefined;
    remote.linkedin.on('/oauth/v2/accessToken', () => failure?.());
    for (failure of failures) {
      expect(await renew(remote, clientId, refresh)).toEqual({
        status: 503,
        body: { error: 'temporarily_unavailable', error_description: 'LinkedIn could not renew the connection just now. Try again later.' },
      });
    }
    failure = undefined;
    pass(DAY);
    expect((await renew(remote, clientId, refresh)).status).toBe(200);
  });

  it('is not renewed with a LinkedIn token that has already expired', async () => {
    const remote = await start();
    const { clientId, refresh } = await connect(remote);
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token', expires_in: 0 }));
    expect(await renew(remote, clientId, refresh)).toEqual(refusal('The LinkedIn authorization has already expired.'));
    expect(logged(remote, 'member_renewed')).toEqual([]);
  });

  it('can still be renewed when LinkedIn refuses its access token early', async () => {
    const remote = await start();
    const { clientId, bearer, refresh } = await connect(remote);
    remote.linkedin.validTokens.delete('li-token');
    await (await profile(remote, bearer)).text();
    expect((await ping(remote, bearer)).status).toBe(401);
    const { body } = await renew(remote, clientId, refresh);
    expect((await ping(remote, body.access_token)).status).toBe(200);
  });

  it('ends as a whole when the client revokes either of its tokens', async () => {
    const remote = await start();
    for (const which of ['bearer', 'refresh'] as const) {
      const connection = await connect(remote);
      const { clientId, refresh } = connection;
      const { body: renewed } = await renew(remote, clientId, refresh);
      const revoked = await fetch(`${remote.base}/revoke`, { method: 'POST', body: new URLSearchParams({ client_id: clientId, token: connection[which] }) });
      expect(revoked.status).toBe(200);
      for (const bearer of [connection.bearer, renewed.access_token]) expect((await ping(remote, bearer)).status, which).toBe(401);
      expect(await renew(remote, clientId, renewed.refresh_token), which).toEqual(INVALID);
    }
    expect(logged(remote, 'member_disconnected')).toHaveLength(2);
  });
});

describe('a connection that ends early', () => {
  const revoke = async (remote: Remote, form: Record<string, string>, headers: Record<string, string> = {}) => {
    const response = await fetch(`${remote.base}/revoke`, { method: 'POST', headers, body: new URLSearchParams(form) });
    return { status: response.status, body: await response.text(), cache: response.headers.get('cache-control') };
  };

  it('has Claude ask to reconnect once LinkedIn refuses its token', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    expect(await (await profile(remote, bearer)).text()).toContain('Ada Lovelace');
    remote.linkedin.validTokens.delete('li-token');
    // The answer has begun by the time LinkedIn refuses, so this call can only say what to do.
    const refused = await profile(remote, bearer);
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain('econnect');
    const next = await profile(remote, bearer);
    expect(next.status).toBe(401);
    expect(next.headers.get('www-authenticate')).toMatch(/error="invalid_token".*resource_metadata=/);
    const rejected = logged(remote, 'linkedin_token_rejected');
    expect(rejected).toEqual([{ level: 'warn', event: 'linkedin_token_rejected', member: 'abc123', clientId: expect.any(String), requestId: expect.any(String) }]);

    // Reconnecting works at once, even if LinkedIn gives the same token as before.
    remote.linkedin.validTokens.add('li-token');
    expect(await (await profile(remote, await accessToken(remote))).text()).toContain('Ada Lovelace');
  });

  it('is not ended by other failures', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    remote.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    expect(await (await profile(remote, bearer)).text()).toContain('Not enough permissions');
    expect((await profile(remote, bearer)).status).toBe(200);
  });

  it('is ended by the client that revokes its token, and only by that one', async () => {
    const remote = await startRemote();
    const [first, second] = [await connect(remote), await connect(remote)];
    const other = await registerClient(remote, { client_name: 'Other' });
    expect(await revoke(remote, { token: first.bearer, client_id: other })).toEqual({
      status: 400,
      cache: 'no-store',
      body: JSON.stringify({ error: 'invalid_grant', error_description: 'The token was issued to another client.' }),
    });
    expect((await ping(remote, first.bearer)).status).toBe(200);

    expect(await revoke(remote, { token: first.bearer, token_type_hint: 'access_token', client_id: first.clientId })).toEqual({ status: 200, cache: 'no-store', body: '' });
    expect((await ping(remote, first.bearer)).status).toBe(401);
    expect((await ping(remote, second.bearer)).status).toBe(200);
    expect(remote.logs).toContainEqual({ level: 'info', event: 'member_disconnected', member: 'abc123', clientId: first.clientId, requestId: expect.any(String) });
    expect(JSON.stringify(remote.logs)).not.toContain(first.bearer);
  });

  it('needs a token and a known client to be revoked, and no token that still works', async () => {
    const remote = await startRemote();
    const { clientId, bearer } = await connect(remote);
    expect((await revoke(remote, { token: 'forged', client_id: clientId })).status).toBe(200);
    expect(logged(remote, 'member_disconnected')).toEqual([]);
    const missing = JSON.stringify({ error: 'invalid_request', error_description: 'token is missing.' });
    expect(await revoke(remote, { client_id: clientId })).toMatchObject({ status: 400, body: missing });
    const unknown = JSON.stringify({ error: 'invalid_client', error_description: 'Client authentication failed.' });
    expect(await revoke(remote, { token: bearer })).toMatchObject({ status: 401, body: unknown });
    expect(await revoke(remote, { token: bearer }, { Authorization: basic('nobody:secret') })).toMatchObject({ status: 401, body: unknown });
    expect((await ping(remote, bearer)).status).toBe(200);
    expect(refusals(remote)).toEqual([
      { path: '/revoke', error: 'invalid_request', reason: 'token is missing.', clientId },
      { path: '/revoke', error: 'invalid_client', reason: 'Client authentication failed.' },
      { path: '/revoke', error: 'invalid_client', reason: 'Client authentication failed.' },
    ]);
  });

  it('says that the token is missing when a client sends no form to /revoke', async () => {
    const remote = await startRemote();
    const { body: client } = await register(remote, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
    const Authorization = basic(`${client.client_id}:${client.client_secret}`);
    for (const body of [undefined, 'token=abc']) {
      const response = await fetch(`${remote.base}/revoke`, { method: 'POST', headers: { Authorization }, body });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request', error_description: 'token is missing.' });
    }
    expect(logged(remote, 'unhandled_error')).toEqual([]);
  });

  it('can be revoked from a web page, within the rate limit', async () => {
    const remote = await startRemote({ oauthRateLimit: 1 });
    const preflight = await fetch(`${remote.base}/revoke`, { method: 'OPTIONS' });
    expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, '*']);
    expect((await revoke(remote, {})).status).toBe(401);
    expect((await revoke(remote, {})).status).toBe(429);
  });
});

describe('approval', () => {
  it('is asked for over HTTP too, by a client of the 2026 protocol', async () => {
    const remote = await startRemote({ askApproval: true });
    const questions: string[] = [];
    const actions = ['decline', 'accept'] as const;
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    client.setRequestHandler('elicitation/create', ({ params }) => ({ action: actions[questions.push(params.message) - 1]!, content: { approve: true } }));
    await client.connect(await signedInTransport(remote));
    const publish = () => client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Launch day' } });
    expect(await publish()).toMatchObject({ isError: true });
    expect(remote.linkedin.posts).toHaveLength(0);
    expect((await publish()).isError).not.toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
    expect(questions).toEqual(Array(2).fill('Publish this on LinkedIn now, as Ada Lovelace? Anyone can see it.\n\nLaunch day'));
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'tool_call', tool: 'linkedin_create_post', ok: true, approval: 'app' }));
    await client.close();
  });

  it('is asked for once as a Page, by its name, though no request knows what the one before looked up', async () => {
    const scopes = [...DEFAULT_SCOPES, 'w_organization_social', 'rw_organization_admin'];
    const remote = await startRemote({ askApproval: true });
    Object.assign(remote.linkedin, { grantedScope: scopes.join(','), pageRoles: [['5', 'ADMINISTRATOR']], pageNames: { 5: 'Acme' } });
    const questions: string[] = [];
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    client.setRequestHandler('elicitation/create', ({ params }) => {
      questions.push(params.message);
      return { action: 'accept', content: { approve: true } };
    });
    const transport = await signedInTransport(remote);
    await remote.restart({ scopes });
    await client.connect(transport);
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Launch day', organization: '5' } })).isError).not.toBe(true);
    expect(questions).toEqual(['Publish this on LinkedIn now, as the Page "Acme" (https://www.linkedin.com/company/5/)? Anyone can see it.\n\nLaunch day']);
    expect(remote.linkedin.posts).toMatchObject([{ author: 'urn:li:organization:5' }]);
    await client.close();
  });

  it('goes through Claude for a client of the 2025 protocol, whose abilities a stateless server never learns', async () => {
    const remote = await startRemote({ askApproval: true });
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
    const questions: string[] = [];
    client.setRequestHandler('elicitation/create', ({ params }) => {
      questions.push(params.message);
      return { action: 'accept', content: { approve: true } };
    });
    await client.connect(await signedInTransport(remote));
    const post = { text: 'Launch day' };
    const unapproved = await client.callTool({ name: 'linkedin_create_post', arguments: post });
    expect(unapproved).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Nothing was done yet: .*\n\n.*\n\nPublish this on LinkedIn now, as Ada Lovelace\? Anyone can see it\.\n\nLaunch day$/) }] });
    expect(remote.linkedin.posts).toHaveLength(0);
    const { confirmation } = (await client.callTool({ name: 'linkedin_preview_post', arguments: post })).structuredContent as { confirmation: string };
    expect((await client.callTool({ name: 'linkedin_create_post', arguments: { ...post, confirmation } })).isError).not.toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
    expect(questions).toEqual([]);
    // The operator can tell which posts went without the connector's own question.
    expect(remote.logs.filter(({ tool }) => tool === 'linkedin_create_post')).toEqual([expect.objectContaining({ event: 'tool_call', ok: true, approval: 'claude' })]);
    await client.close();
  });

  it('takes a code only from the account it was made for, on every replica', async () => {
    const remote = await startRemote({ askApproval: true });
    const post = { text: 'Launch day' };
    const codeFor = async (client: Client) =>
      ((await client.callTool({ name: 'linkedin_preview_post', arguments: post })).structuredContent as { confirmation: string }).confirmation;
    const publish = async (client: Client, confirmation: string) => (await client.callTool({ name: 'linkedin_create_post', arguments: { ...post, confirmation } })).isError !== true;

    const member = await signedInClient(remote);
    // Someone else who may use this server can't have it make a code for a page to pass on.
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'someone-else' }));
    const code = await codeFor(await signedInClient(remote));
    expect(await publish(member, code)).toBe(false);
    expect(remote.linkedin.posts).toHaveLength(0);

    const own = await codeFor(member);
    // Another process with the same settings.
    await remote.restart({});
    expect(await publish(member, own)).toBe(true);
    expect(remote.linkedin.posts).toHaveLength(1);
  });

  it('takes a code only from the same connection when LinkedIn does not say whose it is', async () => {
    const remote = await startRemote({ askApproval: true });
    remote.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    let sent = 0;
    remote.linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: `li-token-${++sent}`, expires_in: 5_184_000, scope: 'openid profile email w_member_social' }));
    const connection = async () => {
      const bearer = await accessToken(remote);
      return async () => {
        const answer = await mcp(remote, bearer, 'tools/call', { name: 'linkedin_preview_post', arguments: { text: 'Launch day' } });
        return /"confirmation":"([0-9a-f]{16})"/.exec(await answer.text())?.[1];
      };
    };
    const [first, second] = [await connection(), await connection()];
    const code = await first();
    expect(code).toBeDefined();
    expect(await first()).toBe(code);
    expect(await second()).toMatch(/^[0-9a-f]{16}$/);
    expect(await second()).not.toBe(code);
  });
});

describe('media in memory', () => {
  it('are loaded for one call after the other when there is no room for both', async () => {
    let loading = 0;
    let most = 0;
    let expected = 1;
    const site = await serve(async (_req, res) => {
      most = Math.max(most, ++loading);
      // Until those that should load together have all come, however slow this computer is; then long enough for one that shouldn't.
      await vi.waitFor(() => expect(most).toBeGreaterThanOrEqual(expected), 3000).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      loading -= 1;
      res.end(PNG);
    });
    const preview = async (mediaMemoryBytes: number) => {
      most = 0;
      const remote = await startRemote({ mediaMemoryBytes });
      const client = await signedInClient(remote);
      const images = [{ source: `${site.url}/a.png` }];
      const results = await Promise.all([1, 2, 3].map(() => client.callTool({ name: 'linkedin_preview_post', arguments: { text: 'Hi', images } })));
      expect(results.map(({ structuredContent }) => structuredContent)).toMatchObject(Array(3).fill({ images: 1 }));
      return most;
    };
    expect(await preview(1024 * 1024)).toBe(1);
    expected = 3;
    expect(await preview(200 * 1024 * 1024)).toBe(3);
  });
});

describe('the upload page', () => {
  /** A connected client that calls tools. */
  async function connected(remote: Remote) {
    const client = await signedInClient(remote);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const { structuredContent, content, isError } = await client.callTool({ name, arguments: args });
      return { data: structuredContent as Record<string, any> | undefined, text: isError ? (content as Array<{ text: string }>)[0]!.text : undefined };
    };
  }
  /** Sends a file as the page's script does. */
  const upload = async (link: string, data: Buffer, name = 'photo.png', headers: Record<string, string> = {}) => {
    const { origin, hash } = new URL(link);
    const response = await fetch(`${origin}/upload`, { method: 'POST', headers: { 'X-Upload-Ticket': hash.slice(1), 'X-File-Name': encodeURIComponent(name), ...headers }, body: data });
    return { status: response.status, ...((await response.json()) as { receipt?: string; error?: string }) };
  };
  const PAGE_POSTS = { scopes: [...DEFAULT_SCOPES, 'w_organization_social'] };
  const expired = { status: 403, error: 'This link no longer works. Ask Claude for a new one.' };

  it('gets the user’s own files into a post, without the server keeping anything', async () => {
    const remote = await startRemote({ askApproval: true });
    const call = await connected(remote);
    const { url, expiresInMinutes } = (await call('linkedin_get_upload_link', { count: 2 })).data!;
    expect(url).toMatch(new RegExp(`^${remote.base}/upload\\?kind=image&count=2#[\\w-]+$`));
    expect(expiresInMinutes).toBe(30);
    // Copied, as the server frees the memory of what it has passed on.
    const uploads: Buffer[] = [];
    remote.linkedin.on('/images/', ({ body }) => void uploads.push(Buffer.from(body as Uint8Array)));
    const first = await upload(url, PNG, 'Ferien/ä "1".png');
    // Another replica, or this one after a restart, takes the next as well.
    await remote.restart({ askApproval: true });
    const second = await upload(url, HEIC, 'IMG_1.HEIC');
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.receipt).toMatch(/^urn:li:image:D1\/urn:li:person:abc123\/\d+\/image%2Fpng\/Ferien%2F%C3%A4%20%221%22\.png\/[\w-]{43}$/);
    expect(uploads[0]!.equals(PNG)).toBe(true);
    // LinkedIn doesn't take a HEIC image.
    expect(uploads[1]!.subarray(0, 3).toString('hex')).toBe('ffd8ff');

    const args = { text: 'Holidays', images: [{ source: ` ${first.receipt}\n`, altText: 'A beach' }, { source: second.receipt }] };
    const { data: preview } = await call('linkedin_preview_post', args);
    expect(preview).toMatchObject({ images: 2, warnings: [expect.stringMatching(/^Image 2 has no altText/)] });
    const asked = await call('linkedin_create_post', args);
    expect(asked.text).toMatch(/With 2 images from the connector's upload page: "Ferien\/ä "1"\.png" \(PNG, 1 KB\), "IMG_1\.HEIC" \(JPEG, 1 KB\)\./);
    const sent = remote.linkedin.requests.length;
    expect((await call('linkedin_create_post', { ...args, confirmation: preview!.confirmation })).data).toMatchObject({ attachment: 'images' });
    expect(remote.linkedin.posts[0]!.content).toEqual({ multiImage: { images: [{ id: 'urn:li:image:D1', altText: 'A beach' }, { id: 'urn:li:image:D2' }] } });
    // Only the post, and whether LinkedIn is done with the images.
    expect(remote.linkedin.requests.slice(sent).map(({ method, url }) => `${method} ${decodeURIComponent(url.pathname)}`).sort()).toEqual([
      'GET /rest/images/urn:li:image:D1', 'GET /rest/images/urn:li:image:D2', 'POST /rest/posts',
    ]);
    expect(logged(remote, 'file_uploaded')).toEqual([
      { level: 'info', event: 'file_uploaded', kind: 'image', member: 'abc123', bytes: PNG.length, requestId: expect.any(String) },
      { level: 'info', event: 'file_uploaded', kind: 'image', member: 'abc123', bytes: HEIC.length, requestId: expect.any(String) },
    ]);
    expect(JSON.stringify(remote.logs)).not.toContain(new URL(url).hash.slice(1));
  });

  it('takes documents and videos too, as large as links may lead to', async () => {
    const remote = await startRemote();
    const call = await connected(remote);
    const linkFor = async (kind: string) => (await call('linkedin_get_upload_link', { kind })).data!.url as string;
    const document = await upload(await linkFor('document'), PDF, 'Q3 results.pdf');
    expect((await call('linkedin_create_post', { text: 'Results', document: { source: document.receipt } })).data).toMatchObject({ attachment: 'document' });
    const video = await upload(await linkFor('video'), MP4, 'demo.mp4');
    expect((await call('linkedin_preview_post', { text: 'Demo', video: { source: video.receipt } })).data).toMatchObject({ video: { megabytes: 1, captions: false, thumbnail: false } });
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: video.receipt } })).data).toMatchObject({ attachment: 'video' });
    expect(remote.linkedin.posts.map(({ content }) => content)).toEqual([{ media: { id: 'urn:li:document:D1', title: 'Q3 results' } }, { media: { id: video.receipt!.split('/')[0] } }]);
    const card = await upload(await linkFor('image'), PNG);
    const captions = 'Captions and a thumbnail have to go to LinkedIn together with the video, which has been uploaded already. Leave them out, or pass a link to the video.';
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: video.receipt, thumbnail: dataUri('image/png', PNG) } })).text).toBe(captions);
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: dataUri('video/mp4', MP4), thumbnail: card.receipt } })).text).toBe("A video's thumbnail can't come from the upload page. Pass a link to it.");
    expect((await call('linkedin_create_post', { text: 'Demo', document: { source: card.receipt } })).text).toBe('That is the code of an image ("photo.png"), not of a document.');
    expect((await call('linkedin_get_upload_link', { kind: 'video', count: 2 })).text).toBe('A post can have only one video. Only images can be several.');
  });

  it('says why it refuses a file, and lets the user choose another', async () => {
    const remote = await startRemote();
    const { url } = (await (await connected(remote))('linkedin_get_upload_link')).data!;
    expect(await upload(url, PDF, 'slides.pdf')).toEqual({ status: 400, error: expect.stringMatching(/^"slides\.pdf" is a PDF, not a JPEG, PNG or GIF image\./) });
    expect(await upload(url, Buffer.alloc(0))).toEqual({ status: 400, error: 'This file is empty. Choose another one.' });
    const large = Buffer.from(PNG);
    large.writeUInt32BE(9000, 16);
    large.writeUInt32BE(6000, 20);
    expect(await upload(url, large)).toEqual({ status: 400, error: 'This image has more than 36 megapixels, which LinkedIn may refuse. Choose a smaller copy.' });
    expect(await upload(url, Buffer.alloc(20 * 1024 * 1024 + 1))).toEqual({ status: 400, error: 'This image is larger than 20 MB. Choose a smaller one.' });
    const videos = (await (await connected(remote))('linkedin_get_upload_link', { kind: 'video' })).data!.url;
    expect(await upload(videos, mp4Lasting(1), 'IMG_2.MP4')).toEqual({ status: 400, error: '"IMG_2.MP4" lasts less than 3 seconds, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a longer one.' });
    remote.linkedin.refuse('/rest/images', 429, 'Slow down');
    expect(await upload(url, PNG)).toEqual({ status: 400, error: expect.stringContaining("LinkedIn's rate limit was reached") });
    expect(logged(remote, 'upload_failed').map(({ level, error }) => [level, error])).toEqual([
      ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'LinkedInApiError: HTTP 429'],
    ]);
    remote.linkedin.reset();
    expect((await upload(url, PNG)).status).toBe(200);
  });

  it('takes files only with a link that was made for this, for half an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const remote = await startRemote();
    const call = await connected(remote);
    const { url } = (await call('linkedin_get_upload_link')).data!;
    for (const ticket of ['', 'made-up', url.split('#')[1]!.slice(0, -4)]) expect(await upload(`${remote.base}/upload#${ticket}`, PNG)).toEqual(expired);
    // Nor with what else the server has sealed, such as an access token.
    expect(await upload(`${remote.base}/upload#${await accessToken(remote)}`, PNG)).toEqual(expired);
    const size = await fetch(`${remote.base}/upload`, { method: 'POST', headers: { 'X-Upload-Ticket': new URL(url).hash.slice(1), 'Content-Encoding': 'gzip' }, body: gzipSync(PNG) });
    expect(size.status).toBe(411);
    expect(remote.linkedin.find('PUT', '/')).toEqual([]);
    vi.setSystemTime(Date.now() + 30 * 60 * 1000 - 1);
    expect((await upload(url, PNG)).status).toBe(200);
    vi.setSystemTime(Date.now() + 1);
    expect(await upload(url, PNG)).toEqual(expired);
  });

  /** The link linkedin_get_upload_link gives a client with this access token. */
  const linkWith = async (remote: Remote, bearer: string): Promise<string> => {
    const answer = await mcp(remote, bearer, 'tools/call', { name: 'linkedin_get_upload_link', arguments: {} });
    return /"url":"([^"]+)"/.exec((await answer.text()).replaceAll('\\"', '"'))![1]!;
  };

  it('takes no files any more once the client has ended the connection, but does for others', async () => {
    const remote = await startRemote();
    const [{ clientId, bearer }, other] = [await connect(remote), await connect(remote)];
    // Earlier versions gave tokens no ID of their connection.
    const sealer = new Sealer(SECRET);
    const { jti: _jti, ...older } = sealer.unseal<Record<string, unknown>>('access', bearer)!;
    const otherLink = await linkWith(remote, other.bearer);
    for (const token of [sealer.seal('access', older), bearer]) {
      const link = await linkWith(remote, token);
      expect((await upload(link, PNG)).status).toBe(200);
      await fetch(`${remote.base}/revoke`, { method: 'POST', body: new URLSearchParams({ client_id: clientId, token }) });
      const sent = remote.linkedin.requests.length;
      expect(await upload(link, PNG)).toEqual(expired);
      expect(remote.linkedin.requests).toHaveLength(sent);
      expect((await upload(otherLink, PNG)).status).toBe(200);
    }
  });

  it('takes no files from someone who is no longer allowed, by member ID or email', async () => {
    const remote = await startRemote();
    const link = await linkWith(remote, await accessToken(remote));
    for (const [allowed, status] of [['abc123', 200], ['ada@example.com', 200], ['someone-else', 403]] as const) {
      await remote.restart({ allowedMembers: [allowed] });
      expect([allowed, (await upload(link, PNG)).status]).toEqual([allowed, status]);
    }
    const sent = remote.linkedin.requests.length;
    expect(await upload(link, PNG)).toEqual(expired);
    expect(remote.linkedin.requests).toHaveLength(sent);
  });

  it('gives receipts that only the same account can use, and nobody can change', async () => {
    const remote = await startRemote(PAGE_POSTS);
    remote.linkedin.grantedScope = PAGE_POSTS.scopes.join(',');
    const call = await connected(remote);
    const receipt = (await upload((await call('linkedin_get_upload_link')).data!.url, PNG)).receipt!;
    const publish = (source: string, args: object = {}) => call('linkedin_create_post', { text: 'Hi', images: [{ source }], ...args });
    const refused = (source: string) =>
      `"${source}" is not a code the connector's upload page gave this account, or not all of one. Have the user copy it again there, or get them a new link with linkedin_get_upload_link.`;
    for (const changed of [receipt.replace('photo', 'other'), receipt.slice(0, -1), 'urn:li:image:D1']) expect((await publish(changed)).text).toBe(refused(changed));
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'grace', name: 'Grace Hopper' }));
    expect((await (await connected(remote))('linkedin_create_post', { text: 'Hi', images: [{ source: receipt }] })).text).toBe(refused(receipt));
    remote.linkedin.reset();
    const again = 'Have the user upload it again, with a link for the right one from linkedin_get_upload_link.';
    expect((await publish(receipt, { organization: '77' })).text).toBe(
      `"photo.png" was uploaded for the user themselves to publish, and LinkedIn doesn't take it from the Page https://www.linkedin.com/company/77/. ${again}`,
    );
    const ofPage = (await upload((await call('linkedin_get_upload_link', { organization: '77' })).data!.url, PNG)).receipt!;
    expect((remote.linkedin.requests.findLast(({ url }) => url.pathname === '/rest/images')!.json as Record<string, any>).initializeUploadRequest).toEqual({ owner: 'urn:li:organization:77' });
    expect((await publish(ofPage)).text).toBe(`"photo.png" was uploaded for the Page https://www.linkedin.com/company/77/ to publish, and LinkedIn doesn't take it from the user themselves. ${again}`);
    expect(remote.linkedin.posts).toEqual([]);
    expect((await publish(ofPage, { organization: '77' })).data).toMatchObject({ author: 'urn:li:organization:77' });
    // The same goes for the image of a comment.
    const comment = (organization?: string) => call('linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Look', image: ofPage, organization });
    expect((await comment('78')).text).toBe(
      `"photo.png" was uploaded for the Page https://www.linkedin.com/company/77/ to publish, and LinkedIn doesn't take it from the Page https://www.linkedin.com/company/78/. ${again}`,
    );
    expect((await comment('77')).data).toMatchObject({ actor: 'urn:li:organization:77' });
    expect(remote.linkedin.find('POST', '/rest/socialActions/').map(({ json }) => (json as Record<string, unknown>).content)).toEqual([[{ entity: { image: ofPage.split('/')[0] } }]]);
  });

  it('is a page anyone can open, which runs only its own script', async () => {
    const remote = await startRemote();
    const open = async (query: string) => {
      const response = await fetch(`${remote.base}/upload${query}`);
      return { response, html: await response.text() };
    };
    const { response, html } = await open('?kind=image&count=3');
    const nonce = /<script nonce="([^"]+)">/.exec(html)![1]!;
    expect(response.headers.get('content-security-policy')).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'`,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('<h1>Upload images for your LinkedIn post</h1>');
    expect(html).toContain('accept="image/jpeg,image/png,image/gif,image/webp" aria-label="Choose images" multiple>');
    expect((await open('?kind=image&count=3')).html).not.toContain(nonce);
    const one = (await open('?kind=document&count=3')).html;
    expect(one).toContain('<h1>Upload a document for your LinkedIn post</h1>');
    expect(one).not.toContain(' multiple>');
    // A link that was damaged still leads somewhere.
    expect((await open('?kind=%22%3E%3Cscript%3E&count=x')).html).toContain('<h1>Upload an image for your LinkedIn post</h1>');
  });

  it('is limited per address like the sign-in', async () => {
    const remote = await startRemote({ oauthRateLimit: 1 });
    expect((await fetch(`${remote.base}/upload`)).status).toBe(200);
    expect((await fetch(`${remote.base}/upload`)).status).toBe(429);
  });

  it('is what Claude is told to use for files attached to the chat', async () => {
    const client = await signedInClient(await startRemote());
    expect(client.getInstructions()).toContain('Give the user a page to upload it on with linkedin_get_upload_link, or ask for a link to the file itself.');
    const { tools } = await client.listTools();
    const { description } = tools.find(({ name }) => name === 'linkedin_create_post')!;
    expect(description).toContain('Give each file (source, thumbnail or captions) as an http(s) URL, a code from the page linkedin_get_upload_link leads to or a base64 data: URI (data: URIs up to about 20 MB; use a URL for larger files).');
    const link = async (scopes?: string[]) => (await (await signedInClient(await startRemote(scopes && { scopes }))).listTools()).tools.find(({ name }) => name === 'linkedin_get_upload_link')!.description;
    expect(await link()).toContain('to linkedin_preview_post and linkedin_create_post, in the order the user wants. The files can');
    for (const scope of ['w_member_social_feed', 'w_organization_social']) {
      expect(await link([...DEFAULT_SCOPES, scope])).toContain('in the order the user wants, or that of an image as the image of linkedin_comment_on_post. The files can');
    }
    const connections = tools.find(({ name }) => name === 'linkedin_read_connections')!;
    expect(JSON.stringify(connections.inputSchema)).not.toContain('upload_link');
  });
});

describe('time limits', () => {
  // Only the date: the server and fetch() need their timers.
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T12:00:00Z') }));
  afterEach(() => void vi.useRealTimers());
  const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

  it('takes an approval for 10 minutes after the consent page opened', async () => {
    const remote = await startRemote();
    const submitAfter = async (seconds: number) => {
      const browser = new Browser();
      const { form } = await openConsent(remote, browser);
      pass(seconds);
      return submit(remote, browser, form);
    };
    expect((await submitAfter(600)).status).toBe(302);
    const late = await submitAfter(601);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain('This page has expired');
  });

  it('waits 10 minutes for the user to come back from LinkedIn', async () => {
    const remote = await startRemote();
    const returnAfter = async (seconds: number) => {
      const browser = new Browser();
      const { form } = await openConsent(remote, browser);
      const decided = await submit(remote, browser, form);
      pass(seconds);
      return browser.get(approvedCallback(remote, decided));
    };
    expect((await returnAfter(600)).status).toBe(302);
    const late = await returnAfter(601);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain('Sign-in session expired');
  });

  it('exchanges a code for 5 minutes, and never twice', async () => {
    const remote = await startRemote();
    const { form: inTime } = await obtainCode(remote);
    pass(300);
    expect((await token(remote, inTime)).status).toBe(200);
    // Used codes are forgotten once expired, but not a second before.
    expect((await token(remote, inTime)).body).toEqual({ error: 'invalid_grant', error_description: 'The authorization code was already used.' });
    const { form: late } = await obtainCode(remote);
    pass(301);
    expect((await token(remote, late)).body).toEqual({
      error: 'invalid_grant',
      error_description: 'The authorization code is invalid, expired, or was issued to another client.',
    });
  });

  it('ends a connection when its LinkedIn token does', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    pass(60 * 24 * 60 * 60 - 60);
    expect((await ping(remote, bearer)).status).toBe(200);
    pass(61);
    const response = await ping(remote, bearer);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });
});

describe('a client that leaves during a tool call', () => {
  it('gets nothing published after it left', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    const controller = new AbortController();
    remote.linkedin.on('PUT /', async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return undefined;
    });
    const post = { text: 'Hello', images: [{ source: dataUri('image/png', PNG) }] };
    const request = mcp(remote, bearer, 'tools/call', { name: 'linkedin_create_post', arguments: post }, controller.signal);
    await expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'tool_call', ok: false, error: 'CancelledError' })));
    expect(remote.linkedin.posts).toEqual([]);
  });
});
