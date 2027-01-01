import { describe, expect, it } from 'vitest';
import { CLAUDE_REDIRECT_URIS } from '../../src/config.js';
import { COMMUNITY_SCOPES, DEFAULT_SCOPES } from '../../src/linkedin/scopes.js';
import { WORDINGS } from '../../src/mcp/wording/index.js';
import { FetchError } from '../../src/net/safe-fetch.js';
import { fetchFailed, MEMBER } from '../helpers/fake-linkedin.js';
import { approve, authorizeUrl, Browser, destination, obtainCode, postJson, REDIRECT, register, registerClient, token } from '../helpers/oauth-client.js';
import { accessToken, approvedCallback, logged, openConsent, ping, refusals, startRemote, submit } from '../helpers/remote.js';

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
    const basicProfile = 'See your name, headline, profile photo and the address of your profile';
    expect(await consent(COMMUNITY_SCOPES)).toEqual([basicProfile, basics[1]]);
    expect(await consent([...DEFAULT_SCOPES, 'r_basicprofile'])).toEqual([basics[0], basicProfile, basics[1]]);
    const pages = 'Post, comment and react as LinkedIn Pages you administer, and turn comments on their posts off, which deletes them, and on again';
    // Said once, and also when only one of the two scopes is asked for.
    for (const scope of ['w_organization_social', 'w_organization_social_feed']) expect(await consent([...DEFAULT_SCOPES, scope])).toEqual([...basics, pages]);
    expect(await consent([...DEFAULT_SCOPES, 'w_member_social_feed', 'w_organization_social', 'w_organization_social_feed', 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social'])).toEqual([
      ...basics,
      'Comment on and react to posts on your behalf, and take that back',
      'Turn comments on your posts off, which deletes them, and on again',
      pages,
      'See how your posts did',
      'See how many people follow you',
      'See which LinkedIn Pages you have a role on and, of those you administer, how their posts did, how many people follow and visit them, and what those do for a living',
      'Read the posts of LinkedIn Pages you administer, who commented on and reacted to them, and how often their videos were played',
    ]);
  });

  it('asks in the language of the browser, unless the settings name another', async () => {
    const scopes = [...DEFAULT_SCOPES, 'w_member_social_feed'];
    const remote = await startRemote({ scopes });
    const { html } = await openConsent(remote, new Browser('de-AT,de;q=0.9,en;q=0.8'), {}, { client_name: 'Claude & Co' });
    const { pages } = WORDINGS.de;
    expect(html).toContain('<html lang="de">');
    expect(html).toContain('<title>LinkedIn mit Claude &#38; Co verbinden</title>');
    expect(html).toContain('<h1>LinkedIn mit Claude &#38; Co verbinden</h1>');
    expect(html).toContain('<p><strong>Claude &#38; Co</strong> möchte Ihr LinkedIn-Konto über diesen Connector nutzen und kann dann:</p>');
    expect([...html.matchAll(/<li>([^<]*)<\/li>/g)].map((match) => match[1])).toEqual((['profile', 'publish', 'engage', 'commentsOff'] as const).map((capability) => pages.capabilities[capability]));
    expect(html).toContain('<p>LinkedIn bittet Sie, sich anzumelden und den Zugriff zu erlauben, und schickt Sie dann zurück zu <strong>localhost:7777</strong>.</p>');
    for (const text of [`<p class="warning">${pages.onThisComputer}</p>`, `value="deny">${pages.cancel}</button>`, `autofocus>${pages.toLinkedIn}</button>`]) expect(html).toContain(text);
    expect((await openConsent(remote, new Browser('ja'))).html).toContain('<html lang="en">');
    expect((await openConsent(await startRemote({ language: 'it' }), new Browser('de'))).html).toContain('<html lang="it">');
  });

  it('says in that language too why it goes no further', async () => {
    const remote = await startRemote();
    const browser = new Browser('nl');
    const problem = async (response: Response) => [response.status, /<h1>(.*?)<\/h1><p>(.*?)<\/p>/.exec(await response.text())!.slice(1)];
    const { problems } = WORDINGS.nl.pages;
    expect(await problem(await browser.get(`${remote.base}/authorize`))).toEqual([400, problems.incomplete]);
    expect(await problem(await browser.get(authorizeUrl(remote, { client_id: 'unknown' })))).toEqual([400, problems.unknownApp]);
    expect(await problem(await browser.post(`${remote.base}/authorize`, {}))).toEqual([400, problems.expired]);
    expect(await problem(await browser.get(`${remote.base}/oauth/callback?code=x&state=y`))).toEqual([400, problems.signInExpired]);
    const { form } = await openConsent(remote, browser);
    await remote.restart({ allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback'] });
    expect(await problem(await submit(remote, browser, form))).toEqual([400, problems.notAllowed]);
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
    const scopes = [...DEFAULT_SCOPES, 'w_member_social_feed', 'w_organization_social', 'r_ads'];
    const remote = await startRemote({ scopes });
    const clientId = await registerClient(remote);
    const params = { client_id: clientId, state: 'abc' };
    const refuse = async (scope: string) => {
      const back = await approve(new Browser(), authorizeUrl(remote, params), {
        scope: scopes.join(' '),
        // As LinkedIn sends it, quotes HTML-escaped.
        linkedInQuery: { error: 'unauthorized_scope_error', error_description: `Scope &quot;${scope}&quot; is not authorized for your application` },
      });
      expect(back.searchParams.get('error')).toBe('access_denied');
      expect(back.searchParams.get('state')).toBe('abc');
      return back.searchParams.get('error_description');
    };
    expect(await refuse('w_member_social_feed')).toBe(
      "This connector's LinkedIn app doesn't have the Community Management API product. Ask whoever runs the connector to turn off LINKEDIN_COMMENTS until it does.",
    );
    expect(await refuse('w_member_social')).toBe(
      "This connector's LinkedIn app doesn't have the Community Management API product. Ask whoever runs the connector to turn off LINKEDIN_COMMENTS, LINKEDIN_PAGES until it does.",
    );
    expect(await refuse('openid')).toBe(
      "This connector's LinkedIn app doesn't have the Sign In with LinkedIn using OpenID Connect product. Ask whoever runs the connector to " +
        'take openid, profile and email out of LINKEDIN_SCOPES and add r_basicprofile, as an app with the Community Management API has no other product.',
    );
    expect(await refuse('r_ads')).toBe("This connector's LinkedIn app doesn't have the product that grants r_ads. Ask whoever runs the connector to add it.");
    expect(logged(remote, 'linkedin_scope_not_authorized')).toEqual(
      ['w_member_social_feed', 'w_member_social', 'openid', 'r_ads'].map((scope) => ({ level: 'warn', event: 'linkedin_scope_not_authorized', scope, clientId, requestId: expect.any(String) })),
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

  it('signs in with an app that has only the Community Management API', async () => {
    const scopes = [...COMMUNITY_SCOPES, 'w_member_social_feed'];
    const remote = await startRemote({ scopes, allowedMembers: ['abc123'], askApproval: false });
    Object.assign(remote.linkedin, { community: true, grantedScope: scopes.join(',') });
    const { html } = await openConsent(remote, new Browser());
    expect([...html.matchAll(/<li>([^<]*)<\/li>/g)].map((match) => match[1])[0]).toBe('See your name, headline, profile photo and the address of your profile');
    const landing = await approve(new Browser(), authorizeUrl(remote, { client_id: await registerClient(remote) }), { scope: scopes.join(' ') });
    expect(landing.searchParams.get('code')).toBeTruthy();
    expect(remote.linkedin.requests.map(({ url }) => url.pathname)).toEqual(['/oauth/v2/accessToken', '/v2/me']);
    expect(remote.logs.filter((entry) => entry.level === 'warn')).toEqual([]);
    expect(remote.logs).toContainEqual(expect.objectContaining({ event: 'member_authorized', member: 'abc123' }));
    // By the email address, which such an app isn't told, nobody is known.
    const byEmail = await startRemote({ scopes, allowedMembers: ['ada@example.com'] });
    Object.assign(byEmail.linkedin, { community: true, grantedScope: scopes.join(',') });
    const refused = await approve(new Browser(), authorizeUrl(byEmail, { client_id: await registerClient(byEmail) }), { scope: scopes.join(' ') });
    expect(refused.searchParams.get('error_description')).toContain('add your LinkedIn member ID, abc123, to LINKEDIN_ALLOWED_MEMBERS');
  });

  it('logs why LinkedIn did not say who signed in to such an app', async () => {
    const remote = await startRemote({ scopes: COMMUNITY_SCOPES, allowedMembers: ['abc123'] });
    remote.linkedin.grantedScope = COMMUNITY_SCOPES.join(',');
    const landing = await approve(new Browser(), authorizeUrl(remote, { client_id: await registerClient(remote) }), { scope: COMMUNITY_SCOPES.join(' ') });
    // The fake's app has the other products here.
    expect(landing.searchParams.get('code')).toBeTruthy();
    remote.linkedin.refuse('/v2/', 403, 'Not enough permissions');
    await approve(new Browser(), authorizeUrl(remote, { client_id: await registerClient(remote) }), { scope: COMMUNITY_SCOPES.join(' ') });
    expect(remote.logs.filter((entry) => entry.level === 'warn').map(({ event }) => event)).toEqual(['linkedin_userinfo_failed', 'member_not_allowed']);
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
