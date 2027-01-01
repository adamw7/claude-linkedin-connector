import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadLocalConfig } from '../src/config.js';
import { FakeLinkedIn, overHttp } from './helpers/fake-linkedin.js';
import { callbackUrl, freePort, startServer, type TestServer } from './helpers/http.js';

const SCRIPT = fileURLToPath(new URL('../scripts/setup-claude-code.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const nodeMajor = Number(process.versions.node.split('.')[0]);

// A stand-in for the `claude` CLI that logs its arguments; `mcp get` succeeds when FAKE_EXISTS is set.
const FAKE_CLAUDE = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
if [ "$1 $2" = "mcp get" ]; then [ -n "$FAKE_EXISTS" ]; exit $?; fi
exit 0
`;

/** A stand-in for npx, which fails when FAKE_NPX_ERROR is set. */
const FAKE_NPX = `#!/bin/sh
printf 'npx %s%s\\n' "$*" "\${npm_config_package+ with npm_config_package}" >> "$FAKE_LOG"
if [ -n "$FAKE_NPX_ERROR" ]; then echo "$FAKE_NPX_ERROR" >&2; exit 7; fi
`;

/** A stand-in for what opens a page in the browser, on Linux and macOS. */
const FAKE_OPENER = `#!/bin/sh
printf 'browser %s\\n' "$1" >> "$FAKE_LOG"
`;

/** A stand-in for what fills the clipboard, on Linux and macOS. */
const FAKE_CLIPBOARD = `#!/bin/sh
printf 'clipboard %s\\n' "$(cat)" >> "$FAKE_LOG"
`;

const FAKES = { claude: FAKE_CLAUDE, npx: FAKE_NPX, 'xdg-open': FAKE_OPENER, open: FAKE_OPENER, xclip: FAKE_CLIPBOARD, pbcopy: FAKE_CLIPBOARD };

/** Makes the script take its piped stdin for a terminal, so that it asks. */
const FAKE_TERMINAL = `data:text/javascript,${encodeURIComponent('process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;')}`;

describe.skipIf(process.platform === 'win32' || nodeMajor < 24)('setup-claude-code script', () => {
  let dir: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'setup-test-'));
    log = join(dir, 'claude.log');
    for (const [name, script] of Object.entries(FAKES)) writeFileSync(join(dir, name), script, { mode: 0o755 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** An environment for a new run of the script, which finds the stand-ins first. They log to an empty file. */
  function environment(env: Record<string, string>) {
    rmSync(log, { force: true });
    // Nothing goes into the developer's keychain.
    return { PATH: `${dir}${delimiter}${process.env.PATH}`, HOME: dir, FAKE_LOG: log, LINKEDIN_KEYCHAIN: 'false', LINKEDIN_CHECK_UPDATES: 'false', ...env };
  }

  /** What the last run called, the registrations among it (`adds`) with their settings, and the first one in full. */
  function logged() {
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    const adds = calls.filter((call) => call.startsWith('mcp add-json'));
    const servers = adds.map((add) => JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)));
    const envs: Record<string, string>[] = servers.map((server) => server.env);
    return { calls, adds, envs, env: envs[0], server: servers[0], scope: adds[0]?.split(' ').at(-1) };
  }

  function setup(args: string[], env: Record<string, string> = {}, { login = false } = {}) {
    const result = spawnSync(process.execPath, [SCRIPT, '--skip-build', ...(login ? [] : ['--no-login']), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: environment({ LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'secret-456', ...env }),
    });
    return { ...result, ...logged() };
  }

  it('registers the built server with the LinkedIn credentials in user scope', () => {
    const { status, adds, server } = setup([]);
    expect(status).toBe(0);
    expect(adds).toEqual([expect.stringMatching(/^mcp add-json linkedin \{.*\} --scope user$/)]);
    expect(server).toEqual({
      type: 'stdio',
      command: process.execPath,
      args: [ENTRY],
      env: { LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'secret-456', LINKEDIN_SCOPES: 'openid profile email w_member_social' },
    });
  });

  it('takes credentials, scopes, name and config scope from flags', () => {
    const { status, adds, env } = setup(
      ['--client-id', 'flag-id', '--client-secret', 'flag-secret', '--scopes', 'openid', '--name', 'li', '--scope', 'local'],
      { LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '' },
    );
    expect(status).toBe(0);
    expect(adds).toEqual([expect.stringMatching(/^mcp add-json li \{.*\} --scope local$/)]);
    expect(env).toEqual({ LINKEDIN_CLIENT_ID: 'flag-id', LINKEDIN_CLIENT_SECRET: 'flag-secret', LINKEDIN_SCOPES: 'openid' });
  });

  it('registers the redirect URL and folders the sign-in uses, so the server uses them too', () => {
    for (const folder of ['Documents', 'Downloads']) mkdirSync(join(dir, folder));
    expect(setup(['--redirect-uri', 'http://localhost:9000/cb', '--file-dirs', '~/Documents,~/Downloads']).env).toEqual({
      LINKEDIN_CLIENT_ID: 'id-123',
      LINKEDIN_CLIENT_SECRET: 'secret-456',
      LINKEDIN_SCOPES: 'openid profile email w_member_social',
      LINKEDIN_REDIRECT_URI: 'http://localhost:9000/cb',
      LINKEDIN_FILE_DIRS: '~/Documents,~/Downloads',
    });
    expect(setup([], { LINKEDIN_REDIRECT_URI: ' http://127.0.0.1:9001/callback ', LINKEDIN_FILE_DIRS: '/srv/media' }).env).toMatchObject({
      LINKEDIN_REDIRECT_URI: 'http://127.0.0.1:9001/callback',
      LINKEDIN_FILE_DIRS: '/srv/media',
    });
    expect(setup(['--redirect-uri', 'http://[::1]:9002/cb'], { LINKEDIN_REDIRECT_URI: 'http://localhost:9001/callback' }).env).toMatchObject({
      LINKEDIN_REDIRECT_URI: 'http://[::1]:9002/cb',
    });
  });

  it('refuses a redirect URL the connector cannot listen on before registering anything', () => {
    for (const uri of ['not a url', 'https://localhost:9000/cb', 'http://example.com:9000/cb', 'http://localhost/cb', 'http://localhost:0/cb']) {
      const { status, stderr, adds } = setup(['--redirect-uri', uri]);
      expect(status).toBe(1);
      expect(stderr).toContain(`--redirect-uri must look like http://localhost:<port>/<path> (got "${uri}").`);
      expect(adds).toEqual([]);
    }
    expect(setup([], { LINKEDIN_REDIRECT_URI: 'localhost:8723/callback' }).stderr).toContain(
      'LINKEDIN_REDIRECT_URI must look like http://localhost:<port>/<path> (got "localhost:8723/callback").',
    );
  });

  it('refuses folders that are not there before registering anything', () => {
    mkdirSync(join(dir, 'Documents'));
    const refusal = (dirs: string) => {
      const { status, stderr, adds } = setup(['--file-dirs', dirs]);
      expect(adds).toHaveLength(status === 0 ? 1 : 0);
      return stderr;
    };
    expect(refusal(`~/Documnts, ~/Documents,${dir}/claude`)).toBe(
      `\nSetup failed: --file-dirs: there is no folder ${dir}/Documnts or ${dir}/claude. Check the spelling, or create it first.\n`,
    );
    // The home folder itself, and one that depends on where Claude Code runs.
    expect(refusal('~,~/Documents,media')).toBe('');
    // Folders registered before may be gone by now, which mustn't stop an update.
    expect(setup([], { LINKEDIN_FILE_DIRS: '/none/such' }).status).toBe(0);
  });

  it('adds the scopes for --comments, --pages, --list-pages, --statistics, --profile-statistics and --read-pages', () => {
    const scopes = (args: string[]) => setup(args).env?.LINKEDIN_SCOPES;
    expect(scopes(['--comments', '--pages'])).toBe('r_basicprofile w_member_social w_member_social_feed w_organization_social w_organization_social_feed');
    // Posting as a Page takes another scope than commenting as one, which setup left out up to 0.9.0.
    expect(scopes(['--scopes', 'r_basicprofile w_organization_social', '--pages'])).toBe('r_basicprofile w_organization_social w_organization_social_feed');
    expect(scopes(['--scopes', 'openid,w_member_social_feed', '--comments'])).toBe('openid,w_member_social_feed');
    // Blank ones mean the defaults, as for the connector.
    expect(scopes(['--scopes', '', '--comments'])).toBe('r_basicprofile w_member_social w_member_social_feed');
    expect(scopes(['--scopes', ' '])).toBe('openid profile email w_member_social');
    expect(scopes(['--list-pages', '--statistics'])).toBe('r_basicprofile w_member_social rw_organization_admin r_member_postAnalytics');
    expect(scopes(['--profile-statistics'])).toBe('r_basicprofile w_member_social r_member_profileAnalytics');
    expect(scopes(['--read-pages'])).toBe('r_basicprofile w_member_social r_organization_social r_organization_social_feed');
    expect(scopes(['--scopes', 'openid,r_organization_social', '--read-pages'])).toBe('openid,r_organization_social r_organization_social_feed');
  });

  describe('run again for a server that is registered', () => {
    const NO_CREDENTIALS = { LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '', FAKE_EXISTS: '1' };
    const CURRENT = {
      LINKEDIN_CLIENT_ID: 'old-id',
      LINKEDIN_CLIENT_SECRET: 'old-secret',
      LINKEDIN_SCOPES: 'openid profile email w_member_social w_member_social_feed',
      LINKEDIN_REDIRECT_URI: 'http://localhost:9000/cb',
      LINKEDIN_FILE_DIRS: '/srv/media',
      LINKEDIN_API_VERSION: '202608',
    };
    const inUserScope = (env: Record<string, string>) => ({ mcpServers: { linkedin: { type: 'stdio', env } } });
    const inLocalScope = (env: Record<string, string>) => ({ projects: { [ROOT]: inUserScope(env) } });

    /** Runs setup with Claude Code's config file holding `config`, and returns what it registers. */
    function change(config: unknown, args: string[], env: Record<string, string> = {}, configDir = dir) {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, '.claude.json'), typeof config === 'string' ? config : JSON.stringify(config));
      return setup(args, { ...NO_CREDENTIALS, ...env });
    }

    it('keeps the settings that are not given', () => {
      expect(change(inUserScope(CURRENT), ['--yes'])).toMatchObject({ status: 0, env: CURRENT, scope: 'user' });
      expect(change(inUserScope(CURRENT), ['--yes', '--file-dirs', dir]).env).toEqual({ ...CURRENT, LINKEDIN_FILE_DIRS: dir });
      expect(change(inUserScope(CURRENT), ['--yes', '--pages']).env).toEqual({
        ...CURRENT,
        // What goes with an app for these, which has no other product.
        LINKEDIN_SCOPES: 'r_basicprofile w_member_social w_member_social_feed w_organization_social w_organization_social_feed',
      });
      expect(change(inUserScope(CURRENT), ['--yes'], { LINKEDIN_CLIENT_SECRET: 'new-secret' }).env).toEqual({
        ...CURRENT,
        LINKEDIN_CLIENT_SECRET: 'new-secret',
      });
    });

    it('turns settings off again', () => {
      const { LINKEDIN_FILE_DIRS: _, ...withoutFolders } = CURRENT;
      expect(change(inUserScope(CURRENT), ['--yes', '--file-dirs', '']).env).toEqual(withoutFolders);
      expect(change(inUserScope({ ...CURRENT, LINKEDIN_COMMENTS: 'true' }), ['--yes', '--no-comments']).env).toEqual({
        ...CURRENT,
        LINKEDIN_SCOPES: 'openid profile email w_member_social',
      });
      expect(change(inUserScope({ ...CURRENT, LINKEDIN_LIST_PAGES: 'true', LINKEDIN_STATISTICS: 'true' }), ['--yes', '--no-list-pages', '--no-statistics']).env).toEqual(CURRENT);
      expect(change(inUserScope({ ...CURRENT, LINKEDIN_PROFILE_STATISTICS: 'true' }), ['--yes', '--no-profile-statistics']).env).toEqual(CURRENT);
      const reading = { ...CURRENT, LINKEDIN_SCOPES: `${CURRENT.LINKEDIN_SCOPES} r_organization_social r_organization_social_feed`, LINKEDIN_READ_PAGES: 'true' };
      expect(change(inUserScope(reading), ['--yes', '--no-read-pages']).env).toEqual(CURRENT);
      // Back to what the app of someone who never had the Community Management API grants, and other scopes stay as they are.
      const community = { ...CURRENT, LINKEDIN_SCOPES: 'r_basicprofile w_member_social w_member_social_feed rw_organization_admin' };
      const scopes = (env: object, ...args: string[]) => change(inUserScope({ ...CURRENT, ...env }), ['--yes', ...args]).env!.LINKEDIN_SCOPES;
      expect(scopes(community, '--no-list-pages')).toBe('r_basicprofile w_member_social w_member_social_feed');
      expect(scopes(community, '--no-list-pages', '--no-comments')).toBe('openid profile email w_member_social');
      expect(scopes(community, '--statistics')).toBe(`${community.LINKEDIN_SCOPES} r_member_postAnalytics`);
      expect(scopes({ LINKEDIN_SCOPES: 'openid w_member_social' }, '--comments')).toBe('openid w_member_social w_member_social_feed');
      expect(scopes({ LINKEDIN_SCOPES: 'openid w_member_social_feed' }, '--no-comments')).toBe('openid');
      const both = change(inUserScope(CURRENT), ['--yes', '--pages', '--no-pages']);
      expect(both.stderr).toContain('Pass either --pages or --no-pages, not both.');
      expect(both.env).toBeUndefined();
    });

    it('keeps what was turned on by hand, and asks for no scopes that its app has no product for', () => {
      const { LINKEDIN_SCOPES: _, ...byHand } = CURRENT;
      const comments = { ...byHand, LINKEDIN_COMMENTS: 'true' };
      const scopes = (env: Record<string, string>, ...args: string[]) => change(inUserScope(env), ['--yes', ...args]).env!.LINKEDIN_SCOPES;
      const [community, usual] = ['r_basicprofile w_member_social', 'openid profile email w_member_social'];
      const updated = change(inUserScope(comments), ['--yes']).env!;
      expect(updated).toEqual({ ...comments, LINKEDIN_SCOPES: community });
      // What the connector asks LinkedIn for stays the same, also once setup is run again.
      expect(loadLocalConfig(updated).scopes).toEqual(loadLocalConfig(comments).scopes);
      expect(change(inUserScope(updated), ['--yes']).env).toEqual(updated);
      for (const on of ['1', 'Yes', ' on ', 'TRUE']) expect(scopes({ ...byHand, LINKEDIN_READ_PAGES: on }), on).toBe(community);
      for (const off of ['false', '0', 'no', 'off', '']) expect(scopes({ ...byHand, LINKEDIN_READ_PAGES: off }), off).toBe(usual);
      expect(scopes(comments, '--scopes', '')).toBe(community);
      expect(scopes(comments, '--statistics')).toBe(`${community} r_member_postAnalytics`);
      // Back to the usual ones only once nothing is left that needs the other app.
      for (const env of [comments, updated]) {
        expect(scopes(env, '--no-comments')).toBe(usual);
        expect(scopes({ ...env, LINKEDIN_PAGES: 'true' }, '--no-comments')).toBe(community);
        expect(scopes({ ...env, LINKEDIN_PAGES: 'true' }, '--no-comments', '--no-pages')).toBe(usual);
      }
      // Those somebody chose stay as they are.
      expect(scopes({ ...comments, LINKEDIN_SCOPES: usual })).toBe(usual);
    });

    it('leaves asking before something is published to Claude, and has the connector ask again', () => {
      const off = { ...CURRENT, LINKEDIN_ASK_APPROVAL: 'false' };
      expect(change(inUserScope(CURRENT), ['--yes', '--no-ask-approval']).env).toEqual(off);
      // Until it is turned on again, like the other settings.
      expect(change(inUserScope(off), ['--yes']).env).toEqual(off);
      expect(change(inUserScope(off), ['--yes', '--ask-approval']).env).toEqual(CURRENT);
      const both = change(inUserScope(CURRENT), ['--yes', '--ask-approval', '--no-ask-approval']);
      expect(both.stderr).toContain('Pass either --ask-approval or --no-ask-approval, not both.');
      expect(both.env).toBeUndefined();
    });

    it('keeps the config scope, whose settings are the ones in use, unless another is given', () => {
      const config = { ...inUserScope({ ...CURRENT, LINKEDIN_CLIENT_ID: 'other' }), ...inLocalScope(CURRENT) };
      expect(change(config, ['--yes'])).toMatchObject({ env: CURRENT, scope: 'local' });
      expect(change(config, ['--yes', '--scope', 'user'])).toMatchObject({ env: CURRENT, scope: 'user' });
    });

    it("doesn't use the Client Secret with another app's Client ID", () => {
      const { status, stderr, env } = change(inUserScope(CURRENT), ['--yes', '--client-id', 'new-id']);
      expect(status).toBe(1);
      expect(stderr).toContain('Pass --client-secret or set LINKEDIN_CLIENT_SECRET.');
      expect(env).toBeUndefined();
    });

    it('reads the config folder Claude Code is set to use, and does without a file it cannot read', () => {
      const elsewhere = join(dir, 'claude-config');
      expect(change(inUserScope(CURRENT), ['--yes'], { CLAUDE_CONFIG_DIR: elsewhere }, elsewhere).env).toEqual(CURRENT);
      expect(change('{ not JSON', ['--yes']).stderr).toContain('Pass --client-id or set LINKEDIN_CLIENT_ID.');
    });
  });
  it('refuses to overwrite an existing server unless --yes is given', () => {
    const refused = setup([], { FAKE_EXISTS: '1' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('already exists. Run "node scripts/setup-claude-code.mjs --yes" to replace it');
    expect(refused.adds).toEqual([]);

    const replaced = setup(['--yes'], { FAKE_EXISTS: '1' });
    expect(replaced.status).toBe(0);
    const removeAt = replaced.calls.indexOf('mcp remove linkedin --scope local');
    expect(replaced.calls).toContain('mcp remove linkedin --scope user');
    expect(removeAt).toBeGreaterThan(-1);
    expect(replaced.calls.findIndex((call) => call.startsWith('mcp add-json'))).toBeGreaterThan(removeAt);
  });

  describe('when Claude Code refuses the new registration', () => {
    /** A registration from an earlier setup. */
    const old = (secret: string) => ({ type: 'stdio', command: 'node', args: ['old.js'], env: { LINKEDIN_CLIENT_ID: 'old-id', LINKEDIN_CLIENT_SECRET: secret } });

    /** Replaces the servers registered in `scopes`, with a `claude` that refuses the first `refusals` additions. */
    function replace(scopes: Array<'user' | 'local'>, refusals: number, { readable = true } = {}) {
      writeFileSync(
        join(dir, 'claude'),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "mcp remove") case " ${scopes.join(' ')} " in *" $5 "*) exit 0;; esac; exit 1;;
  "mcp add-json") if [ "$(grep -c '^mcp add-json' "$FAKE_LOG")" -le ${refusals} ]; then echo 'Refused by policy' >&2; exit 1; fi;;
esac
`,
      );
      const config = {
        ...(scopes.includes('user') ? { mcpServers: { linkedin: old('user-secret') } } : {}),
        ...(scopes.includes('local') ? { projects: { [ROOT]: { mcpServers: { linkedin: old('local-secret') } } } } : {}),
      };
      writeFileSync(join(dir, '.claude.json'), readable ? JSON.stringify(config) : '{ not JSON');
      return setup(['--yes']);
    }

    it('puts the old one back, and says so', () => {
      const { status, stderr, adds } = replace(['user'], 1);
      expect(status).toBe(1);
      expect(adds).toHaveLength(2);
      expect(adds[1]).toBe(`mcp add-json linkedin ${JSON.stringify(old('user-secret'))} --scope user`);
      expect(stderr).toBe('\nSetup failed: `claude mcp` failed (exit code 1).\nRefused by policy\n"linkedin" is still registered as it was before.\n');
    });

    it('puts both back when it was registered in both scopes', () => {
      const { adds, stderr } = replace(['user', 'local'], 1);
      expect(adds.slice(1)).toEqual([
        `mcp add-json linkedin ${JSON.stringify(old('user-secret'))} --scope user`,
        `mcp add-json linkedin ${JSON.stringify(old('local-secret'))} --scope local`,
      ]);
      expect(stderr).toContain('"linkedin" is still registered as it was before.');
    });

    it('says what is gone, without its secret, when the old one cannot be put back', () => {
      const lost = (scope: string) =>
        '\nSetup failed: `claude mcp` failed (exit code 1).\nRefused by policy\n' +
        `"linkedin" had to be removed first (${scope} scope) and could not be put back, so its settings are gone, the Client Secret included. ` +
        'Once the problem is fixed, run "node scripts/setup-claude-code.mjs" again with the options you want and the Client ID and Client Secret from the ' +
        'Auth tab of https://www.linkedin.com/developers/apps.\n';
      expect(replace(['user'], 9).stderr).toBe(lost('user'));
      expect(replace(['user', 'local'], 2).stderr).toBe(lost('user'));
      expect(replace(['user', 'local'], 9).stderr).toBe(lost('user and local'));
      // Without Claude Code's file, there is nothing to put back.
      const { stderr, adds } = replace(['user'], 1, { readable: false });
      expect(stderr).toBe(lost('user'));
      expect(adds).toHaveLength(1);
    });

    it('says nothing about the old one when none was removed', () => {
      expect(replace([], 1).stderr).toBe('\nSetup failed: `claude mcp` failed (exit code 1).\nRefused by policy\n');
    });
  });

  it('fails without credentials when it cannot ask for them', () => {
    const { status, stderr, adds } = setup([], { LINKEDIN_CLIENT_ID: '' });
    expect(status).toBe(1);
    expect(stderr).toContain('Pass --client-id or set LINKEDIN_CLIENT_ID');
    expect(adds).toEqual([]);
  });

  it('rejects project scope, which would put the secret in the shared .mcp.json', () => {
    const { status, stderr } = setup(['--scope', 'project']);
    expect(status).toBe(1);
    expect(stderr).toContain('--scope must be "user" or "local"');
  });

  it('explains bad options instead of printing a stack trace', () => {
    const typo = setup(['--client_id', 'id-123']);
    expect(typo.status).toBe(1);
    expect(typo.stderr).toContain(`Unknown option '--client_id'. Run "node scripts/setup-claude-code.mjs --help" to see the options.`);
    expect(typo.stderr).not.toContain('    at ');
    expect(setup(['--scope', 'openid profile w_member_social_feed']).stderr).toContain('LinkedIn permissions go in --scopes.');
  });

  it('notices options npm kept for itself because -- was left out', () => {
    // What `npm run setup --scope local --no-login` runs the script with: no arguments, the options as npm config.
    const kept = setup([], { npm_lifecycle_event: 'setup', npm_config_scope: 'local', npm_config_login: '' });
    expect(kept.status).toBe(1);
    expect(kept.stderr).toContain('npm kept --scope, --no-login for itself');
    expect(kept.stderr).toContain('npm run setup -- <options>');
    expect(kept.adds).toEqual([]);
    // npm keeps --no-ask-approval under this name.
    expect(setup([], { npm_lifecycle_event: 'setup', npm_config_ask_approval: '' }).stderr).toContain('npm kept --ask-approval for itself');
    // An npm scope, e.g. from .npmrc, is npm's own.
    expect(setup([], { npm_lifecycle_event: 'setup', npm_config_scope: '@acme' }).status).toBe(0);
  });

  describe('from the npm package', () => {
    /** Installs what setup needs of the package at `path`, and runs it there from a project folder. */
    function installed(path: string, args: string[] = [], env: Record<string, string> = {}) {
      const root = join(realpathSync(dir), path, 'node_modules', 'claude-linkedin-connector');
      const project = join(realpathSync(dir), 'project');
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(project, { recursive: true });
      cpSync(SCRIPT, join(root, 'scripts', 'setup-claude-code.mjs'));
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'claude-linkedin-connector', version: '9.8.7' }));
      const result = spawnSync(process.execPath, [join(root, 'scripts', 'setup-claude-code.mjs'), '--no-login', ...args], {
        encoding: 'utf8',
        cwd: project,
        // As npx runs it: npm's variables are set, but its options are not for npm.
        env: environment({ LINKEDIN_CLIENT_ID: 'id-123', npm_lifecycle_event: 'npx', npm_config_scope: 'local', ...env }),
      });
      return { ...result, ...logged(), root };
    }
    const secret = ['--client-secret', 'secret-456'];

    it('registers this version through npx when run by npx, whose cache may be emptied', () => {
      const { status, server, stdout } = installed('_npx/1a2b', secret);
      expect(status).toBe(0);
      expect(server).toMatchObject({ command: 'npx', args: ['-y', 'claude-linkedin-connector@9.8.7'] });
      expect(stdout).not.toContain('Building');
    });

    it('has npx fetch what Claude Code will start before registering it, so that its first start is quick', () => {
      const commands = (calls: string[]) => calls.map((call) => call.split(' {')[0]);
      const expected = ['--version', 'mcp get linkedin', 'npx -y claude-linkedin-connector@9.8.7 --version', 'mcp add-json linkedin'];
      expect(commands(installed('_npx/1a2b', secret).calls)).toEqual(expected);
      // As `npx -p claude-linkedin-connector@latest claude-linkedin-connector setup` runs it.
      expect(commands(installed('_npx/1a2b', secret, { npm_config_package: 'claude-linkedin-connector@latest' }).calls)).toEqual(expected);
    });

    it('registers nothing when npx cannot start the connector, and says why', () => {
      const { status, stderr, server } = installed('_npx/1a2b', secret, { FAKE_NPX_ERROR: 'npm error code E404' });
      expect(status).toBe(1);
      expect(stderr).toBe(
        "\nSetup failed: Claude Code couldn't start the connector: `npx -y claude-linkedin-connector@9.8.7` failed (exit code 7).\n" +
          'npm error code E404\nNothing was changed. Once the problem is fixed, run this again.\n',
      );
      expect(server).toBeUndefined();
    });

    it('registers the installed script when installed globally, so updating the package is enough', () => {
      const { status, server, root, calls } = installed('lib', secret);
      expect(status).toBe(0);
      expect(calls.some((call) => call.startsWith('npx'))).toBe(false);
      expect(server).toMatchObject({ command: process.execPath, args: [join(root, 'dist', 'index.js')] });
    });

    it("keeps the settings of the server in the project's local scope", () => {
      const project = join(realpathSync(dir), 'project');
      const env = { LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'kept' };
      writeFileSync(join(dir, '.claude.json'), JSON.stringify({ projects: { [project]: { mcpServers: { linkedin: { env } } } } }));
      expect(installed('_npx/1a2b', ['--yes'])).toMatchObject({ status: 0, scope: 'local', server: { env: { LINKEDIN_CLIENT_SECRET: 'kept' } } });
    });

    it('names the command that runs it in its messages', () => {
      expect(installed('_npx/1a2b', secret.concat('--nope')).stderr).toContain('Run "npx claude-linkedin-connector setup --help" to see the options.');
      expect(installed('lib', secret.concat('--nope')).stderr).toContain('Run "claude-linkedin-connector setup --help" to see the options.');
      const { stdout } = installed('lib', ['--help']);
      expect(stdout).toContain('Usage: claude-linkedin-connector setup [options]\n\nSteps: registers the MCP server');
      expect(stdout).toContain('"" restores the\n                           defaults\n  --scope <user|local>');
      expect(stdout).toContain('without asking\n  --no-login');
      expect(stdout).toContain('with an app that has no other products: use\nthe Client ID and Client Secret of that app then. Before you apply, see https://github.com/adamw7/claude-linkedin-connector#tools\n');
    });
  });

  it('says where to get Claude Code when it is not installed', () => {
    const { status, stderr } = setup([], { PATH: join(dir, 'empty') });
    expect(status).toBe(1);
    expect(stderr).toContain('`claude` was not found on your PATH. This sets up Claude Code: install it from https://code.claude.com/docs/en/setup');
    expect(stderr).toContain(
      'If you use Claude Desktop, install the extension instead: download ' +
        'https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb and double-click it.',
    );
  });

  it('refuses swapped credentials without repeating them', () => {
    const swapped = setup([], { LINKEDIN_CLIENT_ID: 'WPL_AP1.hidden' });
    expect(swapped.status).toBe(1);
    expect(swapped.stderr).toContain('LINKEDIN_CLIENT_ID: That is the Client Secret.');
    expect(swapped.stderr).not.toContain('hidden');
    expect(setup(['--client-id', 'me@example.com']).stderr).toContain('--client-id: That is not a Client ID');
    const twice = setup(['--client-secret', 'id-123']);
    expect(twice.stderr).toContain('--client-secret: That is the Client ID again.');
    expect(twice.adds).toEqual([]);
  });

  describe('in a terminal', () => {
    const ID = 'LinkedIn Client ID: ';
    const SECRET = 'LinkedIn Client Secret (stays hidden as you paste it): ';

    /** What is typed: undefined ends the input (Ctrl+D). A function does something else, given the output and the process. */
    type Answer = string | undefined | ((stdout: string, pid: number) => void);

    /** Runs setup without credentials, giving each answer once its question appears. */
    async function talk(answers: [question: string, answer: Answer][], args: string[] = [], env: Record<string, string> = {}, { login = false, skill = false } = {}) {
      const child = spawn(process.execPath, ['--import', FAKE_TERMINAL, SCRIPT, '--skip-build', ...(login ? [] : ['--no-login']), ...(skill ? [] : ['--no-skill']), ...args], {
        env: environment(env),
        // A process group of its own, which a terminal sends Ctrl+C to.
        detached: true,
      });
      let stdout = '';
      let stderr = '';
      let answered = 0;
      const left = [...answers];
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        const next = left[0];
        if (!next || !stdout.slice(answered).endsWith(next[0])) return;
        left.shift();
        answered = stdout.length;
        if (typeof next[1] === 'function') next[1](stdout, child.pid!);
        else if (next[1] !== undefined) child.stdin.write(next[1]);
        // An open pipe, unlike a terminal, would keep the script running after the last answer.
        if (left.length === 0) child.stdin.end();
      });
      const status = await new Promise((resolve) => child.once('close', resolve));
      expect(left).toEqual([]);
      return { status, stdout, stderr, ...logged() };
    }

    it('shows how to create the LinkedIn app, and asks again after an answer that cannot be right', async () => {
      const { status, stdout, env, calls } = await talk([
        [ID, '\n'],
        [ID, '\n'],
        [ID, 'WPL_AP1.secret\n'],
        [ID, 'id-123\n'],
        [SECRET, 'id-123\r'],
        [SECRET, 'WPL_AP1.secret\r'],
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('1. Press Enter below. It opens https://www.linkedin.com/developers/apps\n     and copies the redirect URL for step 3.');
      expect(stdout).toContain('exactly as written:\n     http://localhost:8723/callback\n');
      expect(stdout).not.toContain('Community Management API');
      expect(stdout).toContain(
        'Opening https://www.linkedin.com/developers/apps in your browser. If nothing opens, open it yourself. ' +
          "The redirect URL for step 3 is on your clipboard. Then paste the LinkedIn Client ID from your app's Auth tab.\n",
      );
      // By the second time, the clipboard may hold the Client ID.
      expect(stdout).toContain(
        "Opening https://www.linkedin.com/developers/apps in your browser. If nothing opens, open it yourself. Then paste the LinkedIn Client ID from your app's Auth tab.\n",
      );
      expect(calls.filter((call) => call.startsWith('browser'))).toEqual(Array(2).fill('browser https://www.linkedin.com/developers/apps'));
      expect(calls.filter((call) => call.startsWith('clipboard'))).toEqual(['clipboard http://localhost:8723/callback']);
      expect(stdout).toContain('That is the Client Secret.');
      expect(stdout).toContain('That is the Client ID again.');
      expect(env).toMatchObject({ LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'WPL_AP1.secret' });
    });

    it('names the redirect URL and the product the options need', async () => {
      const { stdout } = await talk([[ID, undefined]], ['--redirect-uri', 'http://localhost:9000/cb', '--comments']);
      expect(stdout).toContain('exactly as written:\n     http://localhost:9000/cb\n');
      expect(stdout).toContain(
        [
          '  2. On the app\'s Products tab, request "Community Management API", and add nothing else: LinkedIn gives',
          '     it only to an app without other products. It is enough to sign in and post, too. LinkedIn reviews the',
          '     request first, and takes only registered organizations: see https://github.com/adamw7/claude-linkedin-connector#tools',
          '     Until you have it, use an app with "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn", and',
          '     run setup without --comments, --pages, --list-pages, --statistics, --profile-statistics and --read-pages.',
          '  3. On its Auth tab, add this redirect URL, exactly as written:',
          '',
        ].join('\n'),
      );
    });

    it('copies the redirect URL given, and says so only when it is on the clipboard of this computer', async () => {
      const redirect = ['--redirect-uri', 'http://localhost:9000/cb'];
      const start: [string, Answer][] = [
        [ID, '\n'],
        [ID, undefined],
      ];
      const copied = 'The redirect URL for step 3 is on your clipboard.';
      const local = await talk(start, redirect);
      expect(local.calls).toContain('clipboard http://localhost:9000/cb');
      expect(local.stdout).toContain(copied);
      const overSsh = await talk(start, redirect, { SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' });
      expect(overSsh.calls.filter((call) => call.startsWith('clipboard'))).toEqual([]);
      expect(overSsh.stdout).not.toContain(copied);
      for (const tool of ['xclip', 'pbcopy', 'xsel', 'clip.exe']) writeFileSync(join(dir, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const failed = await talk(start, redirect);
      expect(failed.stdout).toContain('Opening https://www.linkedin.com/developers/apps in your browser.');
      expect(failed.stdout).not.toContain(copied);
    });

    it('copies nothing for a missing Client Secret', async () => {
      const { stdout, calls } = await talk([[SECRET, '\r'], [SECRET, '\u0003']], ['--client-id', 'id-123']);
      expect(stdout).toContain("If nothing opens, open it yourself. Then paste the LinkedIn Client Secret from your app's Auth tab.");
      // The browser is a process of its own, which setup doesn't wait for.
      await expect.poll(() => readFileSync(log, 'utf8').split('\n')).toContain('browser https://www.linkedin.com/developers/apps');
      expect(calls.filter((call) => call.startsWith('clipboard'))).toEqual([]);
    });

    it('leaves out how to create an app for someone who has one', async () => {
      const { status, stdout } = await talk([[SECRET, 'secret-456\r']], ['--client-id', 'id-123']);
      expect(status).toBe(0);
      expect(stdout).toContain('LinkedIn app credentials are on the Auth tab of https://www.linkedin.com/developers/apps\n');
      expect(stdout).not.toContain('Create app');
    });

    it('asks whether to add the skill, once', async () => {
      const file = join(dir, '.claude', 'skills', 'use-linkedin', 'SKILL.md');
      const question = `Add a skill that teaches Claude to use LinkedIn with fewer steps, to ${file}? [Y/n] `;
      const start: [string, Answer][] = [[ID, 'id-123\n'], [SECRET, 'secret-456\r']];
      for (const answer of ['n\n', 'No\n']) {
        expect((await talk([...start, [question, answer]], [], {}, { skill: true })).status).toBe(0);
        expect(existsSync(file)).toBe(false);
      }
      const stopped = await talk([...start, [question, undefined]], [], {}, { skill: true });
      expect(stopped).toMatchObject({ status: 1, stderr: '\nCancelled: nothing was changed.\n', env: undefined });
      expect((await talk([...start, [question, '\n']], [], {}, { skill: true })).status).toBe(0);
      expect(existsSync(file)).toBe(true);
      // It is there now, and kept up to date without asking.
      const again = await talk(start, [], {}, { skill: true });
      expect(again.stdout).not.toContain(question);
      expect(again.stdout).toContain(`Saved the use-linkedin skill to ${file}.`);
    });

    it('says that nothing was changed when stopped', async () => {
      const stopped = { status: 1, stderr: '\nCancelled: nothing was changed.\n', env: undefined };
      expect(await talk([[ID, undefined]])).toMatchObject(stopped);
      expect(await talk([[SECRET, '\u0003']], ['--client-id', 'id-123'])).toMatchObject(stopped);
    });

    it('asks whether to replace a server before asking for anything else', async () => {
      const question = 'A server named "linkedin" already exists. Replace it? [y/N] ';
      const declined = await talk([[question, '\n']], [], { FAKE_EXISTS: '1' });
      expect(declined).toMatchObject({ status: 1, env: undefined });
      expect(declined.stdout).toBe(question);
      expect(declined.stderr).toContain('Cancelled: nothing was changed. To set up a second server next to "linkedin", pick another name with --name.');
      const accepted = await talk([[question, 'y\n'], [ID, 'id-123\n'], [SECRET, 'secret-456\r']], [], { FAKE_EXISTS: '1' });
      expect(accepted).toMatchObject({ status: 0, env: { LINKEDIN_CLIENT_ID: 'id-123' } });
    });

    describe('when signing in fails', () => {
      const CHOICE = 'Enter, c or s: ';
      let linkedin: TestServer;
      let env: Record<string, string>;
      let waiting: string;
      /** Whether LinkedIn finds fault with the credentials before the user has approved access. */
      let checks: boolean;

      /** A LinkedIn that knows the app id-123 with the secret WPL_AP1.right. */
      beforeEach(async () => {
        checks = true;
        const fake = new FakeLinkedIn();
        fake.app = { id: 'id-123', secret: 'WPL_AP1.right' };
        fake.on('/oauth/v2/introspectToken', () => (checks ? undefined : new Response('{}', { status: 503 })));
        linkedin = await startServer(overHttp(fake));
        const redirectUri = `http://127.0.0.1:${await freePort()}/callback`;
        env = { LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_OAUTH_BASE_URL: linkedin.url, LINKEDIN_REDIRECT_URI: redirectUri, LINKEDIN_TOKEN_FILE: join(dir, 'token.json') };
        waiting = `Waiting for LinkedIn to redirect to ${redirectUri} ...\n`;
      });
      afterEach(() => linkedin.close());

      /** Approves access on the sign-in page last linked to, which sends the browser back to the connector. */
      const approve = (stdout: string) => void fetch(callbackUrl(stdout.match(/http\S+\/oauth\/v2\/authorization\S+/g)!.at(-1)!, { code: 'li-code' }));
      const ctrlC = (_: string, pid: number) => void process.kill(-pid, 'SIGINT');
      const signIn = (answers: [string, Answer][]) => talk(answers, [], env, { login: true });

      it.each([
        ['before the user signs in', true],
        ['once the user has approved access', false],
      ])('asks for a Client Secret LinkedIn refuses %s again, registers it and signs in', async (_label, early) => {
        checks = early;
        const { status, stdout, stderr, envs, calls } = await signIn([
          [ID, 'id-123\n'],
          [SECRET, 'WPL_AP1.wrong\r'],
          ...(early ? [] : [[waiting, approve] satisfies [string, Answer]]),
          ['LinkedIn Client ID [Enter keeps id-123]: ', '\n'],
          ['LinkedIn Client Secret (stays hidden as you paste it) [Enter keeps the current one]: ', 'WPL_AP1.right\r'],
          [waiting, approve],
        ]);
        expect(stderr).toContain('Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.');
        expect(stdout).toContain('\nEnter them again, or press Ctrl+C to sign in later.\n');
        expect(stdout.split(waiting)).toHaveLength(early ? 2 : 3);
        expect(stdout).toContain('Signed in to LinkedIn as Ada Lovelace.');
        expect(stdout).toContain('\nDone. Start `claude`');
        expect(stdout).toContain('"Draft a LinkedIn post about ..." works too');
        expect(status).toBe(0);
        expect(envs).toHaveLength(2);
        expect(envs[1]).toEqual({ ...envs[0], LINKEDIN_CLIENT_SECRET: 'WPL_AP1.right' });
        // Claude Code refuses a name that is taken, so the first registration has to go.
        expect(calls.filter((call) => call.startsWith('mcp')).map((call) => call.split(' {')[0])).toEqual([
          'mcp get linkedin',
          'mcp add-json linkedin',
          'mcp remove linkedin --scope user',
          'mcp remove linkedin --scope local',
          'mcp add-json linkedin',
        ]);
      });

      it("asks for the other app's Client Secret after a corrected Client ID", async () => {
        const { status, envs } = await signIn([
          [ID, 'id-typo\n'],
          [SECRET, 'WPL_AP1.right\r'],
          ['LinkedIn Client ID [Enter keeps id-typo]: ', 'id-123\n'],
          [SECRET, 'WPL_AP1.right\r'],
          [waiting, approve],
        ]);
        expect(status).toBe(0);
        expect(envs[1]).toEqual({ ...envs[0], LINKEDIN_CLIENT_ID: 'id-123' });
      });

      it('leaves the server registered when stopped instead of correcting the credentials', async () => {
        const stopped = await signIn([[ID, 'id-typo\n'], [SECRET, 'WPL_AP1.right\r'], ['LinkedIn Client ID [Enter keeps id-typo]: ', undefined]]);
        expect(stopped.status).toBe(1);
        expect(stopped.stderr).toContain('"linkedin" is registered with Claude Code: once the problem is fixed');
        expect(stopped.envs).toHaveLength(1);
      });

      it('lets the user correct the credentials after Ctrl+C, for when LinkedIn shows an error on its own page', async () => {
        checks = false;
        const { status, envs } = await signIn([
          [ID, 'id-typo\n'],
          [SECRET, 'WPL_AP1.right\r'],
          [waiting, ctrlC],
          [CHOICE, 'what?\n'],
          [CHOICE, 'C\n'],
          ['LinkedIn Client ID [Enter keeps id-typo]: ', 'id-123\n'],
          [SECRET, 'WPL_AP1.right\r'],
          [waiting, approve],
        ]);
        expect(status).toBe(0);
        expect(envs[1]).toEqual({ ...envs[0], LINKEDIN_CLIENT_ID: 'id-123' });
      });

      it('goes on after Ctrl+C, which ends only the sign-in, and leaves the server registered when stopped', async () => {
        const start: [string, Answer][] = [
          [ID, 'id-123\n'],
          [SECRET, 'WPL_AP1.right\r'],
          [waiting, ctrlC],
        ];
        for (const stop of ['s\n', undefined]) {
          const stopped = await signIn([...start, [CHOICE, stop]]);
          expect(stopped.status).toBe(1);
          expect(stopped.stderr).toContain('"linkedin" is registered with Claude Code: once the problem is fixed, ask Claude to "connect my LinkedIn account"');
          expect(stopped.stderr).not.toContain('nothing was changed');
          expect(stopped.envs).toHaveLength(1);
        }
        const retried = await signIn([...start, [CHOICE, '\n'], [waiting, approve]]);
        expect(retried).toMatchObject({ status: 0, stderr: '' });
        expect(retried.stdout).toContain('To correct the Client ID or Client Secret, or to start over, press Ctrl+C here.');
        expect(retried.envs).toHaveLength(1);
      });
    });
  });

  describe('the skill', () => {
    const saved = () => join(dir, '.claude', 'skills', 'use-linkedin', 'SKILL.md');
    const read = () => (existsSync(saved()) ? readFileSync(saved(), 'utf8') : undefined);
    const SOURCE = readFileSync(new URL('../.claude/skills/use-linkedin/SKILL.md', import.meta.url), 'utf8');

    it('is saved where Claude Code finds it in every project, for --skill', () => {
      const { status, stdout } = setup(['--skill']);
      expect(status).toBe(0);
      expect(stdout).toContain(`\nSaved the use-linkedin skill to ${saved()}.\n`);
      expect(stdout).not.toContain("add the connector's skill");
      const [content, mark] = read()!.split(/(?=<!-- Saved by )/);
      expect(content).toBe(`${SOURCE.trimEnd()}\n\n`);
      expect(mark).toMatch(/^<!-- Saved by claude-linkedin-connector setup, which updates it with the connector, unless you change it: [0-9a-f]{64} -->\n$/);
    });

    it("goes to Claude Code's own folder when that is elsewhere", () => {
      setup(['--skill'], { CLAUDE_CONFIG_DIR: join(dir, 'config') });
      expect(read()).toBeUndefined();
      expect(existsSync(join(dir, 'config', 'skills', 'use-linkedin', 'SKILL.md'))).toBe(true);
    });

    it('is left out without a word from the user, also in an update', () => {
      expect(setup([]).status).toBe(0);
      expect(setup(['--yes'], { FAKE_EXISTS: '1' }).status).toBe(0);
      expect(read()).toBeUndefined();
    });

    it('is updated along with the connector, unless the user changed it', () => {
      setup(['--skill']);
      const current = read()!;
      // As an earlier version saved it: with other text, and the hash of that.
      const text = 'An earlier version\n\n';
      const earlier = text + current.slice(current.indexOf('<!-- Saved by ')).replace(/[0-9a-f]{64}/, createHash('sha256').update(text).digest('hex'));
      writeFileSync(saved(), earlier);
      setup(['--yes'], { FAKE_EXISTS: '1' });
      expect(read()).toBe(current);

      for (const changed of [`Mine. ${current}`, `${current}Mine.`, 'Mine.']) {
        writeFileSync(saved(), changed);
        expect(setup(['--yes'], { FAKE_EXISTS: '1' }).stdout).not.toContain('skill');
        expect(setup(['--yes', '--skill'], { FAKE_EXISTS: '1' }).stdout).toContain(
          `\nLeft the skill in ${saved()} as it is, as it isn't the one setup saved. To get this version, delete it and run "node scripts/setup-claude-code.mjs --yes --skill".\n`,
        );
        expect(setup(['--yes', '--no-skill'], { FAKE_EXISTS: '1' }).stdout).toContain(`\nLeft the skill in ${saved()}, as it isn't the one setup saved. Delete it yourself if you don't want it.\n`);
        expect(read()).toBe(changed);
      }
    });

    it('is removed again with --no-skill, but nothing else in its folder', () => {
      setup(['--skill']);
      expect(setup(['--yes', '--no-skill']).stdout).toContain(`\nRemoved the use-linkedin skill from ${saved()}.\n`);
      expect(existsSync(join(dir, '.claude', 'skills', 'use-linkedin'))).toBe(false);
      expect(existsSync(join(dir, '.claude', 'skills'))).toBe(true);
      setup(['--skill']);
      const notes = join(dir, '.claude', 'skills', 'use-linkedin', 'notes.md');
      writeFileSync(notes, 'Mine.');
      setup(['--yes', '--no-skill']);
      expect([read(), readFileSync(notes, 'utf8')]).toEqual([undefined, 'Mine.']);
      const both = setup(['--skill', '--no-skill']);
      expect(both.stderr).toContain('Pass either --skill or --no-skill, not both.');
    });

    it('does not keep the connector from being set up when it cannot be saved', () => {
      writeFileSync(join(dir, '.claude'), 'in the way');
      const { status, stdout, adds } = setup(['--skill']);
      expect([status, adds.length]).toEqual([0, 1]);
      expect(stdout).toContain("\nCouldn't save the use-linkedin skill, which the connector works without: ");
    });
  });

  describe('what to do next', () => {
    const DRAFT = '"Draft a LinkedIn post about ..." works too: nothing is published before you approve it.';
    const EXPORT = 'https://www.linkedin.com/mypreferences/d/download-my-data\nSave the zip archive LinkedIn emails you in ';

    /** Signed in already, as after an update; expires far enough ahead not to matter. */
    const signedIn = () => {
      const token = { version: 1, accessToken: 'token', scopes: ['openid', 'profile', 'email', 'w_member_social'], obtainedAt: 0, expiresAt: Date.UTC(2100, 0, 1), member: { id: 'ada', name: 'Ada Lovelace' } };
      writeFileSync(join(dir, 'token.json'), JSON.stringify(token));
      return { LINKEDIN_TOKEN_FILE: join(dir, 'token.json') };
    };

    it('says what to ask Claude, and to request the connections now, once the connector is registered', () => {
      const { stdout } = setup([]);
      expect(stdout).toContain(
        `\nDone. In Claude Code, ask Claude to "connect my LinkedIn account" to sign in.\n${DRAFT}\n` +
          'To ask who you know at a company, or for a post you wrote before, request your data from LinkedIn first, which takes a while.\n' +
          'Choose the larger archive: the quick one with only the connections has no posts.\n' +
          `  ${EXPORT}your Downloads folder, where Claude finds it.\n` +
          "To have Claude do all this in fewer steps, add the connector's skill: node scripts/setup-claude-code.mjs --yes --skill\n",
      );
      // Claude doesn't look in Downloads when it was given other folders.
      expect(setup(['--file-dirs', dir]).stdout).toContain(`${EXPORT}a folder you allowed with --file-dirs, where Claude finds it.\n`);
      expect(setup(['--yes'], { FAKE_EXISTS: '1' }).stdout).not.toContain(DRAFT);
    });

    it('says who is signed in already, and nothing about first steps after an update', () => {
      const env = signedIn();
      const first = setup([], env, { login: true });
      expect(first).toMatchObject({ status: 0, stderr: '' });
      expect(first.stdout).toContain(`==> Signing in to LinkedIn\nAlready done: Signed in as Ada Lovelace until 2100-01-01 (token stored in ${env.LINKEDIN_TOKEN_FILE}).\n\nDone. Start`);
      expect(first.stdout).toContain(DRAFT);
      const update = setup(['--yes'], { ...env, FAKE_EXISTS: '1' }, { login: true });
      expect(update.status).toBe(0);
      expect(update.stdout).toMatch(/ask it to, for example, "show my LinkedIn profile"\.\n$/);
    });
  });

  it('says what to do when signing in fails after registering', () => {
    const { status, stderr, adds } = setup([], { LINKEDIN_API_VERSION: 'soon' }, { login: true });
    expect(status).toBe(1);
    expect(adds).toHaveLength(1);
    expect(stderr).toContain('LINKEDIN_API_VERSION must look like YYYYMM (e.g. 202609), got "soon".');
    expect(stderr).toContain('Signing in to LinkedIn failed (see above). "linkedin" is registered with Claude Code');
  });
});
