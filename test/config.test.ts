import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultFileDirs, loadLocalConfig, loadRemoteConfig } from '../src/config.js';
import { COMMUNITY_SCOPES, DEFAULT_SCOPES } from '../src/linkedin/scopes.js';
import { ConfigError } from '../src/errors.js';

const remoteEnv = {
  LINKEDIN_CLIENT_ID: 'id',
  LINKEDIN_CLIENT_SECRET: 'secret',
  PUBLIC_URL: 'https://linkedin-mcp.example.com',
  SERVER_SECRET: 'a'.repeat(32),
  LINKEDIN_ALLOWED_MEMBERS: '*',
};

describe('configuration', () => {
  it('has local defaults', () => {
    const config = loadLocalConfig({ XDG_CONFIG_HOME: '/cfg' });
    expect(config).toMatchObject({
      scopes: DEFAULT_SCOPES,
      redirectUri: 'http://localhost:8723/callback',
      tokenFile: normalize('/cfg/claude-linkedin-connector/token.json'),
      postHistoryFile: normalize('/cfg/claude-linkedin-connector/posts.json'),
      statisticsFile: normalize('/cfg/claude-linkedin-connector/statistics.json'),
      accessToken: undefined,
    });
    expect(loadLocalConfig({ LINKEDIN_TOKEN_FILE: '/secrets/linkedin.json' }).postHistoryFile).toBe(normalize('/secrets/posts.json'));
  });

  it('reads overrides and treats blank values as unset', () => {
    const config = loadLocalConfig({ LINKEDIN_SCOPES: 'openid,w_member_social', LINKEDIN_ACCESS_TOKEN: '  ', LINKEDIN_API_VERSION: '202608' });
    expect(config).toMatchObject({ scopes: ['openid', 'w_member_social'], accessToken: undefined, apiVersion: '202608' });
    expect(() => loadLocalConfig({ LINKEDIN_API_VERSION: '2026-08' })).toThrow(ConfigError);
    expect(loadLocalConfig({ LINKEDIN_REDIRECT_URI: 'http://localhost:9000/cb' }).redirectUri).toBe('http://localhost:9000/cb');
  });

  it('talks to LinkedIn itself unless told to use a stand-in', () => {
    expect(loadLocalConfig({})).toMatchObject({ apiBaseUrl: 'https://api.linkedin.com', oauthBaseUrl: 'https://www.linkedin.com' });
    const standIn = { LINKEDIN_API_BASE_URL: 'http://localhost:1/api', LINKEDIN_OAUTH_BASE_URL: 'http://localhost:1/oauth' };
    expect(loadLocalConfig(standIn)).toMatchObject({ apiBaseUrl: 'http://localhost:1/api', oauthBaseUrl: 'http://localhost:1/oauth' });
  });

  it('sends tokens only to an encrypted address, or to this computer', () => {
    const https = { LINKEDIN_API_BASE_URL: 'https://proxy.example/linkedin' };
    expect(loadLocalConfig(https).apiBaseUrl).toBe('https://proxy.example/linkedin');
    for (const name of ['LINKEDIN_API_BASE_URL', 'LINKEDIN_OAUTH_BASE_URL']) {
      for (const address of ['http://proxy.example', 'proxy.example', 'ftp://localhost', 'https://proxy.example/?key=1', 'https://proxy.example/#api']) {
        const error = new ConfigError(`${name} must be an https address (plain http is only allowed for localhost), got "${address}".`);
        expect(() => loadLocalConfig({ [name]: address }), address).toThrow(error);
        expect(() => loadRemoteConfig({ ...remoteEnv, [name]: address }), address).toThrow(error);
      }
    }
  });

  it('encrypts the token with the help of the keychain unless told not to', () => {
    expect(loadLocalConfig({}).keychain).toBe(true);
    expect(loadLocalConfig({ LINKEDIN_KEYCHAIN: 'false' }).keychain).toBe(false);
    expect(loadLocalConfig({ LINKEDIN_TOKEN_FILE: '/home/ada/token.json' })).toMatchObject({ checkUpdates: true, updateFile: join('/home/ada', 'update.json') });
    expect(loadLocalConfig({ LINKEDIN_CHECK_UPDATES: 'false' }).checkUpdates).toBe(false);
    expect([loadLocalConfig({}).language, loadLocalConfig({ LINKEDIN_LANGUAGE: ' de ' }).language]).toEqual([undefined, 'de']);
  });

  it('has the user approve what is published unless told not to', () => {
    expect(loadLocalConfig({}).askApproval).toBe(true);
    expect(loadLocalConfig({ LINKEDIN_ASK_APPROVAL: 'false' }).askApproval).toBe(false);
    expect(loadRemoteConfig(remoteEnv).askApproval).toBe(true);
    expect(loadRemoteConfig({ ...remoteEnv, LINKEDIN_ASK_APPROVAL: 'off' }).askApproval).toBe(false);
  });

  it('limits the memory a remote server uses for media', () => {
    expect(loadRemoteConfig(remoteEnv).mediaMemoryBytes).toBe(100 * 1024 * 1024);
    expect(loadRemoteConfig({ ...remoteEnv, MEDIA_MEMORY: '64' }).mediaMemoryBytes).toBe(64 * 1024 * 1024);
    expect(() => loadRemoteConfig({ ...remoteEnv, MEDIA_MEMORY: '0' })).toThrow(new ConfigError('MEDIA_MEMORY must be a whole number of at least 1, got "0".'));
  });

  it('asks for what the switches that are on need, of an app that has no other product', () => {
    expect(loadLocalConfig({ LINKEDIN_COMMENTS: 'true', LINKEDIN_PAGES: 'false' }).scopes).toEqual([...COMMUNITY_SCOPES, 'w_member_social_feed']);
    expect(loadLocalConfig({ LINKEDIN_COMMENTS: 'Yes', LINKEDIN_PAGES: '1' }).scopes).toEqual([...COMMUNITY_SCOPES, 'w_member_social_feed', 'w_organization_social', 'w_organization_social_feed']);
    expect(loadLocalConfig({ LINKEDIN_SCOPES: 'openid w_member_social_feed', LINKEDIN_COMMENTS: 'on', LINKEDIN_PAGES: '' }).scopes).toEqual([
      'openid',
      'w_member_social_feed',
    ]);
    expect(loadLocalConfig({ LINKEDIN_READ_PAGES: 'true' }).scopes).toEqual([...COMMUNITY_SCOPES, 'r_organization_social', 'r_organization_social_feed']);
    expect(loadLocalConfig({ LINKEDIN_STATISTICS: 'true', LINKEDIN_LIST_PAGES: 'true' }).scopes).toEqual([...COMMUNITY_SCOPES, 'r_member_postAnalytics', 'rw_organization_admin']);
    expect(loadLocalConfig({ LINKEDIN_PROFILE_STATISTICS: 'true' }).scopes).toEqual([...COMMUNITY_SCOPES, 'r_member_profileAnalytics']);
    for (const off of ['false', 'FALSE', '0', 'no', 'off', ' ']) expect(loadLocalConfig({ LINKEDIN_PAGES: off }).scopes, off).toEqual(DEFAULT_SCOPES);
    expect(() => loadLocalConfig({ LINKEDIN_PAGES: 'maybe' })).toThrow(new ConfigError('LINKEDIN_PAGES must be true or false, got "maybe".'));
  });

  it('warns that LinkedIn tells no email addresses to an app with the Community Management API', () => {
    const warnings = (env: object) => {
      const said: string[] = [];
      loadRemoteConfig({ ...remoteEnv, ...env }, (message) => said.push(message));
      return said;
    };
    const byEmail = { LINKEDIN_ALLOWED_MEMBERS: 'abc123, ada@example.com' };
    expect(warnings({ ...byEmail, LINKEDIN_COMMENTS: 'true' })).toEqual([
      'LINKEDIN_ALLOWED_MEMBERS has email addresses, but without the "email" scope, which an app with the Community Management API can\'t have, LinkedIn doesn\'t tell those. ' +
        'List LinkedIn member IDs instead: someone who is not on the list is told theirs when they try to connect.',
    ]);
    expect(warnings(byEmail)).toEqual([]);
    expect(warnings({ LINKEDIN_ALLOWED_MEMBERS: 'abc123', LINKEDIN_COMMENTS: 'true' })).toEqual([]);
  });

  it('limits local files to the usual folders, plus a working directory that is not above home', () => {
    const usual = ['/home/ada/Downloads', '/home/ada/Desktop', '/home/ada/Pictures'].map(normalize);
    const from = (cwd: string) => defaultFileDirs(cwd, '/home/ada', {}, 'linux', {});
    expect(from('/home/ada/project')).toEqual([...usual, '/home/ada/project']);
    expect(from('/srv/work')).toEqual([...usual, '/srv/work']);
    expect(from('/home/ada')).toEqual(usual);
    expect(from('/')).toEqual(usual);
    expect(from('/home')).toEqual(usual);
  });

  it('looks where the system says the folders are, and in the usual ones as well if they exist', () => {
    const home = mkdtempSync(join(tmpdir(), 'config-home-'));
    try {
      const [downloads, desktop, pictures] = ['Pobrane', 'Pulpit', 'Obrazy'].map((name) => join(home, name)) as [string, string, string];
      const dirs = (folders: Parameters<typeof defaultFileDirs>[4], platform: NodeJS.Platform = 'linux') => defaultFileDirs(home, home, {}, platform, folders);
      expect(dirs({ Downloads: downloads, Desktop: desktop, Pictures: pictures })).toEqual([downloads, desktop, pictures]);
      mkdirSync(join(home, 'Downloads'));
      expect(dirs({ Downloads: downloads })).toEqual([downloads, join(home, 'Downloads'), join(home, 'Desktop'), join(home, 'Pictures')]);
      const usual = ['Downloads', 'Desktop', 'Pictures'].map((name) => join(home, name));
      expect(dirs({ Downloads: usual[0]! })).toEqual(usual);
      // The home folder, which stands for a folder that was turned off, would open all of the user's files, as would one holding it.
      expect(dirs({ Downloads: home, Desktop: `${home}/`, Pictures: tmpdir() })).toEqual(usual);
      expect(dirs({ Desktop: '\\\\server\\ada\\Desktop' }, 'win32')).toEqual(usual);

      // As the system says it, when nobody else does.
      mkdirSync(join(home, '.config'));
      writeFileSync(join(home, '.config', 'user-dirs.dirs'), 'XDG_DESKTOP_DIR="$HOME/Pulpit"\n');
      expect(defaultFileDirs(home, home, {}, 'linux')).toEqual([usual[0], `${home}/Pulpit`, usual[2]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('adds the Desktop and Pictures folders OneDrive moves on Windows', () => {
    const home = 'C:\\Users\\ada';
    const env = { OneDrive: 'C:\\Users\\ada\\OneDrive', OneDriveConsumer: 'C:\\Users\\ada\\OneDrive', OneDriveCommercial: 'C:\\Users\\ada\\OneDrive - Acme' };
    expect(defaultFileDirs(home, home, env, 'win32', {})).toEqual([
      ...['Downloads', 'Desktop', 'Pictures'].map((name) => join(home, name)),
      join(env.OneDrive, 'Desktop'),
      join(env.OneDrive, 'Pictures'),
      join(env.OneDriveCommercial, 'Desktop'),
      join(env.OneDriveCommercial, 'Pictures'),
    ]);
    // Most have one OneDrive at most.
    expect(defaultFileDirs(home, home, { OneDrive: env.OneDrive }, 'win32', {}).slice(3)).toEqual([join(env.OneDrive, 'Desktop'), join(env.OneDrive, 'Pictures')]);
    expect(defaultFileDirs('/home/ada', '/home/ada', env, 'linux', {})).toEqual(['/home/ada/Downloads', '/home/ada/Desktop', '/home/ada/Pictures'].map(normalize));
  });

  it('reads LINKEDIN_FILE_DIRS, expanding ~ and resolving relative folders', () => {
    const config = loadLocalConfig({ LINKEDIN_FILE_DIRS: '~/Posts, assets ,/data/media' }, '/work');
    expect(config.fileDirs).toEqual([join(homedir(), 'Posts'), resolve('/work/assets'), resolve('/data/media')]);
    expect(loadLocalConfig({}, '/').fileDirs).toEqual(defaultFileDirs('/', homedir(), {}));
  });

  it('expands ~ in the paths of the token and secret files', () => {
    const config = loadLocalConfig({ LINKEDIN_TOKEN_FILE: '~/linkedin/token.json' });
    expect(config.tokenFile).toBe(`${homedir()}/linkedin/token.json`);
    expect(config.postHistoryFile).toBe(join(homedir(), 'linkedin', 'posts.json'));
    expect(() => loadLocalConfig({ LINKEDIN_CLIENT_SECRET_FILE: '~/no/such/secret' })).toThrow(
      new ConfigError(`LINKEDIN_CLIENT_SECRET_FILE: cannot read ${homedir()}/no/such/secret (ENOENT).`),
    );
  });

  it('validates remote settings', () => {
    const config = loadRemoteConfig(remoteEnv);
    expect(config).toMatchObject({
      port: 3000,
      host: '127.0.0.1',
      secret: 'a'.repeat(32),
      allowedMembers: ['*'],
      allowedHosts: undefined,
      trustProxy: false,
      oauthRateLimit: 60,
      mcpRateLimit: 120,
      shutdownTimeoutMs: 8000,
      keepAliveTimeoutMs: 65_000,
      previousSecret: undefined,
    });
    expect(config.allowedRedirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'loopback']);
    expect(loadRemoteConfig({ ...remoteEnv, HOST: '0.0.0.0', ALLOWED_HOSTS: 'a.example, b.example' })).toMatchObject({
      host: '0.0.0.0',
      allowedHosts: ['a.example', 'b.example'],
    });
    const redirects = (entries: string) => loadRemoteConfig({ ...remoteEnv, OAUTH_ALLOWED_REDIRECT_URIS: entries }).allowedRedirectUris;
    const allowed = ['*', 'loopback', 'https://app.example/*', 'http://localhost:3000/oauth/*', 'https://app.example/callback'];
    expect(redirects(allowed.join(','))).toEqual(allowed);
    for (const open of ['https://app.example*', 'https://app.example:*', 'https://*', 'https://app.example?/*']) {
      expect(() => redirects(`loopback,${open}`)).toThrow(
        new ConfigError(`OAUTH_ALLOWED_REDIRECT_URIS: "${open}" would also allow other hosts. End the host with a slash, as in https://host/*.`),
      );
    }
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_CLIENT_ID: '' })).toThrow(/LINKEDIN_CLIENT_ID/);
    for (const insecure of ['http://example.com', 'ftp://localhost']) {
      expect(() => loadRemoteConfig({ ...remoteEnv, PUBLIC_URL: insecure }), insecure).toThrow(
        new ConfigError('PUBLIC_URL must use https (plain http is only allowed for localhost testing).'),
      );
    }
    expect(() => loadRemoteConfig({ ...remoteEnv, PUBLIC_URL: 'https://example.com/linkedin' })).toThrow(/without a path/);
    expect(() => loadRemoteConfig({ ...remoteEnv, SERVER_SECRET: 'short' })).toThrow(
      'SERVER_SECRET must be at least 32 characters (try: openssl rand -base64 32).',
    );
    expect(loadRemoteConfig({ ...remoteEnv, PUBLIC_URL: 'http://localhost:3000' }).publicUrl.href).toBe('http://localhost:3000/');
    expect(() => loadRemoteConfig({ ...remoteEnv, PUBLIC_URL: 'linkedin-mcp.example.com' })).toThrow(
      new ConfigError('PUBLIC_URL "linkedin-mcp.example.com" is not a valid URL.'),
    );
  });

  it('reads PORT, refusing what is not a port', () => {
    expect(loadRemoteConfig({ ...remoteEnv, PORT: '8080' }).port).toBe(8080);
    // 0 lets the system choose.
    expect(loadRemoteConfig({ ...remoteEnv, PORT: '0' }).port).toBe(0);
    expect(loadRemoteConfig({ ...remoteEnv, PORT: '65535' }).port).toBe(65535);
    for (const port of ['65536', '-1', '80.5', 'http']) {
      expect(() => loadRemoteConfig({ ...remoteEnv, PORT: port })).toThrow(new ConfigError(`PORT "${port}" is not a valid port.`));
    }
  });

  it('requires an explicit member allowlist unless the server is only on localhost', () => {
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_ALLOWED_MEMBERS: undefined })).toThrow(
      new ConfigError(
        'LINKEDIN_ALLOWED_MEMBERS is required unless PUBLIC_URL is localhost: list the LinkedIn emails or member IDs allowed to connect, or set it to * to allow anyone.',
      ),
    );
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_ALLOWED_MEMBERS: ' , ' })).toThrow(/LINKEDIN_ALLOWED_MEMBERS/);
    const local = loadRemoteConfig({ ...remoteEnv, LINKEDIN_ALLOWED_MEMBERS: undefined, PUBLIC_URL: 'http://localhost:3000' });
    expect(local.allowedMembers).toEqual(['*']);
  });

  it('reads proxy, rate limit and shutdown settings', () => {
    const config = loadRemoteConfig({
      ...remoteEnv,
      TRUST_PROXY: '1',
      RATE_LIMIT_OAUTH: '0',
      RATE_LIMIT_MCP: '30',
      SHUTDOWN_TIMEOUT: '20',
      KEEP_ALIVE_TIMEOUT: '620',
    });
    expect(config).toMatchObject({ trustProxy: 1, oauthRateLimit: 0, mcpRateLimit: 30, shutdownTimeoutMs: 20_000, keepAliveTimeoutMs: 620_000 });
    // Trusting more than was meant would let clients choose the address their requests are counted under.
    const trusted = (TRUST_PROXY: string) => loadRemoteConfig({ ...remoteEnv, TRUST_PROXY }).trustProxy;
    expect(trusted('true')).toBe(true);
    expect(trusted('false')).toBe(false);
    // As YAML and Python write them.
    expect(trusted('True')).toBe(true);
    expect(trusted('FALSE')).toBe(false);
    // As the other yes/no settings take them, but for 0 and 1, which are numbers of proxies here.
    for (const yes of ['yes', 'On']) expect(trusted(yes), yes).toBe(true);
    for (const no of ['No', 'off']) expect(trusted(no), no).toBe(false);
    expect(trusted('0')).toBe(0);
    expect(trusted('1')).toBe(1);
    expect(trusted('12')).toBe(12);
    expect(trusted('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(trusted('loopback, 10.0.0.0/8')).toBe('loopback, 10.0.0.0/8');
    expect(() => loadRemoteConfig({ ...remoteEnv, RATE_LIMIT_MCP: '-1' })).toThrow(/RATE_LIMIT_MCP/);
    expect(() => loadRemoteConfig({ ...remoteEnv, SHUTDOWN_TIMEOUT: '1.5' })).toThrow('SHUTDOWN_TIMEOUT must be a whole number, got "1.5".');
    // 0 would keep idle connections open forever.
    expect(() => loadRemoteConfig({ ...remoteEnv, KEEP_ALIVE_TIMEOUT: '0' })).toThrow('KEEP_ALIVE_TIMEOUT must be a whole number of at least 1, got "0".');
    expect(loadRemoteConfig({ ...remoteEnv, KEEP_ALIVE_TIMEOUT: '1' }).keepAliveTimeoutMs).toBe(1000);
  });

  it('requires SERVER_SECRET unless the server is only on localhost, where it generates one with a warning', () => {
    expect(() => loadRemoteConfig({ ...remoteEnv, SERVER_SECRET: undefined })).toThrow(
      new ConfigError(
        'SERVER_SECRET is required unless PUBLIC_URL is localhost: set it to at least 32 characters (try: openssl rand -base64 32) and keep it across restarts.',
      ),
    );
    const warnings: string[] = [];
    const env = { ...remoteEnv, PUBLIC_URL: 'http://localhost:3000', SERVER_SECRET: undefined, LINKEDIN_ALLOWED_MEMBERS: 'Ada@Example.com, abc123' };
    const config = loadRemoteConfig(env, (m) => warnings.push(m));
    expect(config.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(warnings).toEqual(['SERVER_SECRET is not set; using a random one. Connections will stop working when the server restarts.']);
    expect(config.allowedMembers).toEqual(['ada@example.com', 'abc123']);
  });

  it('names everything that is missing at once', () => {
    const missing = (env: NodeJS.ProcessEnv) => {
      try {
        loadRemoteConfig(env);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        return (error as Error).message.split('\n').map((line) => line.split(':')[0]);
      }
      return [];
    };
    const [secret, members] = ['SERVER_SECRET is required unless PUBLIC_URL is localhost', 'LINKEDIN_ALLOWED_MEMBERS is required unless PUBLIC_URL is localhost'];
    expect(() => loadRemoteConfig({})).toThrow('Missing required environment variables: LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, PUBLIC_URL.\n');
    expect(missing({})).toEqual(['Missing required environment variables', secret, members]);
    expect(missing({ ...remoteEnv, SERVER_SECRET: '', LINKEDIN_ALLOWED_MEMBERS: '' })).toEqual([secret, members]);
    expect(missing({ PUBLIC_URL: 'http://localhost:3000' })).toEqual(['Missing required environment variables']);
    expect(missing(remoteEnv)).toEqual([]);
  });

  it('accepts the previous SERVER_SECRET during a rotation', () => {
    expect(loadRemoteConfig({ ...remoteEnv, SERVER_SECRET_PREVIOUS: 'b'.repeat(32) }).previousSecret).toBe('b'.repeat(32));
    expect(() => loadRemoteConfig({ ...remoteEnv, SERVER_SECRET_PREVIOUS: 'short' })).toThrow(
      'SERVER_SECRET_PREVIOUS must be at least 32 characters (try: openssl rand -base64 32).',
    );
  });
});

describe('secrets from files', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-secrets-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  function secretFile(name: string, contents: string): string {
    const path = join(dir, name);
    writeFileSync(path, contents);
    return path;
  }

  it('reads LINKEDIN_CLIENT_SECRET, SERVER_SECRET and SERVER_SECRET_PREVIOUS from *_FILE, trimming the trailing newline', () => {
    const config = loadRemoteConfig({
      ...remoteEnv,
      LINKEDIN_CLIENT_SECRET: undefined,
      LINKEDIN_CLIENT_SECRET_FILE: secretFile('client', 'file-secret\n'),
      SERVER_SECRET: undefined,
      SERVER_SECRET_FILE: secretFile('server', `${'c'.repeat(32)}\n`),
      SERVER_SECRET_PREVIOUS_FILE: secretFile('previous', 'd'.repeat(32)),
    });
    expect(config).toMatchObject({ clientSecret: 'file-secret', secret: 'c'.repeat(32), previousSecret: 'd'.repeat(32) });
    expect(loadLocalConfig({ LINKEDIN_CLIENT_SECRET_FILE: secretFile('local', 'local-secret') }).clientSecret).toBe('local-secret');
  });

  it('refuses a Client Secret as the Client ID, which everyone who connects would see in the sign-in link', () => {
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_CLIENT_ID: 'WPL_AP1.secret' })).toThrow(/^"LinkedIn Client ID" \(LINKEDIN_CLIENT_ID\) is set to a Client Secret/);
    // Not in local mode, where the server would fail to start without Claude learning why: signing in says it there.
    expect(loadLocalConfig({ LINKEDIN_CLIENT_ID: 'WPL_AP1.secret' }).clientId).toBe('WPL_AP1.secret');
  });

  it('explains unusable secret files', () => {
    const missing = join(dir, 'missing');
    expect(() => loadRemoteConfig({ ...remoteEnv, SERVER_SECRET: undefined, SERVER_SECRET_FILE: missing })).toThrow(
      `SERVER_SECRET_FILE: cannot read ${missing} (ENOENT).`,
    );
    const empty = secretFile('empty', ' \n');
    expect(() => loadRemoteConfig({ ...remoteEnv, SERVER_SECRET: undefined, SERVER_SECRET_FILE: empty })).toThrow(`SERVER_SECRET_FILE: ${empty} is empty.`);
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_CLIENT_SECRET_FILE: secretFile('client', 'x') })).toThrow(
      'Set either LINKEDIN_CLIENT_SECRET or LINKEDIN_CLIENT_SECRET_FILE, not both.',
    );
    expect(() => loadRemoteConfig({ ...remoteEnv, LINKEDIN_CLIENT_SECRET: undefined })).toThrow(
      'Missing required environment variables: LINKEDIN_CLIENT_SECRET.',
    );
  });
});
