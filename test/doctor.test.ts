import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Keychain } from '../src/auth/keychain.js';
import { ACCESS_TOKEN_HINT } from '../src/auth/hints.js';
import { LocalAuth } from '../src/auth/local-auth.js';
import { TokenStore } from '../src/auth/token-store.js';
import { loadLocalConfig } from '../src/config.js';
import { claudeSettings, examine, hiddenSettings, type Patient } from '../src/doctor.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { CONNECTIONS_CSV } from './helpers/connections.js';
import { API_BASE, FakeLinkedIn, fetchFailed, OAUTH_BASE } from './helpers/fake-linkedin.js';
import { tempDir } from './helpers/files.js';
import { freePort, serve } from './helpers/http.js';
import { SHARES_CSV } from './helpers/shares.js';

let home: string;
beforeEach(async () => {
  home = await tempDir('doctor');
});

/** A keychain that keeps nothing for long, and counts what it has. */
class StubKeychain implements Keychain {
  readonly name = 'the test keychain';
  kept = 0;
  async store(): Promise<string> {
    this.kept += 1;
    return 'key';
  }
  async load(): Promise<Buffer | undefined> {
    return undefined;
  }
  async remove(): Promise<void> {
    this.kept -= 1;
  }
}

/** Has the doctor look at a connector with these settings; without any, everything about it is as it should be. */
async function visit(env: Record<string, string> = {}, options: { signedIn?: boolean; linkedin?: FakeLinkedIn; fetch?: typeof fetch } & Partial<Patient> = {}) {
  const { signedIn = true, linkedin = new FakeLinkedIn(), fetch = linkedin.fetch, ...patient } = options;
  const config = loadLocalConfig({
    LINKEDIN_CLIENT_ID: 'test-client',
    LINKEDIN_CLIENT_SECRET: 'test-secret',
    LINKEDIN_TOKEN_FILE: join(home, 'token.json'),
    LINKEDIN_FILE_DIRS: home,
    LINKEDIN_API_BASE_URL: API_BASE,
    LINKEDIN_OAUTH_BASE_URL: OAUTH_BASE,
    LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${await freePort()}/callback`,
    ...env,
  });
  const version = new ApiVersion('202609');
  const store = new TokenStore(config.tokenFile);
  if (signedIn) await store.write({ version: 1, accessToken: 'li-token', scopes: ['openid', 'profile', 'email', 'w_member_social'], expiresAt: Date.UTC(2099, 0, 1), member: { id: 'abc123', name: 'Ada Lovelace' } });
  const auth = new LocalAuth({ config, version, store, fetch });
  const findings = await examine({ config, version, auth, keychain: new StubKeychain(), place: 'this terminal', env, fetch, ...patient });
  /** What it says about something, by the word that starts with. */
  const about = (what: string) => findings.find(({ message }) => message.startsWith(`${what}: `));
  return { findings, about, config, linkedin };
}

describe('the doctor', () => {
  it('finds nothing wrong where nothing is, and leaves everything as it was', async () => {
    await writeFile(join(home, 'Connections.csv'), CONNECTIONS_CSV);
    await writeFile(join(home, 'Shares.csv'), SHARES_CSV);
    const keychain = new StubKeychain();
    const { findings, config, linkedin } = await visit({}, { keychain });
    expect(findings.map(({ result }) => result)).toEqual(Array.from({ length: 7 }, () => 'fine'));
    expect(findings.map(({ message }) => message)).toEqual([
      'Settings: from this terminal, with a Client ID and a Client Secret.',
      'LinkedIn app: LinkedIn accepts the Client ID and Client Secret.',
      `Sign-in address: ${config.redirectUri} is free. Your LinkedIn app has to list it, exactly as written, on its Auth tab; only LinkedIn can tell whether it does.`,
      `Sign-in: Signed in as Ada Lovelace until 2099-01-01 (token stored in ${config.tokenFile}).`,
      'Keychain: the test keychain works, so your next sign-in is encrypted with a key it has.',
      `Folders: Claude can use files in ${home}.`,
      expect.stringMatching(/^Data export: \d+ connections, the newest from \d{4}-\d\d-\d\d \(.*Connections\.csv\); \d+ posts, the newest from \d{4}-\d\d-\d\d \(.*Shares\.csv\)\.$/),
    ]);
    expect(keychain.kept).toBe(0);
    expect(linkedin.requests.map(({ method, url }) => `${method} ${url.pathname}`).sort()).toEqual(['GET /v2/userinfo', 'POST /oauth/v2/introspectToken']);
  });

  it('says how to get settings when there are none, and leaves out what takes them', async () => {
    const { findings, about } = await visit({ LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '' });
    const missing = {
      result: 'problem',
      message:
        'Settings: no Client ID and Client Secret, neither in this terminal nor in Claude Code. For Claude Code, run "npx claude-linkedin-connector@latest setup". ' +
        'If you use the Claude Desktop extension or the Claude Code plugin, nothing may be wrong: those keep their settings to themselves, so ask Claude "Am I connected to LinkedIn?" instead.',
    };
    expect(about('Settings')).toEqual(missing);
    expect((await visit({ LINKEDIN_CLIENT_SECRET: '' })).about('Settings')).toEqual(missing);
    expect(findings.map(({ message }) => message.split(':')[0])).toEqual(['Settings', 'Keychain', 'Folders', 'Data export']);
    expect((await visit({ LINKEDIN_ACCESS_TOKEN: 'li-token' })).about('Settings')).toEqual({
      result: 'fine',
      message: 'Settings: from this terminal, with an access token of your own (LINKEDIN_ACCESS_TOKEN), so you need not sign in.',
    });
  });

  it('takes it for no problem that it cannot read the settings of the plugin or the extension', async () => {
    const none = { LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '' };
    const { findings, about } = await visit(none, { hiding: ['the Claude Code plugin'] });
    // Not to run setup, after which Claude Code would have the connector twice.
    expect(about('Settings')).toEqual({
      result: 'note',
      message: 'Settings: not checked, as only the Claude Code plugin can read those entered there. Ask Claude "Am I connected to LinkedIn?" instead. The rest was checked without them.',
    });
    expect(findings.map(({ message }) => message.split(':')[0])).toEqual(['Settings', 'Keychain', 'Folders', 'Data export']);
    expect((await visit(none, { hiding: ['the Claude Desktop extension'] })).about('Settings')).toEqual({
      result: 'note',
      message:
        'Settings: not checked, as only the Claude Desktop extension can read those entered there. Ask Claude "Am I connected to LinkedIn?" instead. The rest was checked without them. ' +
        'To use the connector in Claude Code too, run "npx claude-linkedin-connector@latest setup".',
    });
    expect((await visit(none, { hiding: ['the Claude Code plugin', 'the Claude Desktop extension'] })).about('Settings')).toEqual({
      result: 'note',
      message:
        'Settings: not checked, as only the Claude Code plugin and the Claude Desktop extension can read those entered there. Ask Claude "Am I connected to LinkedIn?" instead. The rest was checked without them.',
    });
    expect((await visit(none, { hiding: [] })).about('Settings')!.result).toBe('problem');
    // Those it can read count.
    expect((await visit({}, { hiding: ['the Claude Code plugin'] })).about('Settings')!.result).toBe('fine');
  });

  it('says what LinkedIn has against the app, or that it cannot be reached', async () => {
    const advice = 'Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.';
    expect((await visit({ LINKEDIN_CLIENT_SECRET: 'wrong' })).about('LinkedIn app')).toEqual({ result: 'problem', message: `LinkedIn app: Client authentication failed. ${advice}` });
    expect((await visit({ LINKEDIN_CLIENT_ID: 'WPL_swapped' })).about('LinkedIn app')).toEqual({ result: 'problem', message: expect.stringContaining('so the two may be swapped') });
    const linkedin = new FakeLinkedIn();
    linkedin.on('/oauth/v2/introspectToken', () => new Response('<title>Blocked</title>', { status: 403 }));
    expect((await visit({}, { linkedin })).about('LinkedIn app')).toEqual({ result: 'note', message: expect.stringContaining("LinkedIn didn't say whether it accepts") });
    // JSON, but not LinkedIn's.
    for (const body of ['"ok"', 'true', 'null', '[]']) {
      const proxied = new FakeLinkedIn();
      proxied.on('/oauth/v2/introspectToken', () => new Response(body));
      expect((await visit({}, { linkedin: proxied })).about('LinkedIn app')).toEqual({ result: 'note', message: expect.stringContaining("LinkedIn didn't say whether it accepts") });
    }
    const offline = await visit({}, { fetch: () => Promise.reject(fetchFailed('ENOTFOUND')) });
    const unreachable = 'Could not reach LinkedIn (ENOTFOUND). Check the internet connection and try again.';
    expect(offline.about('LinkedIn app')).toEqual({ result: 'problem', message: `LinkedIn app: ${unreachable}` });
    expect(offline.about('Sign-in')).toEqual({ result: 'problem', message: `Sign-in: ${unreachable}` });
  });

  it('says when the browser could not come back from LinkedIn', async () => {
    const { url } = await serve(() => {});
    expect((await visit({ LINKEDIN_REDIRECT_URI: `${url}/callback` })).about('Sign-in address')).toEqual({ result: 'problem', message: expect.stringContaining(' is already in use, so the sign-in callback cannot listen on ') });
    expect((await visit({ LINKEDIN_REDIRECT_URI: 'https://example.com/callback' })).about('Sign-in address')).toEqual({ result: 'problem', message: expect.stringContaining('must look like http://localhost:<port>/<path>') });
  });

  it('says whether the user is signed in, and LinkedIn still takes that', async () => {
    expect((await visit({}, { signedIn: false })).about('Sign-in')).toEqual({ result: 'note', message: expect.stringMatching(/^Sign-in: You are not signed in to LinkedIn\./) });
    const linkedin = new FakeLinkedIn();
    linkedin.validTokens.clear();
    expect((await visit({}, { linkedin })).about('Sign-in')).toEqual({
      result: 'problem',
      message:
        'Sign-in: LinkedIn no longer accepts it, as when you withdrew the access you gave. Ask Claude to "show my LinkedIn profile": it then finds that out too, and opens LinkedIn\'s sign-in page.',
    });
    // Signing in again wouldn't replace this one.
    expect((await visit({ LINKEDIN_ACCESS_TOKEN: 'revoked' }, { linkedin })).about('Sign-in')).toEqual({
      result: 'problem',
      message: `Sign-in: LinkedIn no longer accepts the access token in LINKEDIN_ACCESS_TOKEN. ${ACCESS_TOKEN_HINT}`,
    });
    // Of an app with the Community Management API, too.
    linkedin.requests.length = 0;
    expect((await visit({ LINKEDIN_ACCESS_TOKEN: 'revoked', LINKEDIN_COMMENTS: 'true' }, { linkedin })).about('Sign-in')!.result).toBe('problem');
    expect(linkedin.requests.map(({ url }) => url.pathname)).toContain('/v2/me');
    // Another refusal doesn't say that the sign-in is over.
    const refusing = new FakeLinkedIn();
    refusing.refuse('/v2/userinfo', 403, 'Not allowed');
    expect((await visit({}, { linkedin: refusing })).about('Sign-in')).toEqual({ result: 'problem', message: 'Sign-in: Not allowed.' });
    expect((await visit({ LINKEDIN_COMMENTS: 'true' })).about('Sign-in')).toEqual({ result: 'note', message: expect.stringContaining('predates the w_member_social_feed permission') });
  });

  it('says whether the sign-in is encrypted', async () => {
    const keychain = Object.assign(new StubKeychain(), { store: () => Promise.reject(new Error('it is locked')) });
    expect((await visit({}, { keychain })).about('Keychain')).toEqual({ result: 'note', message: expect.stringContaining('Keychain: it is locked. So your sign-in is stored without encryption, in a file only you can read.') });
    expect((await visit({}, { keychain: undefined })).about('Keychain')).toEqual({ result: 'note', message: expect.stringContaining('turned off with LINKEDIN_KEYCHAIN') });
  });

  it('says which folders it cannot use', async () => {
    const missing = join(home, 'missing');
    const named = await visit({ LINKEDIN_FILE_DIRS: `${home},${missing}` });
    expect(named.about('Folders')).toEqual({ result: 'problem', message: `Folders: there is no ${missing}, which LINKEDIN_FILE_DIRS names. Correct it, or create the folder.` });
    // Of the usual ones, not everyone has all.
    expect((await visit({ LINKEDIN_FILE_DIRS: `${home},${missing}` }, { env: {} })).about('Folders')).toEqual({ result: 'fine', message: `Folders: Claude can use files in ${home}.` });
    expect((await visit({ LINKEDIN_FILE_DIRS: missing }, { env: {} })).about('Folders')).toEqual({ result: 'note', message: 'Folders: none to read files from. Set LINKEDIN_FILE_DIRS to one.' });
  });

  it('says what is missing from the data export', async () => {
    const none = (await visit()).about('Data export');
    expect(none).toEqual({ result: 'note', message: expect.stringMatching(/^Data export: none found, so Claude can't search your connections or find older posts\. Request the larger archive at https/) });
    await writeFile(join(home, 'Connections.csv'), CONNECTIONS_CSV);
    expect((await visit()).about('Data export')).toEqual({ result: 'note', message: expect.stringContaining('Connections.csv). It has no posts. Request the larger archive') });
  });

  it('goes by the dates it can read for the newest connection', async () => {
    const file = join(home, 'Connections.csv');
    const newest = async (...dates: string[]) => {
      await writeFile(file, ['First Name,Last Name,Connected On', ...dates.map((date) => `Ada,Lovelace,${date}`)].join('\n'));
      return (await visit()).about('Data export')!.message;
    };
    expect(await newest('15 Oct 2026', '31/12/2019', 'unknown')).toContain(`Data export: 3 connections, the newest from 2026-10-15 (${file}).`);
    expect(await newest('unknown')).toContain(`Data export: 1 connections (${file}).`);
  });

  it('knows that Node.js ignores a proxy unless told not to', async () => {
    const proxy = { HTTPS_PROXY: 'http://proxy.example.com:8080' };
    expect((await visit(proxy)).about('Proxy')).toEqual({ result: 'note', message: expect.stringContaining('set NODE_USE_ENV_PROXY=1 too') });
    expect((await visit({ ...proxy, NODE_USE_ENV_PROXY: '1' })).about('Proxy')).toEqual({ result: 'fine', message: 'Proxy: HTTPS_PROXY is used.' });
  });

  it('mentions a newer version', async () => {
    expect((await visit({}, { updateNotice: 'Version 9.0.0 is out.' })).findings.at(-1)).toEqual({ result: 'note', message: 'Version: Version 9.0.0 is out.' });
  });
});

const save = async (path: string[], config: object | string) => {
  await mkdir(join(home, ...path.slice(0, -1)), { recursive: true });
  await writeFile(join(home, ...path), typeof config === 'string' ? config : JSON.stringify(config));
};

describe('the settings of the Claude apps', () => {
  const server = (id: string) => ({ env: { LINKEDIN_CLIENT_ID: id } });
  const found = (env: Record<string, string> = {}, cwd = '/work') => claudeSettings(env, home, cwd);

  it('are those of the project, then of all projects, then of Claude Desktop', async () => {
    expect(await found()).toBeUndefined();
    await save(['Library', 'Application Support', 'Claude', 'claude_desktop_config.json'], { mcpServers: { other: {}, linkedin: server('desktop') } });
    expect(await found()).toEqual({ place: '"linkedin" in Claude Desktop', ...server('desktop') });
    await save(['.claude.json'], { mcpServers: { other: { env: { KEY: 'x' } }, li: server('user') }, projects: { '/elsewhere': { mcpServers: { li: server('elsewhere') } } } });
    expect(await found()).toEqual({ place: '"li" in Claude Code', ...server('user') });
    await save(['.claude.json'], { mcpServers: { li: server('user') }, projects: { '/work': { mcpServers: { li: server('work') } } } });
    expect(await found()).toEqual({ place: '"li" in Claude Code', ...server('work') });
    await save(['config', '.claude.json'], { mcpServers: { li: { env: { LINKEDIN_ACCESS_TOKEN: 'x' } } } });
    expect(await found({ CLAUDE_CONFIG_DIR: join(home, 'config') })).toEqual({ place: '"li" in Claude Code', env: { LINKEDIN_ACCESS_TOKEN: 'x' } });
  });

  it('are found for a project on Windows, whose path Claude Code may write with slashes', async () => {
    for (const path of ['C:/work', 'C:\\work']) {
      await save(['.claude.json'], { projects: { [path]: { mcpServers: { li: server(path) } } } });
      expect((await found({}, 'C:\\work'))?.env).toEqual(server(path).env);
    }
  });

  it('are found where each system has them', async () => {
    await save(['.config', 'Claude', 'claude_desktop_config.json'], { mcpServers: { linkedin: server('linux') } });
    expect((await found())?.env).toEqual(server('linux').env);
    await save(['Roaming', 'Claude', 'claude_desktop_config.json'], { mcpServers: { linkedin: server('windows') } });
    expect((await found({ APPDATA: join(home, 'Roaming') }))?.env).toEqual(server('windows').env);
  });

  it('are none when the files are damaged, or have none', async () => {
    for (const config of ['damaged', 'null', '{"mcpServers":{"linkedin":{"command":"npx"},"none":null}}']) {
      await save(['.claude.json'], config);
      expect(await found()).toBeUndefined();
    }
  });
});

describe('what keeps its settings to itself', () => {
  const PLUGIN = 'the Claude Code plugin';
  const EXTENSION = 'the Claude Desktop extension';
  const hiding = (env: Record<string, string> = {}) => hiddenSettings(env, home, join(home, 'work'));
  const enabled = (on: unknown) => ({ enabledPlugins: { 'other@market': true, 'linkedin@claude-linkedin-connector': on } });

  it('is the plugin, when it is turned on where Claude Code looks', async () => {
    expect(await hiding()).toEqual([]);
    await save(['.claude', 'settings.json'], { enabledPlugins: { 'other@market': true, 'linkedin@elsewhere': true } });
    expect(await hiding()).toEqual([]);
    await save(['.claude', 'settings.json'], enabled(true));
    expect(await hiding()).toEqual([PLUGIN]);
    // Another folder for Claude Code's settings takes the place of the usual one.
    expect(await hiding({ CLAUDE_CONFIG_DIR: join(home, 'config') })).toEqual([]);
    await save(['config', 'settings.json'], enabled(true));
    expect(await hiding({ CLAUDE_CONFIG_DIR: join(home, 'config') })).toEqual([PLUGIN]);
  });

  it('goes by the settings of the project before those of the user, and by the user\'s own for it first', async () => {
    await save(['.claude', 'settings.json'], enabled(true));
    await save(['work', '.claude', 'settings.json'], enabled(false));
    expect(await hiding()).toEqual([]);
    await save(['work', '.claude', 'settings.local.json'], enabled(true));
    expect(await hiding()).toEqual([PLUGIN]);
  });

  it('is the extension, which is known by its manifest, where each system has it', async () => {
    const extension = (id: string) => ['Claude', 'Claude Extensions', id, 'manifest.json'];
    await save(['.config', ...extension('one')], { name: 'another-extension' });
    await save(['.config', ...extension('two')], 'damaged');
    await save(['.config', ...extension('three')], 'null');
    expect(await hiding()).toEqual([]);
    await save(['.config', ...extension('four')], { name: 'claude-linkedin-connector' });
    expect(await hiding()).toEqual([EXTENSION]);
    expect(await hiding({ APPDATA: join(home, 'Roaming') })).toEqual([]);
    await save(['Roaming', ...extension('one')], { name: 'claude-linkedin-connector' });
    expect(await hiding({ APPDATA: join(home, 'Roaming') })).toEqual([EXTENSION]);
    await save(['.claude', 'settings.json'], enabled(true));
    expect(await hiding()).toEqual([PLUGIN, EXTENSION]);
  });

  it('is nothing when the settings are damaged, or have no plugins', async () => {
    for (const settings of ['damaged', 'null', '{}', '{"enabledPlugins":null}']) {
      await save(['.claude', 'settings.json'], settings);
      expect(await hiding()).toEqual([]);
    }
  });
});
