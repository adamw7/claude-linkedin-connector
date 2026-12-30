import { describe, expect, it } from 'vitest';
import { SIGN_IN_HINT, STILL_CONNECTED_HINT, SWITCH_ACCOUNT_HINT } from '../../src/auth/local-auth.js';
import { LinkedInApiError } from '../../src/errors.js';
import { ADA, call, CHECK_APP, COMMENT_SCOPES, DEFAULT_SCOPES, failsWith, FakeClock, type Harness, harness, localAuth, newHistory, OTHER_COMPUTER, SIGN_IN_OPEN, StubLocalAuth, withWebAndFiles } from '../helpers/connector.js';

withWebAndFiles();

describe('signing in during a call', () => {
  const SIGN_IN = /^You are not signed in to LinkedIn\. The LinkedIn sign-in page is open in your browser; /;
  const callAgain = (tool: string, name = 'Ada Lovelace') => `Signed in to LinkedIn as ${name}. Nothing was done yet: call ${tool} again to continue.`;

  /** Signed out, with a user who approves the sign-in at once. */
  function signedOut(): StubLocalAuth {
    return localAuth({ signedIn: false, signsInAs: ADA, approved: {} });
  }

  /** Signed in as Ada with a token LinkedIn no longer accepts, with a user who approves the sign-in that replaces it at once. */
  async function revoked(options: Parameters<typeof harness>[0] = {}) {
    const auth = localAuth({ member: ADA, approved: { accessToken: 'li-token-2' } });
    auth.rejected = auth.forget;
    const h = await harness({ ...options, auth });
    h.linkedin.validTokens.clear();
    h.linkedin.validTokens.add('li-token-2');
    return { h, auth };
  }
  const tokens = ({ linkedin }: Harness) => linkedin.requests.map(({ method, url, headers }) => `${method} ${url.pathname} ${headers.get('authorization')}`);

  it('goes on with what the user asked for once they have signed in', async () => {
    const auth = signedOut();
    const h = await harness({ auth });
    expect(await call(h, 'linkedin_get_profile')).toMatchObject({ isError: false, data: { name: 'Ada Lovelace' } });
    expect(auth.logins).toBe(1);
    expect(h.events).toEqual([{ tool: 'linkedin_get_profile', ok: true, durationMs: expect.any(Number), error: undefined, approval: undefined }]);
  });

  it('goes on once the user has signed in to grant a feature turned on since, and asks for that only once', async () => {
    const scopes = COMMENT_SCOPES;
    const auth = signedOut();
    auth.signedIn = true;
    auth.approved = { scopes };
    const h = await harness({ auth, scopes, askApproval: true });
    const reaction = { post: 'urn:li:share:9' };
    // This client can't show the connector's question, which comes with whom they signed in as.
    expect((await call(h, 'linkedin_react_to_post', reaction)).text).toContain('React to this LinkedIn post with "like" now, as Ada Lovelace?');
    expect(auth.logins).toBe(1);

    auth.scopes = DEFAULT_SCOPES;
    auth.approved = {};
    expect(await call(h, 'linkedin_react_to_post', reaction)).toEqual(failsWith(
      `Your LinkedIn sign-in predates turning on "Comments and reactions" (LINKEDIN_COMMENTS), so LinkedIn doesn't allow this yet. ${SIGN_IN_HINT}`,
    ));
    expect(auth.logins).toBe(2);
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('has Claude call a tool that publishes again when nobody else tells the user as whom', async () => {
    const h = await harness({ auth: signedOut(), askApproval: false });
    expect(await call(h, 'linkedin_create_post', { text: 'x' })).toEqual(failsWith(callAgain('linkedin_create_post')));
    expect(h.linkedin.requests).toHaveLength(0);
    expect((await call(h, 'linkedin_create_post', { text: 'x' })).isError).toBe(false);
  });

  it('does not publish what the user approved before they signed in without telling Claude as whom', async () => {
    const h = await harness({ auth: signedOut(), askApproval: true });
    const { confirmation } = (await call(h, 'linkedin_preview_post', { text: 'x' })).data!;
    expect(await call(h, 'linkedin_create_post', { text: 'x', confirmation })).toEqual(failsWith(callAgain('linkedin_create_post')));
    expect(h.linkedin.requests).toHaveLength(0);
    expect((await call(h, 'linkedin_create_post', { text: 'x', confirmation })).isError).toBe(false);
  });

  it('replaces a sign-in LinkedIn rejects and goes on from there, with one sign-in for requests sent at once', async () => {
    const { h, auth } = await revoked();
    const images = [{ source: 'photo.png' }, { source: 'photo.png' }];
    expect(await call(h, 'linkedin_create_post', { text: 'x', images })).toMatchObject({ isError: false, data: { author: 'urn:li:person:abc123' } });
    expect(auth.forgotten).toEqual(['li-token']);
    expect(auth.logins).toBe(1);
    const sent = tokens(h);
    expect(sent.filter((request) => request.endsWith(' Bearer li-token'))).toEqual(Array(2).fill('POST /rest/images Bearer li-token'));
    expect(sent.filter((request) => request.startsWith('POST /rest/posts'))).toEqual(['POST /rest/posts Bearer li-token-2']);
  });

  it('does not go on as another member, or as one it cannot compare', async () => {
    const { h, auth } = await revoked();
    auth.signsInAs = { id: 'grace', name: 'Grace Hopper' };
    expect(await call(h, 'linkedin_create_post', { text: 'x' })).toEqual(failsWith(callAgain('linkedin_create_post', 'Grace Hopper')));
    expect(tokens(h)).toEqual(['POST /rest/posts Bearer li-token']);

    const unknown = await revoked();
    unknown.auth.member = undefined;
    unknown.auth.approved = { accessToken: 'li-token-2' };
    expect((await call(unknown.h, 'linkedin_get_profile')).text).toBe('Signed in to LinkedIn. Nothing was done yet: call linkedin_get_profile again to continue.');
    expect(tokens(unknown.h)).toEqual(['GET /v2/userinfo Bearer li-token']);
  });

  it('goes on with the sign-in that has replaced the rejected one since, or has the user sign in when none has', async () => {
    // Another call, or another Claude window, was the first to find out that the sign-in was revoked.
    const { h, auth } = await revoked();
    auth.rejected = async () => {
      auth.accessToken = 'li-token-2';
      return false;
    };
    expect(await call(h, 'linkedin_create_post', { text: 'x' })).toMatchObject({ isError: false, data: { author: 'urn:li:person:abc123' } });
    expect(auth.logins).toBe(0);
    expect(tokens(h)).toEqual(['POST /rest/posts Bearer li-token', 'POST /rest/posts Bearer li-token-2']);

    const none = await revoked();
    none.auth.rejected = async () => (none.auth.signedIn = false);
    expect((await call(none.h, 'linkedin_create_post', { text: 'x' })).isError).toBe(false);
    expect(none.auth.logins).toBe(1);
    expect(tokens(none.h)).toEqual(['POST /rest/posts Bearer li-token', 'POST /rest/posts Bearer li-token-2']);
  });

  it('does not go on with a sign-in that has replaced the rejected one as another member, or as one it cannot compare', async () => {
    for (const member of [{ id: 'grace', name: 'Grace Hopper' }, undefined]) {
      const { h, auth } = await revoked();
      auth.rejected = async () => {
        Object.assign(auth, { accessToken: 'li-token-2', member });
        return false;
      };
      const text = member ? callAgain('linkedin_create_post', member.name) : 'Signed in to LinkedIn. Nothing was done yet: call linkedin_create_post again to continue.';
      expect(await call(h, 'linkedin_create_post', { text: 'x' })).toEqual(failsWith(text));
      expect(auth.logins).toBe(0);
      expect(tokens(h)).toEqual(['POST /rest/posts Bearer li-token']);
    }
  });

  it('says how to replace a rejected token that stays, and passes on why the one since cannot be had', async () => {
    const { h, auth } = await revoked();
    auth.rejected = async () => false;
    expect((await call(h, 'linkedin_create_post', { text: 'x' })).text).toMatch(/^LinkedIn rejected the access token \(it has expired or been revoked\)\. To sign in again, run the linkedin_login/);
    expect(auth.logins).toBe(0);

    auth.rejected = async () => {
      auth.getSession = () => Promise.reject(new LinkedInApiError(503, 'Down'));
      return false;
    };
    expect((await call(h, 'linkedin_create_post', { text: 'x' })).text).toBe('LinkedIn had an internal problem (HTTP 503): Down. Try again in a moment.');
    expect(auth.logins).toBe(0);
  });

  it('has the user sign in only once when LinkedIn rejects the new sign-in too', async () => {
    const { h, auth } = await revoked();
    h.linkedin.validTokens.clear();
    expect((await call(h, 'linkedin_get_profile')).text).toMatch(/^LinkedIn rejected the access token \(it has expired or been revoked\)\. To sign in again, run the linkedin_login/);
    expect(auth.logins).toBe(1);
    expect(auth.forgotten).toEqual(['li-token']);
  });

  it('remembers no post as possibly published when the user does not sign in again', async () => {
    const history = await newHistory();
    const { h, auth } = await revoked({ history });
    auth.approved = undefined;
    expect((await call(h, 'linkedin_create_post', { text: 'x' })).text).toMatch(/^LinkedIn rejected your sign-in: it has expired or been revoked\. The LinkedIn sign-in page is open/);
    expect(await history.list()).toEqual([]);
    expect(await history.unconfirmed()).toEqual([]);
  });

  it.each([
    ['approves', true, ["Waiting for you to approve access on LinkedIn's sign-in page in your browser", 'Signed in to LinkedIn as Ada Lovelace.']],
    ['has yet to approve', false, ["Waiting for you to approve access on LinkedIn's sign-in page in your browser"]],
  ] as const)('tells the app what it waits for while the user %s', async (_what, approves, steps) => {
    const auth = signedOut();
    if (!approves) auth.approved = undefined;
    const h = await harness({ auth });
    for (const name of ['linkedin_get_profile', 'linkedin_login']) {
      auth.signedIn = false;
      const seen: Array<string | undefined> = [];
      await h.client.callTool({ name }, { onprogress: ({ message }) => seen.push(message) });
      expect(seen).toEqual(steps);
    }
    expect((await call(await harness({ auth: Object.assign(signedOut(), { approved: undefined }) }), 'linkedin_get_profile')).text).toMatch(SIGN_IN);
  });

  it('tells the app of no wait when the page did not open, as there is none', async () => {
    const auth = Object.assign(signedOut(), { browserOpened: false });
    const h = await harness({ auth });
    const seen: Array<string | undefined> = [];
    await h.client.callTool({ name: 'linkedin_login' }, { onprogress: ({ message }) => seen.push(message) });
    expect(seen).toEqual([]);
  });
});

describe('authentication tools', () => {
  it('tells the user of a newer version of the connector, once they are done', async () => {
    let notice: string | undefined = 'Version 9.0.0 of the LinkedIn connector is out; this is 0.9.0.';
    const h = await harness({ updateNotice: () => notice });
    expect(h.client.getInstructions()!.split('\n').at(-1)).toBe(
      `${notice} Tell the user once, after you have done what they asked for with these tools; don't update it unless they ask you to.`,
    );
    expect((await call(h, 'linkedin_auth_status')).data!.update).toBe(notice);
    notice = undefined;
    expect((await call(h, 'linkedin_auth_status')).data!.update).toBeUndefined();
    expect((await harness({ updateNotice: () => undefined })).client.getInstructions()).not.toContain('is out');
  });

  it('finishes a sign-in with the address the user gives', async () => {
    const auth = localAuth({ signedIn: false, member: ADA });
    const h = await harness({ auth });
    const address = 'http://localhost:8723/callback?code=x&state=y';
    expect((await call(h, 'linkedin_login', { address })).data).toEqual({ alreadySignedIn: false, signedIn: true, name: 'Ada Lovelace', message: 'Signed in to LinkedIn as Ada Lovelace.' });
    expect(auth.finished).toEqual([address]);
    expect(auth.logins).toBe(0);
    auth.finishLogin = async () => {
      throw new Error('LinkedIn sign-in was not completed: The user cancelled');
    };
    expect(await call(h, 'linkedin_login', { address })).toMatchObject({ isError: true, text: expect.stringContaining('The user cancelled') });
    // Claude sometimes passes "" for an argument it leaves out.
    Object.assign(auth, { signedIn: false, browserOpened: false });
    expect((await call(h, 'linkedin_login', { address: ' ' })).data).toMatchObject({ signedIn: false, message: expect.stringContaining('paste it here in the chat') });
  });

  it('reports status', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_auth_status')).data).toMatchObject({ authenticated: true, message: 'Signed in as Ada.' });
  });

  it('does not start a new sign-in when already signed in, unless forced', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_login')).data).toMatchObject({ alreadySignedIn: true });
    expect(h.auth.logins).toBe(0);
    const forced = await call(h, 'linkedin_login', { force: true });
    expect(forced.data).toEqual({
      alreadySignedIn: false,
      signedIn: false,
      authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization?state=x',
      expiresInSeconds: 600,
      message:
        "The LinkedIn sign-in page is open in your browser; if it didn't appear, open this link (valid for 10 minutes): https://www.linkedin.com/oauth/v2/authorization?state=x " +
        // LinkedIn shows these mistakes on its own page, without coming back to the connector.
        'If LinkedIn shows an error instead of asking you to approve access, add http://localhost:8723/callback to the authorized redirect URLs ' +
        "on the Auth tab of your LinkedIn app at https://www.linkedin.com/developers/apps, exactly as written, and check that the connector's Client ID is the app's.",
    });
  });

  it('waits for the sign-in to finish', async () => {
    const h = await harness({ auth: localAuth({ signedIn: false, completion: Promise.resolve('Ada Lovelace') }) });
    expect((await call(h, 'linkedin_login')).data).toEqual({
      alreadySignedIn: false,
      signedIn: true,
      name: 'Ada Lovelace',
      message: 'Signed in to LinkedIn as Ada Lovelace.',
    });
  });

  it('says it signed in without a name when LinkedIn gave none', async () => {
    const h = await harness({ auth: localAuth({ signedIn: false, completion: Promise.resolve(undefined) }) });
    expect((await call(h, 'linkedin_login')).data).toEqual({ alreadySignedIn: false, signedIn: true, message: 'Signed in to LinkedIn.' });
  });

  it('says how to switch accounts when a forced sign-in kept the same one', async () => {
    const auth = localAuth({ member: { id: 'abc123' }, completion: Promise.resolve('Ada Lovelace') });
    const h = await harness({ auth });
    expect((await call(h, 'linkedin_login', { force: true })).data!.message).toBe(
      `Signed in to LinkedIn as Ada Lovelace. That is the account you were already signed in with. ${SWITCH_ACCOUNT_HINT}`,
    );
    // Not forced: signing in again to grant new permissions was the point.
    auth.missingScopes = ['w_member_social_feed'];
    expect((await call(h, 'linkedin_login')).data!.message).toBe('Signed in to LinkedIn as Ada Lovelace.');
    auth.signsInAs = { id: 'grace' };
    expect((await call(h, 'linkedin_login', { force: true })).data!.message).toBe('Signed in to LinkedIn as Ada Lovelace.');
    // Nobody to compare with.
    auth.member = undefined;
    auth.signsInAs = undefined;
    expect((await call(h, 'linkedin_login', { force: true })).data!.message).toBe('Signed in to LinkedIn as Ada Lovelace.');
    // Still waiting for the user: nothing to compare yet.
    auth.member = { id: 'abc123' };
    auth.completion = new Promise(() => {});
    expect((await call(h, 'linkedin_login', { force: true })).data!.message).toMatch(/^The LinkedIn sign-in page is open in your browser; .*state=x If LinkedIn shows an error/);
  });

  it('gives the link to open at once when no browser could be opened', async () => {
    const clock = new FakeClock();
    const auth = localAuth({ signedIn: false, browserOpened: false });
    const h = await harness({ auth, clock });
    expect((await call(h, 'linkedin_login')).data!.message).toBe(
      `Open this link to sign in to LinkedIn and approve access (valid for 10 minutes): https://www.linkedin.com/oauth/v2/authorization?state=x ${CHECK_APP} ${OTHER_COMPUTER}`,
    );
    expect(await call(h, 'linkedin_get_profile')).toEqual(failsWith(
      'You are not signed in to LinkedIn. Open this link to sign in to LinkedIn and approve access (valid for 10 minutes): ' +
        `https://www.linkedin.com/oauth/v2/authorization?state=x ${CHECK_APP} ${OTHER_COMPUTER} Once you have approved access, try again.`,
    ));
    // Nobody can approve a page that didn't open, so there was nothing to wait for; one that opened gets 45 seconds.
    expect(clock.time).toBe(0);
    auth.browserOpened = true;
    await call(h, 'linkedin_login');
    expect(clock.time).toBe(45_000);
  });

  it.each([
    [600, '10 minutes'],
    [90, '2 minutes'],
    [89, '89 seconds'],
    [20, '20 seconds'],
    [1, '1 second'],
  ])('says how long the link of a sign-in with %i seconds left is valid', async (expiresInSeconds, time) => {
    const auth = new StubLocalAuth();
    const login = auth.login.bind(auth);
    auth.login = async (reopen) => ({ ...(await login(reopen)), expiresInSeconds });
    const h = await harness({ auth });
    for (auth.browserOpened of [true, false]) {
      expect((await call(h, 'linkedin_login', { force: true })).data!.message).toContain(` (valid for ${time}): https://`);
    }
  });

  it('opens the page of a waiting sign-in again only when the user asks to sign in', async () => {
    const auth = localAuth({ signedIn: false });
    const h = await harness({ auth });
    await call(h, 'linkedin_get_profile');
    await call(h, 'linkedin_login');
    expect(auth.reopens).toEqual([false, true]);
  });

  it('says why the sign-in failed', async () => {
    const auth = localAuth({ signedIn: false, completion: Promise.reject(new Error('LinkedIn sign-in was not completed: The user cancelled')) });
    const h = await harness({ auth });
    // The failed sign-in's link no longer works, so none is handed out.
    expect((await call(h, 'linkedin_login')).data).toEqual({
      alreadySignedIn: false,
      signedIn: false,
      message: 'LinkedIn sign-in was not completed: The user cancelled.',
    });
    expect(await call(h, 'linkedin_get_profile')).toEqual(failsWith('You are not signed in to LinkedIn. LinkedIn sign-in was not completed: The user cancelled.'));
    // Signed out since, the reason names that failure: a sign-in that fails again says why only once.
    auth.signedOutDetails = { lastFailure: 'LinkedIn sign-in was not completed: The user cancelled.', hint: SIGN_IN_HINT };
    expect((await call(h, 'linkedin_get_profile')).text).toBe('You are not signed in to LinkedIn. LinkedIn sign-in was not completed: The user cancelled.');
    // While a new sign-in waits for the user, why the last one failed is still news.
    auth.completion = new Promise(() => {});
    expect((await call(h, 'linkedin_get_profile')).text).toBe(
      'You are not signed in to LinkedIn. The last sign-in attempt failed: LinkedIn sign-in was not completed: The user cancelled. ' +
        `${SIGN_IN_OPEN} Once you have approved access, try again.`,
    );
  });

  it('signs in again when the stored sign-in predates scopes that are now configured', async () => {
    const h = await harness();
    h.auth.missingScopes = ['w_member_social_feed'];
    expect((await call(h, 'linkedin_auth_status')).data).toMatchObject({ authenticated: true, missingScopes: ['w_member_social_feed'] });
    expect((await call(h, 'linkedin_login')).data).toMatchObject({ alreadySignedIn: false, authorizationUrl: expect.any(String) });
    expect(h.auth.logins).toBe(1);
  });

  it('signs out', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_logout')).data).toEqual({
      removed: true,
      message:
        'Signed out: the stored LinkedIn token was deleted. To also revoke the app, visit https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services',
    });
    expect((await call(h, 'linkedin_logout')).data).toEqual({ removed: false, message: 'There was no stored LinkedIn token.' });
  });

  it('says that signing out leaves it connected while LINKEDIN_ACCESS_TOKEN is set', async () => {
    const auth = localAuth({ source: 'environment' });
    let stored = true;
    auth.logout = async () => {
      const was = stored;
      stored = false;
      return was;
    };
    const h = await harness({ auth });
    expect((await call(h, 'linkedin_logout')).data).toEqual({ removed: true, message: `The stored LinkedIn token was deleted. ${STILL_CONNECTED_HINT}` });
    expect((await call(h, 'linkedin_logout')).data).toEqual({ removed: false, message: STILL_CONNECTED_HINT });
  });
});
