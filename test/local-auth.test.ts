import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CREDENTIALS_HINT, SIGN_IN_HINT } from '../src/auth/hints.js';
import { LocalAuth } from '../src/auth/local-auth.js';
import type { Keychain } from '../src/auth/keychain.js';
import { defaultTokenFile, LockedTokenError, TokenStore, type StoredToken } from '../src/auth/token-store.js';
import { loadLocalConfig, type LocalConfig } from '../src/config.js';
import { ConfigError, LinkedInApiError, NotAuthenticatedError } from '../src/errors.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { API_BASE, FakeLinkedIn, fetchFailed, OAUTH_BASE } from './helpers/fake-linkedin.js';
import { tempDir } from './helpers/files.js';
import { callbackUrl, freePort } from './helpers/http.js';

const DAY = 24 * 60 * 60 * 1000;

function token(overrides: Partial<StoredToken> = {}): StoredToken {
  return { version: 1, accessToken: 'li-token', scopes: ['openid', 'w_member_social'], expiresAt: Date.now() + 30 * DAY, ...overrides };
}

describe('TokenStore', () => {
  let dir: string;
  let store: TokenStore;
  beforeEach(async () => {
    dir = await tempDir('store');
    store = new TokenStore(join(dir, 'token.json'));
  });

  it('round-trips tokens in a user-only file', async () => {
    store = new TokenStore(join(dir, 'nested', 'token.json'));
    expect(await store.read()).toBeUndefined();
    await store.write(token());
    expect(await store.read()).toMatchObject({ accessToken: 'li-token' });
    if (process.platform !== 'win32') expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect(await store.clear()).toBe(true);
    expect(await store.clear()).toBe(false);
  });

  it('replaces or removes only the token it is told to', async () => {
    await store.write(token({ accessToken: 'one' }));
    expect(await store.replace('other', undefined)).toBe(false);
    expect(await store.replace('one', token({ accessToken: 'two' }))).toBe(true);
    expect(await store.replace('one', undefined)).toBe(false);
    expect((await store.read())?.accessToken).toBe('two');
    expect(await store.replace('two', undefined)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
    expect(await store.replace('two', token())).toBe(false);
  });

  it.each([
    ['is not JSON', '{not json'],
    ['is null', 'null'],
    ['has no access token', JSON.stringify({ ...token(), accessToken: undefined })],
    ['has no scopes', JSON.stringify({ ...token(), scopes: undefined })],
    ['is from a version with another format', JSON.stringify({ ...token(), version: 2 })],
  ])('takes a file as no token when it %s', async (_label, contents) => {
    await writeFile(store.path, contents);
    expect(await store.read()).toBeUndefined();
  });

  describe('with a keychain', () => {
    /** One that numbers the keys it has. */
    class FakeKeychain implements Keychain {
      readonly name = 'the test keychain';
      readonly keys = new Map<string, Buffer>();
      stored = 0;
      loads = 0;
      failure: Error | undefined;
      async store(key: Buffer) {
        if (this.failure) throw this.failure;
        this.keys.set(`key-${++this.stored}`, key);
        return `key-${this.stored}`;
      }
      async load(reference: string) {
        this.loads += 1;
        if (this.failure) throw this.failure;
        return this.keys.get(reference);
      }
      async remove(reference: string) {
        if (this.failure) throw this.failure;
        this.keys.delete(reference);
      }
    }
    let keychain: FakeKeychain;
    beforeEach(() => {
      keychain = new FakeKeychain();
      store = new TokenStore(store.path, keychain);
    });
    /** Another connector on this computer. */
    const another = (withKeychain = true) => new TokenStore(store.path, withKeychain ? keychain : undefined);
    const file = async () => JSON.parse(await readFile(store.path, 'utf8'));
    const LOCATION = () => `${store.path}, encrypted with a key only the test keychain has`;

    it('encrypts the token of a sign-in, for every connector that has the keychain', async () => {
      const signIn = token({ member: { id: 'abc', name: 'Łukasz' } });
      expect(store.location).toBe(store.path);
      await store.write(signIn);
      expect(await file()).toEqual({ version: 2, key: 'key-1', token: expect.stringMatching(/^[\w-]+$/) });
      expect(await readFile(store.path, 'utf8')).not.toContain('li-token');
      expect(Buffer.from((await file()).token, 'base64url').toString('latin1')).not.toContain('li-token');
      expect(store.location).toBe(LOCATION());
      expect(await store.read()).toEqual(signIn);
      // The key it has just made is not asked for again, nor one asked for once.
      expect(keychain.loads).toBe(0);
      const other = another();
      expect(await other.read()).toEqual(signIn);
      expect(await other.read()).toEqual(signIn);
      expect(other.location).toBe(LOCATION());
      expect(keychain.loads).toBe(1);
    });

    it('keeps the key for the tokens that follow, each encrypted differently, until the user signs out', async () => {
      await store.write(token());
      const first = (await file()).token;
      const other = another();
      expect(await other.replace('li-token', token({ accessToken: 'two' }))).toBe(true);
      expect(await other.replace('li-token', undefined)).toBe(false);
      await store.write(token({ accessToken: 'three' }));
      await store.write(token());
      expect(await file()).toMatchObject({ version: 2, key: 'key-1' });
      expect((await file()).token).not.toBe(first);
      expect([...keychain.keys.keys()]).toEqual(['key-1']);
      expect(await store.clear()).toBe(true);
      expect(keychain.keys.size).toBe(0);
      expect(await store.clear()).toBe(false);
      await store.write(token());
      expect((await file()).key).toBe('key-2');
      expect(await store.replace('li-token', undefined)).toBe(true);
      expect(keychain.keys.size).toBe(0);
      expect(await readdir(dir)).toEqual([]);
    });

    it('stores the token as before where the keychain does not work, as on many servers', async () => {
      keychain.failure = new Error("secret-tool can't be run (ENOENT)");
      await store.write(token());
      expect(await file()).toMatchObject({ version: 1, accessToken: 'li-token' });
      expect(store.location).toBe(store.path);
      expect(await store.clear()).toBe(true);
    });

    it('leaves a token that is there as it is until the next sign-in, as an older connector may be using it', async () => {
      await another(false).write(token());
      expect(await store.read()).toMatchObject({ accessToken: 'li-token' });
      expect(await store.replace('li-token', token({ accessToken: 'two' }))).toBe(true);
      expect(await file()).toMatchObject({ version: 1, accessToken: 'two' });
      expect(store.location).toBe(store.path);
      expect(keychain.stored).toBe(0);
    });

    it('says why a token cannot be read now, and lets the user sign in again or out all the same', async () => {
      await store.write(token());
      await expect(another(false).read()).rejects.toThrow(new LockedTokenError('it is encrypted, and LINKEDIN_KEYCHAIN is false'));
      // Signing out takes no keychain.
      const contents = await file();
      expect(await another(false).clear()).toBe(true);
      await writeFile(store.path, JSON.stringify(contents));
      keychain.failure = new Error('the test keychain is locked');
      await expect(another().read()).rejects.toThrow(new LockedTokenError('the test keychain is locked'));
      // One that has the key already doesn't need the keychain.
      expect(await store.read()).toMatchObject({ accessToken: 'li-token' });
      await another().write(token({ accessToken: 'plain' }));
      expect(await file()).toMatchObject({ version: 1, accessToken: 'plain' });
      keychain.failure = undefined;
      await store.write(token());
      keychain.failure = new Error('the test keychain is locked');
      expect(await another().clear()).toBe(true);
      expect(await readdir(dir)).toEqual([]);
    });

    it('reads a token that 0.9.0 encrypted, so that nobody has to sign in again after an update', async () => {
      keychain.keys.set('key-1', Buffer.from('oLfCaLGQQehLcHyz5iDI-cpYOMH6L5iKInj_fN0_nW0', 'base64url'));
      const sealed = '4HmDxFaEuRAdFy5GsGM7pjSIwvb5l9-8gDS12Hw5UoABVPck3kg-UaHP6FM1wxkK6-XYaa-6mOIkqiw-aywLeRuGTqPP2sDKR3hblem3xTlYPPI6vFQ';
      await mkdir(dirname(store.path), { recursive: true });
      await writeFile(store.path, JSON.stringify({ version: 2, key: 'key-1', token: sealed }));
      expect(await store.read()).toEqual({ version: 1, accessToken: 'li-token', scopes: ['openid'] });
    });

    it('takes a token as none when its key is gone, or it is damaged', async () => {
      await store.write(token());
      const sealed = await file();
      const read = async (contents: object) => {
        await writeFile(store.path, JSON.stringify(contents));
        return another().read();
      };
      const bytes = Buffer.from(sealed.token, 'base64url');
      const changed = Buffer.from(bytes);
      changed[changed.length - 1]! ^= 1;
      expect(await read(sealed)).toMatchObject({ accessToken: 'li-token' });
      for (const damaged of [changed.toString('base64url'), bytes.subarray(0, 20).toString('base64url'), '']) expect(await read({ ...sealed, token: damaged })).toBeUndefined();
      for (const other of [{ ...sealed, key: undefined }, { ...sealed, key: 1 }, { ...sealed, token: undefined }, { ...sealed, version: 3 }, { ...sealed, key: 'key-9' }]) expect(await read(other)).toBeUndefined();
      keychain.keys.set('key-1', Buffer.alloc(16));
      expect(await read(sealed)).toBeUndefined();
      keychain.keys.set('key-1', Buffer.alloc(32));
      expect(await read(sealed)).toBeUndefined();
      // The next sign-in gets a new key.
      keychain.keys.clear();
      await another().write(token());
      expect((await file()).key).toBe('key-2');
    });
  });

  it('leaves no folder behind when there is no token to remove', async () => {
    expect(await new TokenStore(join(dir, 'never', 'token.json')).clear()).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports a token file it cannot remove, rather than saying there was none', async () => {
    await mkdir(store.path);
    await expect(store.clear()).rejects.toThrow(expect.objectContaining({ code: 'ERR_FS_EISDIR' }));
  });

  it('defaults to the per-user config directory', () => {
    // Moving it would sign everyone out.
    const APPDATA = 'C:\\Users\\ada\\AppData\\Roaming';
    const within = (...folder: string[]) => join(...folder, 'claude-linkedin-connector', 'token.json');
    expect(defaultTokenFile({ XDG_CONFIG_HOME: '/cfg' }, 'linux')).toBe(within('/cfg'));
    expect(defaultTokenFile({}, 'linux')).toBe(within(homedir(), '.config'));
    expect(defaultTokenFile({}, 'darwin')).toBe(within(homedir(), '.config'));
    expect(defaultTokenFile({ APPDATA }, 'win32')).toBe(within(APPDATA));
    expect(defaultTokenFile({}, 'win32')).toBe(within(homedir(), '.config'));
    // As in WSL, which passes Windows variables on.
    expect(defaultTokenFile({ APPDATA }, 'linux')).toBe(within(homedir(), '.config'));
  });
});

describe('LocalAuth', () => {
  let linkedin: FakeLinkedIn;
  let config: LocalConfig;

  beforeEach(async () => {
    linkedin = new FakeLinkedIn();
    const dir = await tempDir('auth');
    config = {
      ...loadLocalConfig({}),
      clientId: 'test-client',
      clientSecret: 'test-secret',
      apiBaseUrl: API_BASE,
      oauthBaseUrl: OAUTH_BASE,
      tokenFile: join(dir, 'token.json'),
    };
  });

  /** How long the connector waited before it sent requests for a token again. */
  let waits: number[];
  const auth = (overrides: Partial<LocalConfig> = {}, openBrowser?: (url: string) => Promise<boolean>, now?: () => number) => {
    waits = [];
    return new LocalAuth({ config: { ...config, ...overrides }, version: new ApiVersion('202609'), fetch: linkedin.fetch, sleep: async (ms) => void waits.push(ms), openBrowser, now });
  };
  /** One with this token in its file. */
  const signedIn = async (stored = token(), overrides?: Partial<LocalConfig>) => {
    const local = auth(overrides);
    await local.store.write(stored);
    return local;
  };
  const freeRedirect = async () => `http://127.0.0.1:${await freePort()}/callback`;
  /** Ends a sign-in as LinkedIn does: by sending the browser back. */
  const redirect = (authorizationUrl: string, params: Record<string, string>) => fetch(callbackUrl(authorizationUrl, params));

  it('has the user sign in again when the keychain does not give the key to their token, and stores that without it', async () => {
    const key = Buffer.alloc(32, 7);
    const keychain: Keychain = { name: 'the test keychain', store: async () => 'key-1', load: async () => key, remove: async () => {} };
    await new TokenStore(config.tokenFile, keychain).write(token());
    const locked = async () => Promise.reject(new Error('the test keychain is locked'));
    const local = new LocalAuth({
      config: { ...config, redirectUri: await freeRedirect() }, version: new ApiVersion('202609'), fetch: linkedin.fetch,
      store: new TokenStore(config.tokenFile, { ...keychain, store: locked, load: locked }),
    });
    await expect(local.getSession()).rejects.toThrow(new NotAuthenticatedError("Your LinkedIn sign-in can't be read: the test keychain is locked.", { hint: SIGN_IN_HINT }));
    expect(await local.status()).toMatchObject({ authenticated: false, message: `Your LinkedIn sign-in can't be read: the test keychain is locked. ${SIGN_IN_HINT}` });
    const { authorizationUrl, completion } = await local.login();
    await redirect(authorizationUrl, { code: 'li-code' });
    expect(await completion).toBe('Ada Lovelace');
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token' });
    expect((await local.status()).message).toContain(`(token stored in ${config.tokenFile})`);

    // Any other failure to read it is reported as it is.
    await rm(config.tokenFile);
    await mkdir(config.tokenFile);
    await expect(auth().getSession()).rejects.toThrow(/EISDIR/);
  });

  it('explains how to sign in when there is no token', async () => {
    await expect(auth().getSession()).rejects.toThrow(NotAuthenticatedError);
    await expect(auth().getSession()).rejects.toThrow(/linkedin_login/);
    expect(await auth().status()).toMatchObject({ authenticated: false, source: 'none' });
  });

  it('uses LINKEDIN_ACCESS_TOKEN when set', async () => {
    const local = auth({ accessToken: 'env-token' });
    expect(await local.getSession()).toMatchObject({ accessToken: 'env-token' });
    await local.rememberMember({ id: 'abc123', name: 'Ada' }, await local.getSession());
    expect(await local.getSession()).toMatchObject({ memberId: 'abc123', name: 'Ada' });
    expect(await local.status()).toMatchObject({
      authenticated: true,
      source: 'environment',
      memberUrn: 'urn:li:person:abc123',
      message: 'Using the access token from LINKEDIN_ACCESS_TOKEN.',
    });
  });

  it('uses the stored token and remembers the member in it', async () => {
    const local = await signedIn(token({ expiresAt: Date.UTC(2099, 11, 31, 12) }));
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token' });
    await local.rememberMember({ id: 'abc123', name: 'Ada Lovelace' }, await local.getSession());
    expect(await local.status()).toEqual({
      authenticated: true,
      source: 'token-file',
      scopes: ['openid', 'w_member_social'],
      name: 'Ada Lovelace',
      memberUrn: 'urn:li:person:abc123',
      expiresAt: '2099-12-31T12:00:00.000Z',
      missingScopes: ['profile', 'email'],
      message:
        `Signed in as Ada Lovelace until 2099-12-31 (token stored in ${config.tokenFile}). ` +
        'That sign-in predates the profile, email permissions now configured: sign in again to grant them.',
    });
  });

  it('does not name the member of the previous account in the token of the one signed in to meanwhile', async () => {
    const local = await signedIn(token({ accessToken: 'ada-token' }));
    const session = await local.getSession();
    const grace = token({ accessToken: 'grace-token', member: { id: 'grace' } });
    await local.store.write(grace);
    await local.rememberMember({ id: 'ada' }, session);
    expect(await local.store.read()).toEqual(grace);
    await local.logout();
    await local.rememberMember({ id: 'ada' }, session);
    expect(await local.store.read()).toBeUndefined();
  });

  it('reports configured scopes the stored token predates', async () => {
    const local = await signedIn(token(), { scopes: ['openid', 'w_member_social', 'w_member_social_feed', 'w_organization_social'] });
    expect(await local.status()).toMatchObject({ authenticated: true, missingScopes: ['w_member_social_feed', 'w_organization_social'] });
    expect((await local.status()).message).toContain('predates the w_member_social_feed, w_organization_social permissions now configured: sign in again to grant them.');
    expect(await auth({ scopes: ['openid'] }).status()).not.toHaveProperty('missingScopes');
  });

  it('rejects expired tokens without a refresh token', async () => {
    const local = await signedIn(token({ expiresAt: Date.now() - DAY }));
    await expect(local.getSession()).rejects.toThrow(/expired/);
  });

  it('refreshes expired tokens when LinkedIn issued a refresh token', async () => {
    const local = await signedIn(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh', refreshTokenExpiresAt: Date.now() + 300 * DAY, member: { id: 'abc123' } }));
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token-refreshed', memberId: 'abc123' });
    const saved = JSON.parse(await readFile(config.tokenFile, 'utf8')) as StoredToken;
    expect(saved).toMatchObject({ accessToken: 'li-token-refreshed', refreshToken: 'li-refresh-2' });
  });

  describe('when something happens during a refresh', () => {
    /** An expired sign-in whose refresh does `meanwhile` before LinkedIn answers. */
    async function refreshing(meanwhile: (store: TokenStore) => Promise<unknown>, answer?: () => Response) {
      const local = await signedIn(token({ accessToken: 'old', expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' }));
      linkedin.on('/oauth/v2/accessToken', async () => {
        await meanwhile(local.store);
        return answer?.();
      });
      return local;
    }

    it('refreshes once for calls made at the same time, and again later', async () => {
      const local = await refreshing(async () => {});
      const sessions = await Promise.all([local.getSession(), local.getSession(), local.getSession()]);
      expect(sessions.map(({ accessToken }) => accessToken)).toEqual(Array(3).fill('li-token-refreshed'));
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
      await local.store.write(token({ accessToken: 'old', expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' }));
      await local.getSession();
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(2);
    });

    it('refreshes once for all connectors on the computer, as LinkedIn may take the refresh token only once', async () => {
      let used = false;
      const answer = () => {
        if (used) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        used = true;
        return Response.json({ access_token: 'renewed', expires_in: 3600, refresh_token: 'li-refresh-2' });
      };
      // Long enough for the others to ask as well, if they didn't wait.
      const local = await refreshing(() => new Promise((resolve) => setTimeout(resolve, 100)), answer);
      const windows = [local, ...Array.from({ length: 3 }, () => auth({ tokenFile: local.store.path }))];
      const sessions = await Promise.all(windows.map((window) => window.getSession()));
      expect(sessions.map(({ accessToken }) => accessToken)).toEqual(Array(4).fill('renewed'));
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
      expect(await readdir(dirname(local.store.path))).toEqual(['token.json']);
    });

    it('does not keep others from reading and changing the sign-in', async () => {
      const locks: string[] = [];
      const local = await refreshing(async (store) => {
        locks.push(...(await readdir(dirname(store.path))));
      });
      await local.getSession();
      expect(locks.sort()).toEqual(['token.json', 'token.json.refresh.lock']);
    });

    it('refreshes also where it cannot keep others from doing so, but only once when that fails', async () => {
      const dir = await tempDir('auth');
      // Too long for the name of a lock beside it.
      const local = auth({ tokenFile: join(dir, `${'x'.repeat(240)}.json`) });
      const expired = token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' });
      await writeFile(local.store.path, JSON.stringify(expired));
      expect((await local.getSession()).accessToken).toBe('li-token-refreshed');
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);

      const failing = await refreshing(async () => {}, () => new Response('Slow down', { status: 429 }));
      await expect(failing.getSession()).rejects.toThrow('Slow down');
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(2);
    });

    it('does not refresh again for a call that read the token before the refresh and continued after it', async () => {
      const local = await refreshing(async () => {});
      const old = await local.store.read();
      await local.getSession();
      const read = vi.spyOn(local.store, 'read').mockResolvedValueOnce(old);
      expect((await local.getSession()).accessToken).toBe('li-token-refreshed');
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
      // The file is read again only for a token that looks expired.
      read.mockClear();
      await local.getSession();
      expect(read).toHaveBeenCalledTimes(1);
      await local.store.clear();
      read.mockResolvedValueOnce(old);
      await expect(local.getSession()).rejects.toThrow(new NotAuthenticatedError('You are not signed in to LinkedIn.', { hint: SIGN_IN_HINT }));
      expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
    });

    it('stays signed out after signing out', async () => {
      const local = await refreshing((store) => store.clear());
      await expect(local.getSession()).rejects.toThrow(new NotAuthenticatedError('You are not signed in to LinkedIn.', { hint: SIGN_IN_HINT }));
      expect(await local.store.read()).toBeUndefined();
    });

    it('keeps a sign-in finished meanwhile, also when the refresh fails', async () => {
      const newer = token({ accessToken: 'newer' });
      const refused = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
      for (const answer of [undefined, refused]) {
        const local = await refreshing((store) => store.write(newer), answer);
        expect((await local.getSession()).accessToken).toBe('newer');
        expect(await local.store.read()).toEqual(newer);
      }
    });
  });

  it('treats an expired sign-in as over when its refresh fails or cannot be tried', async () => {
    const expired = token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh', refreshTokenExpiresAt: Date.now() + 300 * DAY });
    const revoked = await signedIn({ ...expired, refreshToken: 'revoked-refresh' });
    await expect(revoked.getSession()).rejects.toThrow(/^Your LinkedIn sign-in has expired\. /);
    const uncredentialed = await signedIn(expired, { clientSecret: undefined });
    await expect(uncredentialed.getSession()).rejects.toThrow(/^Your LinkedIn sign-in has expired\. /);
    expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
    const lapsed = await signedIn({ ...expired, refreshTokenExpiresAt: Date.now() - DAY });
    await expect(lapsed.getSession()).rejects.toThrow(/expired/);
    expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(1);
  });

  it.each([
    ['the network fails', () => Promise.reject(new TypeError('fetch failed')), new TypeError('fetch failed')],
    ['LinkedIn has an internal problem', () => Response.json({ error: 'server_error', error_description: 'Down' }, { status: 500, headers: { 'x-li-uuid': 'li-1' } }), new LinkedInApiError(500, 'Down', { requestId: 'li-1' })],
    ['LinkedIn gives only a code', () => Response.json({ error: 'server_error' }, { status: 503 }), new LinkedInApiError(503, 'server_error', { requestId: undefined })],
    ['LinkedIn limits the rate', () => new Response('Slow down', { status: 429 }), new LinkedInApiError(429, 'Slow down', { requestId: undefined })],
  ])('keeps an expired sign-in, and reports the failure, when %s while refreshing it', async (_, answer, failure) => {
    let failing = true;
    linkedin.on('/oauth/v2/accessToken', () => (failing ? answer() : undefined));
    const local = await signedIn(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh', refreshTokenExpiresAt: Date.now() + 300 * DAY }));
    await expect(local.getSession()).rejects.toStrictEqual(failure);
    await expect(local.status()).rejects.toStrictEqual(failure);
    failing = false;
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token-refreshed' });
  });

  it.each([
    ['a connection that breaks', () => Promise.reject(fetchFailed('ECONNRESET'))],
    ['an internal problem of LinkedIn', () => Response.json({ error: 'server_error' }, { status: 503 })],
  ])('refreshes an expired sign-in despite %s', async (_, answer) => {
    let failures = 2;
    linkedin.on('/oauth/v2/accessToken', () => (failures-- > 0 ? answer() : undefined));
    const local = await signedIn(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' }));
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token-refreshed' });
    expect(waits).toEqual([500, 2000]);
    expect(linkedin.find('POST', '/oauth/v2/accessToken')).toHaveLength(3);
  });

  it('works on when the token file cannot be written, as on a full disk', async () => {
    const local = auth();
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    const expired = token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' });
    await local.store.write(expired);
    const replace = vi.spyOn(local.store, 'replace').mockRejectedValue(full);
    const session = await local.getSession();
    expect(session).toMatchObject({ accessToken: 'li-token-refreshed' });
    expect(await local.store.read()).toEqual(expired);

    const current = token();
    await local.store.write(current);
    await local.rememberMember({ id: 'abc123' }, { accessToken: current.accessToken, scopes: current.scopes });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(await local.store.read()).toEqual(current);
  });

  it('keeps the refresh token and its expiry when LinkedIn does not issue a new one', async () => {
    linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token-refreshed', expires_in: 3600, scope: 'openid,w_member_social' }));
    const local = auth();
    const refreshTokenExpiresAt = Date.now() + 300 * DAY;
    await local.store.write(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh', refreshTokenExpiresAt }));
    expect(await local.getSession()).toMatchObject({ accessToken: 'li-token-refreshed' });
    expect(await local.store.read()).toMatchObject({ accessToken: 'li-token-refreshed', refreshToken: 'li-refresh', refreshTokenExpiresAt });
  });

  it('keeps the scopes of the sign-in when refreshing it names none, so ones configured since are still missing', async () => {
    linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token-refreshed', expires_in: 3600 }));
    config = { ...config, scopes: ['openid', 'w_member_social', 'w_member_social_feed'] };
    const local = await signedIn(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh' }));
    expect(await local.status()).toMatchObject({ scopes: ['openid', 'w_member_social'], missingScopes: ['w_member_social_feed'] });
    expect(await local.store.read()).toMatchObject({ accessToken: 'li-token-refreshed', scopes: ['openid', 'w_member_social'] });
  });

  it('does not give a new refresh token the expiry of the one it replaces', async () => {
    linkedin.on('/oauth/v2/accessToken', () => Response.json({ access_token: 'li-token-refreshed', expires_in: 3600, refresh_token: 'li-refresh-2' }));
    const local = await signedIn(token({ expiresAt: Date.now() - DAY, refreshToken: 'li-refresh', refreshTokenExpiresAt: Date.now() + DAY }));
    await local.getSession();
    const saved = await local.store.read();
    expect(saved).toMatchObject({ refreshToken: 'li-refresh-2' });
    expect(saved).not.toHaveProperty('refreshTokenExpiresAt');
  });

  it('describes a sign-in without an expiry, and a single permission it predates', async () => {
    const local = await signedIn(token({ expiresAt: undefined }), { scopes: ['openid', 'w_member_social', 'w_member_social_feed'] });
    const status = await local.status();
    expect(status).toMatchObject({ authenticated: true, expiresAt: undefined, missingScopes: ['w_member_social_feed'] });
    expect(status.message).toBe(
      `Signed in (token stored in ${config.tokenFile}). That sign-in predates the w_member_social_feed permission now configured: sign in again to grant it.`,
    );
  });

  it('reports a token file it cannot read, rather than saying the user is signed out', async () => {
    const local = auth();
    await mkdir(config.tokenFile);
    await expect(local.status()).rejects.toThrow(expect.objectContaining({ code: 'EISDIR' }));
  });

  it('signs out, forgetting the stored token and who LINKEDIN_ACCESS_TOKEN belongs to', async () => {
    const local = await signedIn();
    expect(await local.logout()).toBe(true);
    expect(await local.store.read()).toBeUndefined();
    await expect(local.getSession()).rejects.toThrow(NotAuthenticatedError);
    expect(await local.logout()).toBe(false);

    const environment = auth({ accessToken: 'env-token' });
    await environment.rememberMember({ id: 'abc123', name: 'Ada' }, await environment.getSession());
    expect(await environment.logout()).toBe(false);
    expect(await environment.getSession()).toEqual({ accessToken: 'env-token', scopes: config.scopes });
  });

  it('requires app credentials to sign in', async () => {
    await expect(auth({ clientId: undefined }).login()).rejects.toThrow(new ConfigError(CREDENTIALS_HINT));
    await expect(auth({ clientSecret: undefined }).login()).rejects.toThrow(new ConfigError(CREDENTIALS_HINT));
    expect(auth().canSignIn).toBe(true);
    expect(auth({ clientId: undefined }).canSignIn).toBe(false);
    expect(auth({ clientSecret: undefined }).canSignIn).toBe(false);
  });

  it('does not send LinkedIn a Client Secret entered as the Client ID, which its refusal would quote to Claude', async () => {
    const signIn = auth({ clientId: 'WPL_AP1.secret' });
    const problem = /^"LinkedIn Client ID" \(LINKEDIN_CLIENT_ID\) is set to a Client Secret, so the two may be swapped\./;
    await expect(signIn.login()).rejects.toThrow(problem);
    await expect(signIn.login()).rejects.not.toThrow('WPL_');
    await expect(signIn.loginAndWait(() => {})).rejects.toThrow(problem);
    expect(linkedin.requests).toEqual([]);
  });

  it('says how to get the app credentials to someone who has none', () => {
    expect(CREDENTIALS_HINT).toBe(
      'LinkedIn sign-in needs the Client ID and Client Secret of a LinkedIn app of your own. ' +
        'If you have none yet, create one first, which is free and takes about five minutes: https://github.com/adamw7/claude-linkedin-connector#quick-start. ' +
        'Then enter them as "LinkedIn Client ID" and "LinkedIn Client Secret" in the Claude Desktop extension\'s settings, ' +
        'run "npx claude-linkedin-connector@latest setup" in a terminal for Claude Code, which asks for them, ' +
        'or set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET where the connector is configured, and restart Claude. Or provide LINKEDIN_ACCESS_TOKEN directly.',
    );
  });

  it('says to set the app credentials, not to sign in, while signing in could only fail', async () => {
    const unconfigured = auth({ clientId: undefined, clientSecret: undefined });
    await expect(unconfigured.getSession()).rejects.toThrow(new NotAuthenticatedError('You are not signed in to LinkedIn.', { hint: CREDENTIALS_HINT }));
    expect(await unconfigured.status()).toEqual({
      authenticated: false,
      source: 'none',
      scopes: [],
      message: `You are not signed in to LinkedIn. ${CREDENTIALS_HINT}`,
    });
    // An expired sign-in can't be renewed without them either.
    await new TokenStore(config.tokenFile).write(token({ expiresAt: Date.now() - DAY }));
    await expect(auth({ clientSecret: undefined }).getSession()).rejects.toThrow(
      new NotAuthenticatedError('Your LinkedIn sign-in has expired.', { hint: CREDENTIALS_HINT }),
    );
    await expect(auth().getSession()).rejects.toThrow(new NotAuthenticatedError('Your LinkedIn sign-in has expired.', { hint: SIGN_IN_HINT }));
  });

  it('only accepts loopback redirect URIs with a fixed port', async () => {
    for (const redirectUri of ['https://example.com/callback', 'http://localhost/callback', 'http://127.0.0.1:0/callback']) {
      await expect(auth({ redirectUri }).login()).rejects.toThrow(ConfigError);
    }
  });

  it('signs in through the browser redirect and stores the token', async () => {
    const signIn = auth({ redirectUri: await freeRedirect() });
    let authorizationUrl = '';
    const done = signIn.loginAndWait((url) => {
      authorizationUrl = url;
    });
    await expect.poll(() => authorizationUrl).not.toBe('');

    expect((await redirect(authorizationUrl, { code: 'li-code', state: 'wrong' })).status).toBe(400);
    const ok = await redirect(authorizationUrl, { code: 'li-code' });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('Connected to LinkedIn as <strong>Ada Lovelace</strong>');
    expect(await done).toBe('Ada Lovelace');
    expect(await signIn.store.read()).toMatchObject({ accessToken: 'li-token', member: { id: 'abc123', email: 'ada@example.com' } });
  });

  it('signs in with an app that has only the Community Management API', async () => {
    const scopes = ['r_basicprofile', 'w_member_social', 'w_member_social_feed'];
    Object.assign(linkedin, { community: true, grantedScope: scopes.join(',') });
    const signIn = auth({ redirectUri: await freeRedirect(), scopes });
    const { authorizationUrl, completion } = await signIn.login();
    expect(new URL(authorizationUrl).searchParams.get('scope')).toBe(scopes.join(' '));
    expect(await signIn.finishLogin(callbackUrl(authorizationUrl, { code: 'li-code' }))).toBe('Ada Lovelace');
    await completion;
    expect(await signIn.store.read()).toMatchObject({ scopes, member: { id: 'abc123', name: 'Ada Lovelace', language: 'en' } });
    expect(await signIn.status()).not.toHaveProperty('missingScopes');
  });

  it('signs in with the address of the page a browser on another computer ended on', async () => {
    const signIn = auth({ redirectUri: await freeRedirect() });
    await expect(signIn.finishLogin('http://localhost/?code=li-code')).rejects.toThrow('No LinkedIn sign-in is waiting for this address');
    const { authorizationUrl, completion } = await signIn.login();
    expect(await signIn.finishLogin(callbackUrl(authorizationUrl, { code: 'li-code' }))).toBe('Ada Lovelace');
    expect(await completion).toBe('Ada Lovelace');
    expect(await signIn.store.read()).toMatchObject({ accessToken: 'li-token', member: { id: 'abc123' } });
  });

  it('opens the sign-in page in the browser and settles when the sign-in finishes', async () => {
    const opened: string[] = [];
    const signIn = auth({ redirectUri: await freeRedirect() }, async (url) => opened.push(url) > 0);
    const start = await signIn.login();
    expect(start).toMatchObject({ browserOpened: true });
    expect(opened).toEqual([start.authorizationUrl]);
    // Tool calls made while it waits, at once or one after another, join it without opening it again.
    const joined = await Promise.all([signIn.login(), signIn.login()]);
    expect(joined.map((joining) => joining.authorizationUrl)).toEqual([start.authorizationUrl, start.authorizationUrl]);
    expect(joined.map((joining) => joining.browserOpened)).toEqual([true, true]);
    expect(opened).toEqual([start.authorizationUrl]);
    await redirect(start.authorizationUrl, { code: 'li-code' });
    expect(await start.completion).toBe('Ada Lovelace');
    // The next sign-in opens its own page.
    const next = await signIn.login();
    expect(opened).toEqual([start.authorizationUrl, next.authorizationUrl]);
    expect(next.authorizationUrl).not.toBe(start.authorizationUrl);
  });

  it('opens the page again when the user asks to sign in a minute later, as they may have closed it', async () => {
    const opened: string[] = [];
    let time = Date.now();
    const signIn = auth({ redirectUri: await freeRedirect() }, async (url) => opened.push(url) > 0, () => time);
    const { authorizationUrl } = await signIn.login(true);
    time += 59_999;
    await signIn.login(true);
    expect(opened).toEqual([authorizationUrl]);
    time += 1;
    // Another tool call only joins the sign-in.
    await signIn.login();
    expect(opened).toEqual([authorizationUrl]);
    expect(await signIn.login(true)).toMatchObject({ authorizationUrl, browserOpened: true });
    expect(opened).toEqual([authorizationUrl, authorizationUrl]);
    // The minute counts from the last time it opened.
    await signIn.login(true);
    expect(opened).toHaveLength(2);
    await redirect(authorizationUrl, { error: 'cleanup' });
  });

  it('says when the sign-in page could not be opened, also to the calls that join it', async () => {
    const opened: string[] = [];
    // As when there is no xdg-open.
    const signIn = auth({ redirectUri: await freeRedirect() }, async (url) => opened.push(url) === 0);
    const start = await signIn.login();
    expect(start.browserOpened).toBe(false);
    expect((await signIn.login()).browserOpened).toBe(false);
    expect(opened).toEqual([start.authorizationUrl]);
    await redirect(start.authorizationUrl, { error: 'cleanup' });
  });

  it('forgets a stored token LinkedIn rejected, but not a newer one or LINKEDIN_ACCESS_TOKEN', async () => {
    const local = await signedIn();
    const session = await local.getSession();
    await local.store.write(token({ accessToken: 'newer-token' }));
    expect(await local.rejected(session)).toBe(false);
    expect(await local.store.read()).toMatchObject({ accessToken: 'newer-token' });
    expect(await local.rejected(await local.getSession())).toBe(true);
    expect(await local.store.read()).toBeUndefined();
    expect(await local.status()).toMatchObject({ authenticated: false });

    const environment = await signedIn(token({ accessToken: 'env-token' }), { accessToken: 'env-token' });
    expect(await environment.rejected(await environment.getSession())).toBe(false);
    expect(await environment.store.read()).toMatchObject({ accessToken: 'env-token' });
  });

  it("doesn't open the sign-in page with a Client Secret LinkedIn refuses", async () => {
    const opened: string[] = [];
    const signIn = auth({ clientSecret: 'mistyped-secret', redirectUri: await freeRedirect() }, async (url) => opened.push(url) > 0);
    await expect(signIn.login()).rejects.toThrow(/^invalid_client: Client authentication failed\. Check that the Client ID and Client Secret/);
    await expect(signIn.loginAndWait((url) => opened.push(url))).rejects.toThrow(/^invalid_client: /);
    expect(opened).toEqual([]);
  });

  it('tells Claude why the last browser sign-in failed, until the next one starts', async () => {
    // LinkedIn finds fault with the Client Secret only once the user has approved access.
    linkedin.on('/oauth/v2/introspectToken', () => new Response(null, { status: 503 }));
    const signIn = auth({ clientSecret: 'mistyped-secret', redirectUri: await freeRedirect() });
    const start = await signIn.login();
    const page = await redirect(start.authorizationUrl, { code: 'li-code' });
    expect(page.status).toBe(500);
    expect(await page.text()).toContain('Check that the Client ID and Client Secret you configured are the ones on the Auth tab');

    const failure = /not signed in to LinkedIn\. The last sign-in attempt failed: invalid_client: Client authentication failed\. Check that the Client ID/;
    await expect(signIn.getSession()).rejects.toThrow(failure);
    expect((await signIn.status()).message).toMatch(failure);
    const retry = await signIn.login();
    await expect(signIn.getSession()).rejects.toThrow(/^You are not signed in to LinkedIn\. Ask Claude/);
    await redirect(retry.authorizationUrl, { error: 'cleanup' });
  });

  it('reports a cancelled sign-in', async () => {
    const port = await freePort();
    const signIn = auth({ redirectUri: `http://localhost:${port}/callback` });
    const start = await signIn.login();
    expect(start.expiresInSeconds).toBeGreaterThan(590);
    expect(start.expiresInSeconds).toBeLessThanOrEqual(600);
    expect(start.redirectUri).toBe(`http://localhost:${port}/callback`);
    expect(start.browserOpened).toBe(false);
    const cancelled = expect(signIn.loginAndWait(() => {})).rejects.toThrow(/not completed: The user cancelled/);
    const response = await redirect(start.authorizationUrl, { error: 'user_cancelled_authorize', error_description: 'The user cancelled' });
    expect(response.status).toBe(400);
    await cancelled;
  });
});
