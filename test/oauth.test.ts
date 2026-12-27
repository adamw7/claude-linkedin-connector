import { describe, expect, it, vi } from 'vitest';
import { ConfigError, LinkedInOAuthError } from '../src/errors.js';
import { buildAuthorizationUrl, checkClientId, checkCredentials, exchangeAuthorizationCode, parseScopes, refreshAccessToken } from '../src/linkedin/oauth.js';
import { FakeLinkedIn, OAUTH_BASE } from './helpers/fake-linkedin.js';

const linkedin = new FakeLinkedIn();
const app = {
  clientId: 'test-client',
  clientSecret: 'test-secret',
  scopes: ['openid', 'profile', 'w_member_social'],
  oauthBaseUrl: OAUTH_BASE,
  fetch: linkedin.fetch,
};

describe('LinkedIn OAuth helpers', () => {
  it('signs in at the real LinkedIn unless told otherwise, without doubling slashes', async () => {
    expect(buildAuthorizationUrl({ ...app, oauthBaseUrl: undefined }, 'http://localhost:8723/callback', 'xyz')).toMatch(
      /^https:\/\/www\.linkedin\.com\/oauth\/v2\/authorization\?/,
    );
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ access_token: 'li-token' });
    };
    await exchangeAuthorizationCode({ ...app, oauthBaseUrl: undefined, fetch }, 'li-code', 'http://localhost:8723/callback');
    await exchangeAuthorizationCode({ ...app, oauthBaseUrl: `${OAUTH_BASE}//`, fetch }, 'li-code', 'http://localhost:8723/callback');
    expect(urls).toEqual(['https://www.linkedin.com/oauth/v2/accessToken', `${OAUTH_BASE}/oauth/v2/accessToken`]);
  });

  it('builds the authorization URL', () => {
    const url = new URL(buildAuthorizationUrl(app, 'http://localhost:8723/callback', 'xyz'));
    expect(url.origin + url.pathname).toBe(`${OAUTH_BASE}/oauth/v2/authorization`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'test-client',
      redirect_uri: 'http://localhost:8723/callback',
      state: 'xyz',
      scope: 'openid profile w_member_social',
    });
  });

  it('parses comma- or space-separated scopes', () => {
    expect(parseScopes('email,openid, profile w_member_social')).toEqual(['email', 'openid', 'profile', 'w_member_social']);
    expect(parseScopes(undefined)).toEqual([]);
  });

  it('exchanges an authorization code using the client secret', async () => {
    const before = Date.now();
    const tokens = await exchangeAuthorizationCode(app, 'li-code', 'http://localhost:8723/callback');
    expect(tokens.accessToken).toBe('li-token');
    expect(tokens.scopes).toEqual(['email', 'openid', 'profile', 'w_member_social']);
    expect(tokens.expiresAt).toBeGreaterThanOrEqual(before + 5_184_000_000);
    const { headers } = linkedin.requests.at(-1)!;
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('user-agent')).toMatch(/^claude-linkedin-connector\//);
    const form = new URLSearchParams(String(linkedin.requests.at(-1)!.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'authorization_code',
      code: 'li-code',
      redirect_uri: 'http://localhost:8723/callback',
      client_id: 'test-client',
      client_secret: 'test-secret',
    });
  });

  it('refreshes tokens when LinkedIn issued a refresh token', async () => {
    const tokens = await refreshAccessToken(app, 'li-refresh');
    expect(tokens).toMatchObject({ accessToken: 'li-token-refreshed', refreshToken: 'li-refresh-2' });
  });

  it('sends a sign-in code, which LinkedIn takes only once, again just when it never arrived', async () => {
    const failing = (code: string) => {
      const waits: number[] = [];
      let requests = 0;
      const fetch: typeof globalThis.fetch = async () => {
        if (++requests === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
        return Response.json({ access_token: 'li-token' });
      };
      const exchange = exchangeAuthorizationCode({ ...app, fetch, sleep: async (ms) => void waits.push(ms) }, 'li-code', 'http://localhost:8723/callback');
      return { exchange, waits, requests: () => requests };
    };
    const unsent = failing('EAI_AGAIN');
    expect(await unsent.exchange).toMatchObject({ accessToken: 'li-token' });
    expect(unsent.waits).toEqual([500]);
    const broken = failing('ECONNRESET');
    await expect(broken.exchange).rejects.toThrow('fetch failed');
    expect(broken.requests()).toBe(1);
  });

  it('reports LinkedIn OAuth errors', async () => {
    const error = await exchangeAuthorizationCode(app, 'bad-code', 'http://localhost:8723/callback').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedInOAuthError);
    expect(error).toMatchObject({ error: 'invalid_grant' });
  });

  it('falls back to the scopes it asked for when LinkedIn does not list the granted ones', async () => {
    // Fields of other types than LinkedIn documents count as missing.
    const fetch = async () => Response.json({ access_token: 'li-token', scope: ['email'], refresh_token: 7, expires_in: '60' });
    const tokens = await exchangeAuthorizationCode({ ...app, fetch }, 'li-code', 'http://localhost:8723/callback');
    expect(tokens).toEqual({ accessToken: 'li-token', scopes: ['openid', 'profile', 'w_member_social'], expiresAt: undefined, refreshToken: undefined, refreshTokenExpiresAt: undefined });
  });

  it.each<[string, () => Response, string, string | undefined]>([
    ['a page from a proxy', () => new Response('<h1>502 Bad Gateway</h1>', { status: 502 }), 'http_502', '502 Bad Gateway'],
    ['a page that says nothing', () => new Response('<html></html>', { status: 502 }), 'http_502', undefined],
    ['an empty answer', () => new Response('', { status: 503 }), 'http_503', undefined],
    ['a blank answer', () => new Response(' \n', { status: 502 }), 'http_502', undefined],
    ['a text that ends in a line break', () => new Response('no healthy upstream\n', { status: 503 }), 'http_503', 'no healthy upstream'],
    ['a blank description', () => Response.json({ error: 'invalid_request', error_description: ' ' }, { status: 400 }), 'invalid_request', undefined],
    ['a description with blanks around it', () => Response.json({ error: 'invalid_request', error_description: ' No such code\n' }, { status: 400 }), 'invalid_request', 'No such code'],
    ['a success without a token', () => Response.json({ expires_in: 60 }), 'http_200', '{"expires_in":60}'],
    ['an error code without a description', () => Response.json({ error: 'invalid_grant' }, { status: 400 }), 'invalid_grant', undefined],
  ])('reports %s from the token endpoint', async (_, answer, code, description) => {
    const error = await exchangeAuthorizationCode({ ...app, fetch: async () => answer() }, 'li-code', 'http://localhost:8723/callback').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedInOAuthError);
    expect(error).toMatchObject({ error: code, description, message: description ? `${code}: ${description}` : code });
  });

  describe('checkCredentials', () => {
    const CHECK = 'Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.';

    it('asks LinkedIn about a made-up token as the app', async () => {
      const fake = new FakeLinkedIn();
      await expect(checkCredentials({ ...app, fetch: fake.fetch })).resolves.toBeUndefined();
      expect(fake.requests).toHaveLength(1);
      const { method, url, headers, body } = fake.requests[0]!;
      expect(`${method} ${url.href}`).toBe(`POST ${OAUTH_BASE}/oauth/v2/introspectToken`);
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
      expect(Object.fromEntries(new URLSearchParams(String(body)))).toEqual({ token: 'credentials-check', client_id: 'test-client', client_secret: 'test-secret' });
    });

    it('finds a Client Secret in place of the Client ID, without quoting it', () => {
      for (const clientId of [undefined, 'test-client', 'my-WPL_app']) expect(() => checkClientId(clientId)).not.toThrow();
      expect(() => checkClientId('WPL_AP1.secret')).toThrow(
        new ConfigError(
          '"LinkedIn Client ID" (LINKEDIN_CLIENT_ID) is set to a Client Secret, so the two may be swapped. The Client ID is the shorter code above it ' +
            'on the Auth tab of your LinkedIn app at https://www.linkedin.com/developers/apps. Correct it where you entered it, then restart Claude or the connector.',
        ),
      );
    });

    it('throws when LinkedIn refuses the Client ID or the Client Secret', async () => {
      const unknown = await checkCredentials({ ...app, clientId: 'mistyped' }).catch((e: unknown) => e);
      expect(unknown).toBeInstanceOf(LinkedInOAuthError);
      expect(unknown).toMatchObject({ status: 400, refusedCredentials: true, message: `invalid_client_id: The passed in client_id is invalid "mistyped". ${CHECK}` });
      const wrong = await checkCredentials({ ...app, clientSecret: 'mistyped' }).catch((e: unknown) => e);
      expect(wrong).toMatchObject({ status: 401, refusedCredentials: true, message: `invalid_client: Client authentication failed. ${CHECK}` });
    });

    it.each([
      ['any other refusal', async () => Response.json({ error: 'invalid_request', error_description: 'No such token' }, { status: 401 })],
      ['an error page', async () => new Response('<html>Bad gateway</html>', { status: 502 })],
      ['no answer', async () => Promise.reject(new TypeError('fetch failed'))],
    ])('leaves it to the sign-in after %s', async (_label, fetch) => {
      await expect(checkCredentials({ ...app, fetch })).resolves.toBeUndefined();
    });

    it('waits at most five seconds for an answer', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      await checkCredentials(app);
      expect(timeout.mock.calls).toEqual([[5_000]]);
      timeout.mockRestore();
    });
  });

  it("keeps LinkedIn's ID for a request it refused", async () => {
    const fetch = async () => Response.json({ error: 'server_error' }, { status: 500, headers: { 'x-li-uuid': 'li-1' } });
    const error = await exchangeAuthorizationCode({ ...app, fetch }, 'li-code', 'http://localhost:8723/callback').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 500, requestId: 'li-1' });
  });

  it('cuts a long error page down to 300 characters', async () => {
    const page = `<html>${'x'.repeat(293)}${'😀'.repeat(100)}</html>`;
    const error = await exchangeAuthorizationCode({ ...app, fetch: async () => new Response(page, { status: 500 }) }, 'li-code', 'http://localhost:8723/callback').catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ error: 'http_500', description: `${'x'.repeat(293)}${'😀'.repeat(7)}` });
  });

  it('says which settings to check when LinkedIn rejects the app credentials', async () => {
    const error = await exchangeAuthorizationCode({ ...app, clientSecret: 'mistyped' }, 'li-code', 'http://localhost:8723/callback').catch((e: unknown) => e);
    expect(error).toMatchObject({
      error: 'invalid_client',
      message: "invalid_client: Client authentication failed. Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.",
    });
    // Also when LinkedIn gives no description.
    const bare = async () => Response.json({ error: 'invalid_client' }, { status: 401 });
    const undescribed = await exchangeAuthorizationCode({ ...app, fetch: bare }, 'li-code', 'http://localhost:8723/callback').catch((e: unknown) => e);
    expect(undescribed).toMatchObject({
      error: 'invalid_client',
      message: 'invalid_client: Client authentication failed. Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.',
    });
  });
});
