import { Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoopbackLogin, validateLoopbackRedirect, type LoopbackLoginHandle } from '../src/auth/loopback-login.js';
import { ConfigError, UserInputError } from '../src/errors.js';
import { escapeHtml } from '../src/html.js';
import type { LinkedInTokens } from '../src/linkedin/oauth.js';
import { FakeLinkedIn, OAUTH_BASE } from './helpers/fake-linkedin.js';
import { callbackUrl, freePort, serve } from './helpers/http.js';

const pending: LoopbackLoginHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  // Finish any flow a test left open so its listener is released.
  await Promise.all(pending.splice(0).map((flow) => fetch(callback(flow, { error: 'cleanup' })).catch(() => {})));
});

const callback = (flow: LoopbackLoginHandle, params: Record<string, string>) => callbackUrl(flow.authorizationUrl, params);

async function login(
  options: { onTokens?: (tokens: LinkedInTokens) => Promise<string | undefined>; timeoutMs?: number; host?: string; port?: number; scopes?: string[] } = {},
) {
  const linkedin = new FakeLinkedIn();
  const port = options.port ?? (await freePort());
  const received: LinkedInTokens[] = [];
  const scopes = options.scopes ?? ['openid', 'w_member_social'];
  const app = { clientId: 'test-client', clientSecret: 'test-secret', scopes, oauthBaseUrl: OAUTH_BASE, fetch: linkedin.fetch };
  const loopback = new LoopbackLogin({
    app,
    redirectUri: `http://${options.host ?? '127.0.0.1'}:${port}/callback`,
    onTokens:
      options.onTokens ??
      (async (tokens) => {
        received.push(tokens);
        return 'Ada <Lovelace>';
      }),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { app, loopback, linkedin, port, received };
}

/** A sign-in that waits for the browser. */
async function started(options?: Parameters<typeof login>[0]) {
  const signIn = await login(options);
  const flow = await signIn.loopback.start();
  pending.push(flow);
  return { ...signIn, flow };
}

describe('validateLoopbackRedirect', () => {
  it('accepts loopback http URIs with an explicit port', () => {
    for (const uri of ['http://localhost:8765/callback', 'http://127.0.0.1:1/cb', 'http://[::1]:9000/']) {
      expect(validateLoopbackRedirect(uri).href).toBe(new URL(uri).href);
    }
  });

  it('rejects everything else', () => {
    for (const uri of ['not a url', 'https://localhost:8765/cb', 'http://example.com:8765/cb', 'http://localhost/cb', 'http://localhost:0/cb']) {
      expect(() => validateLoopbackRedirect(uri), uri).toThrow(ConfigError);
    }
    // Named as the Claude Desktop extension's settings show it, and as the variable.
    expect(() => validateLoopbackRedirect('not a url')).toThrow('"Redirect URL" (LINKEDIN_REDIRECT_URI) "not a url" is not a valid URL.');
    expect(() => validateLoopbackRedirect('http://localhost/cb')).toThrow(
      '"Redirect URL" (LINKEDIN_REDIRECT_URI) must look like http://localhost:<port>/<path> (got "http://localhost/cb").',
    );
  });
});

describe('LoopbackLogin', () => {
  it("doesn't start, nor take the port, while LinkedIn refuses the app's credentials", async () => {
    const { app, loopback, linkedin, port } = await login();
    app.clientId = 'mistyped';
    await expect(loopback.start()).rejects.toThrow('invalid_client_id: The passed in client_id is invalid "mistyped". Check that the Client ID');
    await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow();
    // The next start asks again: a new Client Secret, say, may take a moment to work.
    app.clientId = 'test-client';
    const flow = await loopback.start();
    pending.push(flow);
    // Joining the sign-in that waits doesn't.
    await loopback.start();
    expect(linkedin.find('POST', '/oauth/v2/introspectToken')).toHaveLength(2);
  });

  it('builds the LinkedIn authorization URL', async () => {
    const { flow, port } = await started();
    const url = new URL(flow.authorizationUrl);
    expect(url.origin + url.pathname).toBe(`${OAUTH_BASE}/oauth/v2/authorization`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'test-client',
      redirect_uri: `http://127.0.0.1:${port}/callback`,
      scope: 'openid w_member_social',
    });
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flow.expiresAt).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it('reuses the flow already waiting for the browser', async () => {
    const { flow: first, loopback } = await started();
    expect(await loopback.start()).toBe(first);
  });

  it('shares one listener between concurrent starts', async () => {
    const { loopback } = await login();
    const [first, second] = await Promise.all([loopback.start(), loopback.start()]);
    pending.push(first);
    expect(second).toBe(first);
  });

  it('exchanges the code, escapes the member name and closes the listener', async () => {
    const { flow, loopback, received, linkedin } = await started();

    const notFound = await fetch(callback(flow, { code: 'li-code' }).replace('/callback', '/elsewhere'));
    expect(notFound.status).toBe(404);
    const missing = await fetch(callback(flow, {}));
    expect(missing.status).toBe(400);
    const missingPage = await missing.text();
    expect(missingPage).toContain(
      '<h1>LinkedIn did not return an authorization code</h1><p>To try again, close this tab and ask Claude to connect your LinkedIn account.</p>',
    );
    expect(missingPage).toContain('<svg class="outcome problem"');

    const response = await fetch(callback(flow, { code: 'li-code' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const connected = await response.text();
    expect(connected).toContain('Connected to LinkedIn as <strong>Ada &#60;Lovelace&#62;</strong>');
    expect(connected).toContain('<title>Connected to LinkedIn</title>');
    expect(connected).toContain('<svg class="outcome success"');
    expect(await flow.completion).toBe('Ada <Lovelace>');
    expect(received).toEqual([expect.objectContaining({ accessToken: 'li-token', scopes: ['email', 'openid', 'profile', 'w_member_social'] })]);
    expect(new URLSearchParams(String(linkedin.find('POST', '/oauth/v2/accessToken')[0]!.body)).get('redirect_uri')).toBe(
      new URL(flow.authorizationUrl).searchParams.get('redirect_uri'),
    );

    await expect(fetch(callback(flow, { code: 'li-code' }))).rejects.toThrow();
    // A finished flow is not reused.
    const next = await loopback.start();
    pending.push(next);
    expect(next).not.toBe(flow);
  });

  it('says it connected without naming anyone when the member has no name', async () => {
    const { flow } = await started({ onTokens: async () => undefined });
    const response = await fetch(callback(flow, { code: 'li-code' }));
    expect(await response.text()).toContain('<h1>Connected to LinkedIn</h1>');
    expect(await flow.completion).toBeUndefined();
  });

  it('rejects callbacks with the wrong state without ending the flow', async () => {
    const { flow, loopback } = await started();
    const response = await fetch(callback(flow, { code: 'li-code', state: 'forged' }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('This sign-in link has expired');
    expect(await loopback.start()).toBe(flow);
  });

  it('answers requests whose path is not a valid URL without ending the flow', async () => {
    const { flow, loopback, port } = await started();
    // Node accepts request targets such as `//[` that don't parse as URLs; one used to crash the whole server.
    const response = await fetch(`http://127.0.0.1:${port}//[`);
    expect(response.status).toBe(404);
    expect(await loopback.start()).toBe(flow);
  });

  it('reports a failed code exchange', async () => {
    const { flow } = await started();
    const response = await fetch(callback(flow, { code: 'bad-code' }));
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain('LinkedIn sign-in failed');
    expect(body).toContain('</p><p>To try again, close this tab and ask Claude to connect your LinkedIn account.</p>');
    await expect(flow.completion).rejects.toThrow(/invalid_grant/);
  });

  it('says that LinkedIn could not be reached, rather than just "fetch failed"', async () => {
    const { flow, app, loopback, linkedin } = await started();
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND www.linkedin.com'), { code: 'ENOTFOUND' });
    app.fetch = async (input, init) => {
      if (String(input).endsWith('/oauth/v2/accessToken')) throw new TypeError('fetch failed', { cause });
      return linkedin.fetch(input, init);
    };
    const message = 'Could not reach LinkedIn (ENOTFOUND). Check the internet connection and try again.';
    expect(await (await fetch(callback(flow, { code: 'li-code' }))).text()).toContain(`<h1>LinkedIn sign-in failed</h1><p>${message}</p>`);
    await expect(flow.completion).rejects.toMatchObject({ message, cause: { cause } });
    expect(loopback.lastError?.message).toBe(message);
  });

  it('reports failures to store the tokens', async () => {
    const { flow } = await started({
      onTokens: async () => {
        throw new Error('disk <full>');
      },
    });
    const response = await fetch(callback(flow, { code: 'li-code' }));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('disk &#60;full&#62;');
    await expect(flow.completion).rejects.toThrow('disk <full>');
  });

  it('answers a callback that arrives again during the code exchange with its outcome, rather than failing the sign-in', async () => {
    const stored = Promise.withResolvers<void>();
    const storing = Promise.withResolvers<void>();
    const { flow, loopback, linkedin } = await started({
      onTokens: async () => {
        storing.resolve();
        await stored.promise;
        return 'Ada';
      },
    });
    const first = fetch(callback(flow, { code: 'li-code' }));
    await storing.promise;
    // The page reloaded mid-exchange: LinkedIn would refuse its code, already used.
    const again = fetch(callback(flow, { code: 'li-code-again' }));
    // Another tab of the same page, in which the user cancels, or that comes back with nothing.
    const cancelled = fetch(callback(flow, { error: 'user_cancelled_authorize' }));
    const empty = fetch(callback(flow, {}));
    await new Promise((resolve) => setTimeout(resolve, 50));
    stored.resolve();
    for (const response of await Promise.all([first, again, cancelled, empty])) {
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Connected to LinkedIn as <strong>Ada</strong>');
    }
    expect(await flow.completion).toBe('Ada');
    expect(loopback.lastError).toBeUndefined();
    expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
  });

  it('finishes with the address the browser ended on, however much of it was copied', async () => {
    for (const copied of [
      (address: string) => address,
      (address: string) => `  ${address.replace('http://', '')}#_=_\n`,
      (address: string) => address.replace(/^[^?]*\?/, ''),
    ]) {
      const { flow, loopback, received, port } = await started();
      expect(await loopback.finish(copied(callback(flow, { code: 'li-code' })))).toBe('Ada <Lovelace>');
      expect(received).toMatchObject([{ accessToken: 'li-token' }]);
      expect(await flow.completion).toBe('Ada <Lovelace>');
      await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow('fetch failed');
    }
  });

  it('goes on waiting after an address that is not its own', async () => {
    const { flow, loopback, port } = await started();
    const wrong = new UserInputError(
      `That is not the address this sign-in ends on, which starts with http://127.0.0.1:${port}/callback?. ` +
        "After approving access on LinkedIn's page, copy the whole address of the page that can't be reached from the browser's address bar.",
    );
    const { searchParams } = new URL(flow.authorizationUrl);
    for (const address of ['', 'https://www.linkedin.com/feed/', `http://127.0.0.1:${port}/callback?code=li-code&state=other`, `http://127.0.0.1:${port}/callback?state=${searchParams.get('state')}`]) {
      await expect(loopback.finish(address), address).rejects.toThrow(wrong);
    }
    expect(await loopback.finish(callback(flow, { code: 'li-code' }))).toBe('Ada <Lovelace>');
    await expect(loopback.finish(callback(flow, { code: 'li-code' }))).rejects.toThrow(
      new UserInputError('No LinkedIn sign-in is waiting for this address: it was finished, or took longer than 10 minutes. Start a new one, and use the address that one ends on.'),
    );
  });

  it('fails with the reason in the address, or that LinkedIn gives for its code', async () => {
    const declined = await started();
    await expect(declined.loopback.finish(callback(declined.flow, { error: 'user_cancelled_login', error_description: 'The user cancelled' }))).rejects.toThrow(
      'LinkedIn sign-in was not completed: The user cancelled',
    );
    const used = await started();
    await expect(used.loopback.finish(callback(used.flow, { code: 'used' }))).rejects.toThrow('invalid_grant');
    expect(used.loopback.lastError?.message).toContain('invalid_grant');
  });

  it('escapes LinkedIn error descriptions', async () => {
    const { flow } = await started();
    const response = await fetch(callback(flow, { error: 'access_denied', error_description: '<script>x</script>' }));
    expect(await response.text()).toContain('<p>&#60;script&#62;x&#60;/script&#62;</p><p>To try again, close this tab and ask Claude to connect your LinkedIn account.</p>');
    await expect(flow.completion).rejects.toThrow('LinkedIn sign-in was not completed: <script>x</script>');
  });

  it('says what to do when the LinkedIn app lacks the product for a scope', async () => {
    const apps = 'https://www.linkedin.com/developers/apps';
    const refused = async (scope: string, features = ['w_member_social_feed', 'w_organization_social']) => {
      const { flow } = await started({ scopes: ['openid', 'profile', 'w_member_social', ...features, 'r_ads'] });
      // As LinkedIn sends it, quotes HTML-escaped.
      const description = `Scope &quot;${scope}&quot; is not authorized for your application`;
      const response = await fetch(callback(flow, { error: 'unauthorized_scope_error', error_description: description }));
      expect(response.status).toBe(400);
      const error = await flow.completion.catch((reason: Error) => reason.message);
      const body = await response.text();
      // The address of the apps is a link, in a new tab: this page can't be loaded again.
      const link = `<a href="${apps}" target="_blank" rel="noreferrer">${apps}</a>`;
      expect(body).toContain(`<p>${escapeHtml(String(error).replace('LinkedIn sign-in was not completed: ', '')).replace(apps, link)}</p>`);
      // Trying again before the app is changed would fail the same way.
      expect(body).not.toContain('To try again');
      return error;
    };
    const message = (scope: string, help: string) => `LinkedIn sign-in was not completed: Scope "${scope}" is not authorized for your application. ${help}`;
    const other = 'You can only apply for that with an app without other products: if you have one with it, enter the Client ID and Client Secret of that. ';
    expect(await refused('w_member_social_feed')).toBe(
      message(
        'w_member_social_feed',
        `Your LinkedIn app doesn't have the Community Management API product, which "Comments and reactions" needs. ${other}` +
          'Otherwise turn that off (LINKEDIN_COMMENTS, or remove w_member_social_feed from LINKEDIN_SCOPES). Then sign in again.',
      ),
    );
    expect(await refused('w_member_social')).toBe(
      message(
        'w_member_social',
        `Your LinkedIn app doesn't have the Community Management API product, which "Comments and reactions", "Post as LinkedIn Pages" need. ${other}` +
          'Otherwise turn that off (LINKEDIN_COMMENTS, LINKEDIN_PAGES, or remove w_member_social_feed, w_organization_social from LINKEDIN_SCOPES). Then sign in again.',
      ),
    );
    expect(await refused('r_basicprofile', ['r_basicprofile'])).toBe(
      message('r_basicprofile', `Your LinkedIn app doesn't have the Community Management API product, which r_basicprofile needs. ${other}Otherwise remove r_basicprofile from LINKEDIN_SCOPES. Then sign in again.`),
    );
    expect(await refused('w_member_social', [])).toBe(message('w_member_social', `Your LinkedIn app doesn't have the Share on LinkedIn product: add it at ${apps}, then sign in again.`));
    // LinkedIn doesn't add these to an app for the settings that are on.
    expect(await refused('openid')).toBe(
      message(
        'openid',
        "Your LinkedIn app doesn't have the Sign In with LinkedIn using OpenID Connect product, which an app with the Community Management API can't have. " +
          'Take openid, profile and email out of LINKEDIN_SCOPES and add r_basicprofile, or, if setup added the connector, run it again with --yes and the options of what you use, such as --comments. Then sign in again.',
      ),
    );
    expect(await refused('openid', [])).toBe(
      message(
        'openid',
        `Your LinkedIn app doesn't have the Sign In with LinkedIn using OpenID Connect product: add it at ${apps}, then sign in again. ` +
          'If you can\'t, as the app has the Community Management API, set LINKEDIN_SCOPES to "r_basicprofile w_member_social" instead.',
      ),
    );
    expect(await refused('r_ads')).toBe(
      'LinkedIn sign-in was not completed: Scope "r_ads" is not authorized for your application. ' +
        `Your LinkedIn app doesn't have the product that grants r_ads: add that product at ${apps}, or remove r_ads from LINKEDIN_SCOPES; then sign in again.`,
    );
  });

  it('gives up after the timeout', async () => {
    const { flow } = await started({ timeoutMs: 50 });
    await expect(flow.completion).rejects.toThrow(/timed out/);
  });

  it.each([
    ['worked', undefined],
    ['failed', new Error('The disk is full.')],
  ])('waits for a sign-in the user has approved in time, and reports that it %s', async (_how, failure) => {
    const storing = Promise.withResolvers<void>();
    const stored = Promise.withResolvers<string>();
    const { flow, loopback, linkedin } = await started({
      timeoutMs: 200,
      onTokens: () => {
        storing.resolve();
        return stored.promise;
      },
    });
    const response = fetch(callback(flow, { code: 'li-code' }));
    await storing.promise;
    // Long enough for its timer to fire, after which another start still joins it.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, flow.expiresAt - Date.now()) + 50));
    expect(await loopback.start()).toBe(flow);
    if (failure) stored.reject(failure);
    else stored.resolve('Ada');
    const outcome = await flow.completion.catch((error: unknown) => error);
    expect(outcome).toBe(failure ?? 'Ada');
    expect(loopback.lastError).toBe(failure);
    expect((await response).status).toBe(failure ? 500 : 200);
    expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
    // It is over: the next start is a new one.
    const next = await loopback.start();
    pending.push(next);
    expect(next).not.toBe(flow);
  });

  it('replaces a sign-in that expired while the computer slept, when its timer has not fired', async () => {
    const { flow: first, loopback } = await started();
    vi.spyOn(Date, 'now').mockReturnValue(first.expiresAt);
    const second = await loopback.start();
    pending.push(second);
    expect(second.authorizationUrl).not.toBe(first.authorizationUrl);
    await expect(first.completion).rejects.toThrow('LinkedIn sign-in timed out. Start it again.');
    // The first one's failure is not the second one's, which goes on waiting.
    expect(loopback.lastError).toBeUndefined();
    vi.restoreAllMocks();
    expect(await loopback.start()).toBe(second);
  });

  describe('the addresses it listens on', () => {
    /**
     * Notes the addresses listened on from now on, and answers for ::1 on 127.0.0.1, as many containers have no IPv6.
     * Listening on `refused` fails with `code`.
     */
    function listeners(refused?: string, code?: string): string[] {
      const addresses: string[] = [];
      const listen = Server.prototype.listen as (this: Server, port: number, host: string) => Server;
      vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, port: number, host: string) {
        addresses.push(host);
        if (host !== refused) return host === '::1' ? listen.call(this, 0, '127.0.0.1') : listen.call(this, port, host);
        process.nextTick(() => this.emit('error', Object.assign(new Error(`listen ${code}`), { code })));
        return this;
      } as never);
      return addresses;
    }

    it.each([
      ['localhost', ['127.0.0.1', '::1']],
      ['127.0.0.1', ['127.0.0.1']],
      ['[::1]', ['::1']],
    ])('are those a browser may take %s for', async (host, expected) => {
      const { loopback } = await login({ host, timeoutMs: 20 });
      const addresses = listeners();
      const flow = await loopback.start();
      expect(addresses).toEqual(expected);
      // Which stops listening.
      await expect(flow.completion).rejects.toThrow('timed out');
    });

    it.each(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])('leave out ::1 for localhost where there is no IPv6 (%s)', async (code) => {
      const { loopback } = await login({ host: 'localhost' });
      listeners('::1', code);
      const flow = await loopback.start();
      expect(await (await fetch(callback(flow, { code: 'li-code' }))).text()).toContain('Connected to LinkedIn');
      expect(await flow.completion).toBe('Ada <Lovelace>');
    });

    it('are all needed otherwise: a program on one of them could get the code', async () => {
      const { loopback, port } = await login({ host: 'localhost' });
      listeners('::1', 'EADDRINUSE');
      await expect(loopback.start()).rejects.toThrow(
        new ConfigError(
          `Port ${port} is already in use, so the sign-in callback cannot listen on http://localhost:${port}. ` +
            'Another LinkedIn sign-in may be waiting (for example in another Claude window or terminal): finish it or close it and try again. ' +
            'Otherwise free the port, or set "Redirect URL" (LINKEDIN_REDIRECT_URI) to another localhost port and add it to your LinkedIn app\'s authorized redirect URLs.',
        ),
      );
      // It lets go of the one it had.
      await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow('fetch failed');
    });

    it.each([
      ['127.0.0.1', 'EADDRNOTAVAIL'],
      ['::1', 'EACCES'],
    ])('are reported as they fail for any other reason (%s: %s)', async (address, code) => {
      const { loopback } = await login({ host: 'localhost' });
      listeners(address, code);
      await expect(loopback.start()).rejects.toThrow(expect.objectContaining({ message: `listen ${code}`, code }));
    });
  });

  it('explains when the callback port is taken', async () => {
    const busy = await serve((_req, res) => res.end());
    const { loopback } = await login({ port: Number(new URL(busy.url).port) });
    await expect(loopback.start()).rejects.toThrow(/Port \d+ is already in use/);
    await expect(loopback.start()).rejects.toThrow('or set "Redirect URL" (LINKEDIN_REDIRECT_URI) to another localhost port');
  });
});
