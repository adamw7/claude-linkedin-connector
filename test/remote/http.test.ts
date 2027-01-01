import { connect as connectTo } from 'node:net';
import { text } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { loadRemoteConfig } from '../../src/config.js';
import { ConfigError } from '../../src/errors.js';
import { ApiVersion } from '../../src/linkedin/versions.js';
import { createRemoteApp } from '../../src/remote/app.js';
import { HOMEPAGE } from '../../src/version.js';
import { MEMBER } from '../helpers/fake-linkedin.js';
import { postSlowly } from '../helpers/http.js';
import { authorizeUrl, jsonOf, postJson, REDIRECT, register } from '../helpers/oauth-client.js';
import { accessToken, getWithHost, logged, mcp, MCP_ACCEPT, ping, type Remote, rpcError, startRemote } from '../helpers/remote.js';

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

  it('has browsers come back over https only, where no other server can share its host', async () => {
    const policies = async (publicUrl: string) => {
      const remote = await startRemote({ publicUrl: new URL(publicUrl), oauthRateLimit: 0 });
      return Promise.all(['/', '/authorize', '/healthz'].map(async (path) => (await fetch(`${remote.base}${path}`, { redirect: 'manual' })).headers.get('strict-transport-security')));
    };
    const year = 'max-age=31536000';
    expect(await policies('https://linkedin-mcp.example.com')).toEqual([year, year, year]);
    for (const shared of ['https://linkedin-mcp.example.com:8443', 'https://localhost', 'http://localhost', 'http://localhost:3000']) expect(await policies(shared), shared).toEqual([null, null, null]);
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

  const LARGE = 24 * 1024 * 1024;
  /** A photo, which fits besides that, but not in the 30 MB one account can have. */
  const PHOTO = 9 * 1024 * 1024;
  const postLarge = (remote: Remote, bearer: string, size = LARGE) =>
    mcp(remote, bearer, 'tools/call', { name: 'linkedin_get_profile', arguments: {}, _meta: { padding: 'x'.repeat(size) } });
  /** Has the server work on a large request from `bearer` until `answer` is called. */
  async function largeUnderWay(remote: Remote, bearer: string) {
    const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    remote.linkedin.on('/', async () => {
      asked.resolve();
      await answered.promise;
      return undefined;
    });
    const first = postLarge(remote, bearer);
    await asked.promise;
    return { first, answer: answered.resolve };
  }
  /** Access tokens of two people. */
  async function twoPeople(remote: Remote) {
    const ada = await accessToken(remote);
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'grace' }));
    const grace = await accessToken(remote);
    remote.linkedin.reset();
    return { ada, grace };
  }
  const tooMany = rpcError('You have too many large requests under way. Try again once they are done, or pass large images, documents or videos as an http(s) URL instead of a data: URI.');

  it('takes 30 MB of large requests at a time from one account', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    const { first, answer } = await largeUnderWay(remote, bearer);
    expect(await jsonOf(await postLarge(remote, bearer, PHOTO))).toEqual({ status: 429, body: tooMany });
    // Others are served as ever.
    expect((await ping(remote, bearer)).status).toBe(200);
    answer();
    expect((await first).status).toBe(200);
  });

  it('keeps nobody waiting for a large request that comes in slowly', async () => {
    const remote = await startRemote();
    const { ada, grace } = await twoPeople(remote);
    const { write } = await postSlowly(remote.mcpUrl.href, 30 * 1024 * 1024, { Authorization: `Bearer ${ada}`, 'Content-Type': 'application/json' });
    write(Buffer.from('{'));
    expect((await postLarge(remote, ada, PHOTO)).status).toBe(429);
    expect((await postLarge(remote, grace, PHOTO)).status).toBe(200);
  });

  it('has the large requests of other accounts wait, for 20 seconds at most', async () => {
    const remote = await startRemote();
    const { ada, grace } = await twoPeople(remote);
    const { first, answer } = await largeUnderWay(remote, ada);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const waiting = postLarge(remote, grace);
      const wait = () => timers.mock.calls.find(([, ms]) => ms === 20_000);
      await vi.waitFor(() => expect(wait()).toBeDefined());
      // The time is up.
      wait()![0]();
      expect(await jsonOf(await waiting)).toEqual({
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
