import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConfig } from '../../src/config.js';
import { DEFAULT_SCOPES } from '../../src/linkedin/scopes.js';
import { fetchFailed } from '../helpers/fake-linkedin.js';
import { approve, authorizeUrl, Browser, connect, obtainCode, pkce, postJson, REDIRECT, register, registerClient, token } from '../helpers/oauth-client.js';
import { accessToken, approvedCallback, basic, logged, mcp, openConsent, ping, profile, refusals, type Remote, startRemote, submit } from '../helpers/remote.js';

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

  it('has the log say why an access token no longer counts, and whose it was', async () => {
    const remote = await startRemote();
    const [revoked, kept] = [await connect(remote), await connect(remote)];
    expect((await revoke(remote, { token: revoked.bearer, client_id: revoked.clientId })).status).toBe(200);
    // Every client begins without a token, and a connection that counts has nothing to explain.
    expect((await postJson(remote.mcpUrl, {})).status).toBe(401);
    expect((await ping(remote, kept.bearer)).status).toBe(200);
    expect(refusals(remote)).toEqual([]);

    for (const bearer of [revoked.bearer, 'made-up']) expect((await ping(remote, bearer)).status).toBe(401);
    await remote.restart({ allowedMembers: ['someone-else'] });
    const response = await ping(remote, kept.bearer);
    expect(response.status).toBe(401);
    const refusal = { path: '/mcp', error: 'invalid_token' };
    expect(refusals(remote)).toEqual([
      { ...refusal, reason: 'This connection to LinkedIn has ended. Connect again', member: 'abc123', clientId: revoked.clientId },
      { ...refusal, reason: 'Invalid access token' },
      { ...refusal, reason: 'This LinkedIn account is no longer allowed', member: 'abc123', clientId: kept.clientId },
    ]);
    expect(logged(remote, 'oauth_refused').at(-1)).toMatchObject({ level: 'warn', requestId: response.headers.get('x-request-id') });
    for (const secret of [revoked.bearer, kept.bearer, 'made-up']) expect(JSON.stringify(remote.logs)).not.toContain(secret);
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
