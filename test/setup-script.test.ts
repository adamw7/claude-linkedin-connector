import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

/** Makes the script take its piped stdin for a terminal, so that it asks. */
const FAKE_TERMINAL = `data:text/javascript,${encodeURIComponent('process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;')}`;

describe.skipIf(process.platform === 'win32' || nodeMajor < 24)('setup-claude-code script', () => {
  let dir: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'setup-test-'));
    log = join(dir, 'claude.log');
    writeFileSync(join(dir, 'claude'), FAKE_CLAUDE);
    chmodSync(join(dir, 'claude'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function setup(args: string[], env: Record<string, string> = {}, { login = false } = {}) {
    const result = spawnSync(process.execPath, [SCRIPT, '--skip-build', ...(login ? [] : ['--no-login']), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        HOME: dir,
        FAKE_LOG: log,
        LINKEDIN_CLIENT_ID: 'id-123',
        LINKEDIN_CLIENT_SECRET: 'secret-456',
        ...env,
      },
    });
    const calls = (() => {
      try {
        return readFileSync(log, 'utf8').trim().split('\n');
      } catch {
        return [];
      }
    })();
    return { ...result, calls };
  }

  it('registers the built server with the LinkedIn credentials in user scope', () => {
    const { status, calls } = setup([]);
    expect(status).toBe(0);
    const add = calls.find((call) => call.startsWith('mcp add-json'));
    expect(add).toBeDefined();
    expect(add!.startsWith('mcp add-json linkedin {')).toBe(true);
    expect(add!.endsWith('} --scope user')).toBe(true);
    const server = JSON.parse(add!.slice(add!.indexOf('{'), add!.lastIndexOf('}') + 1));
    expect(server).toEqual({
      type: 'stdio',
      command: process.execPath,
      args: [ENTRY],
      env: { LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'secret-456', LINKEDIN_SCOPES: 'openid profile email w_member_social' },
    });
  });

  it('takes credentials, scopes, name and config scope from flags', () => {
    const { status, calls } = setup(
      ['--client-id', 'flag-id', '--client-secret', 'flag-secret', '--scopes', 'openid', '--name', 'li', '--scope', 'local'],
      { LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '' },
    );
    expect(status).toBe(0);
    const add = calls.find((call) => call.startsWith('mcp add-json li '))!;
    expect(add.endsWith('--scope local')).toBe(true);
    expect(JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)).env).toEqual({
      LINKEDIN_CLIENT_ID: 'flag-id',
      LINKEDIN_CLIENT_SECRET: 'flag-secret',
      LINKEDIN_SCOPES: 'openid',
    });
  });

  it('registers the redirect URL and folders the sign-in uses, so the server uses them too', () => {
    const registered = (args: string[], env: Record<string, string> = {}) => {
      rmSync(log, { force: true });
      const add = setup(args, env).calls.find((call) => call.startsWith('mcp add-json'))!;
      return JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)).env;
    };
    for (const folder of ['Documents', 'Downloads']) mkdirSync(join(dir, folder));
    expect(registered(['--redirect-uri', 'http://localhost:9000/cb', '--file-dirs', '~/Documents,~/Downloads'])).toEqual({
      LINKEDIN_CLIENT_ID: 'id-123',
      LINKEDIN_CLIENT_SECRET: 'secret-456',
      LINKEDIN_SCOPES: 'openid profile email w_member_social',
      LINKEDIN_REDIRECT_URI: 'http://localhost:9000/cb',
      LINKEDIN_FILE_DIRS: '~/Documents,~/Downloads',
    });
    expect(registered([], { LINKEDIN_REDIRECT_URI: ' http://127.0.0.1:9001/callback ', LINKEDIN_FILE_DIRS: '/srv/media' })).toMatchObject({
      LINKEDIN_REDIRECT_URI: 'http://127.0.0.1:9001/callback',
      LINKEDIN_FILE_DIRS: '/srv/media',
    });
    expect(registered(['--redirect-uri', 'http://[::1]:9002/cb'], { LINKEDIN_REDIRECT_URI: 'http://localhost:9001/callback' })).toMatchObject({
      LINKEDIN_REDIRECT_URI: 'http://[::1]:9002/cb',
    });
  });

  it('refuses a redirect URL the connector cannot listen on before registering anything', () => {
    for (const uri of ['not a url', 'https://localhost:9000/cb', 'http://example.com:9000/cb', 'http://localhost/cb', 'http://localhost:0/cb']) {
      rmSync(log, { force: true });
      const { status, stderr, calls } = setup(['--redirect-uri', uri]);
      expect(status).toBe(1);
      expect(stderr).toContain(`--redirect-uri must look like http://localhost:<port>/<path> (got "${uri}").`);
      expect(calls.some((call) => call.startsWith('mcp add-json'))).toBe(false);
    }
    expect(setup([], { LINKEDIN_REDIRECT_URI: 'localhost:8723/callback' }).stderr).toContain(
      'LINKEDIN_REDIRECT_URI must look like http://localhost:<port>/<path> (got "localhost:8723/callback").',
    );
  });

  it('refuses folders that are not there before registering anything', () => {
    mkdirSync(join(dir, 'Documents'));
    const refusal = (dirs: string) => {
      rmSync(log, { force: true });
      const { status, stderr, calls } = setup(['--file-dirs', dirs]);
      expect(calls.some((call) => call.startsWith('mcp add-json'))).toBe(status === 0);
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

  it('adds the scopes for --comments and --pages', () => {
    const scopes = (args: string[]) => {
      rmSync(log, { force: true });
      const add = setup(args).calls.find((call) => call.startsWith('mcp add-json'))!;
      return JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)).env.LINKEDIN_SCOPES;
    };
    expect(scopes(['--comments', '--pages'])).toBe('openid profile email w_member_social w_member_social_feed w_organization_social');
    expect(scopes(['--scopes', 'openid,w_member_social_feed', '--comments'])).toBe('openid,w_member_social_feed');
    // Blank ones mean the defaults, as for the connector.
    expect(scopes(['--scopes', '', '--comments'])).toBe('openid profile email w_member_social w_member_social_feed');
    expect(scopes(['--scopes', ' '])).toBe('openid profile email w_member_social');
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
      rmSync(log, { force: true });
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, '.claude.json'), typeof config === 'string' ? config : JSON.stringify(config));
      const result = setup(args, { ...NO_CREDENTIALS, ...env });
      const add = result.calls.find((call) => call.startsWith('mcp add-json'));
      return {
        ...result,
        env: add && (JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)).env as Record<string, string>),
        scope: add?.split(' ').at(-1),
      };
    }

    it('keeps the settings that are not given', () => {
      expect(change(inUserScope(CURRENT), ['--yes'])).toMatchObject({ status: 0, env: CURRENT, scope: 'user' });
      expect(change(inUserScope(CURRENT), ['--yes', '--file-dirs', dir]).env).toEqual({ ...CURRENT, LINKEDIN_FILE_DIRS: dir });
      expect(change(inUserScope(CURRENT), ['--yes', '--pages']).env).toEqual({
        ...CURRENT,
        LINKEDIN_SCOPES: `${CURRENT.LINKEDIN_SCOPES} w_organization_social`,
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
      const both = change(inUserScope(CURRENT), ['--yes', '--pages', '--no-pages']);
      expect(both.stderr).toContain('Pass either --pages or --no-pages, not both.');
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
    expect(refused.calls.some((call) => call.startsWith('mcp add-json'))).toBe(false);

    rmSync(log);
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
    const adds = (calls: string[]) => calls.filter((call) => call.startsWith('mcp add-json'));

    /** Replaces the servers registered in `scopes`, with a `claude` that refuses the first `refusals` additions. */
    function replace(scopes: Array<'user' | 'local'>, refusals: number, { readable = true } = {}) {
      rmSync(log, { force: true });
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
      const { status, stderr, calls } = replace(['user'], 1);
      expect(status).toBe(1);
      expect(adds(calls)).toHaveLength(2);
      expect(adds(calls)[1]).toBe(`mcp add-json linkedin ${JSON.stringify(old('user-secret'))} --scope user`);
      expect(stderr).toBe('\nSetup failed: `claude mcp` failed (exit code 1).\nRefused by policy\n"linkedin" is still registered as it was before.\n');
    });

    it('puts both back when it was registered in both scopes', () => {
      const { calls, stderr } = replace(['user', 'local'], 1);
      expect(adds(calls).slice(1)).toEqual([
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
      const { stderr, calls } = replace(['user'], 1, { readable: false });
      expect(stderr).toBe(lost('user'));
      expect(adds(calls)).toHaveLength(1);
    });

    it('says nothing about the old one when none was removed', () => {
      expect(replace([], 1).stderr).toBe('\nSetup failed: `claude mcp` failed (exit code 1).\nRefused by policy\n');
    });
  });

  it('fails without credentials when it cannot ask for them', () => {
    const { status, stderr, calls } = setup([], { LINKEDIN_CLIENT_ID: '' });
    expect(status).toBe(1);
    expect(stderr).toContain('Pass --client-id or set LINKEDIN_CLIENT_ID');
    expect(calls.some((call) => call.startsWith('mcp add-json'))).toBe(false);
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
    expect(kept.calls.some((call) => call.startsWith('mcp add-json'))).toBe(false);
    // An npm scope, e.g. from .npmrc, is npm's own.
    expect(setup([], { npm_lifecycle_event: 'setup', npm_config_scope: '@acme' }).status).toBe(0);
  });

  describe('from the npm package', () => {
    /** Installs what setup needs of the package at `path`, and runs it there from a project folder. */
    function installed(path: string, args: string[] = []) {
      const root = join(realpathSync(dir), path, 'node_modules', 'claude-linkedin-connector');
      const project = join(realpathSync(dir), 'project');
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(project, { recursive: true });
      cpSync(SCRIPT, join(root, 'scripts', 'setup-claude-code.mjs'));
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'claude-linkedin-connector', version: '9.8.7' }));
      rmSync(log, { force: true });
      const result = spawnSync(process.execPath, [join(root, 'scripts', 'setup-claude-code.mjs'), '--no-login', ...args], {
        encoding: 'utf8',
        cwd: project,
        // As npx runs it: npm's variables are set, but its options are not for npm.
        env: { PATH: `${dir}${delimiter}${process.env.PATH}`, HOME: dir, FAKE_LOG: log, LINKEDIN_CLIENT_ID: 'id-123', npm_lifecycle_event: 'npx', npm_config_scope: 'local' },
      });
      const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n') : [];
      const add = calls.find((call) => call.startsWith('mcp add-json'));
      const server = add && JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1));
      return { ...result, root, project, server, scope: add?.split(' ').at(-1) };
    }
    const secret = ['--client-secret', 'secret-456'];

    it('registers this version through npx when run by npx, whose cache may be emptied', () => {
      const { status, server, stdout } = installed('_npx/1a2b', secret);
      expect(status).toBe(0);
      expect(server).toMatchObject({ command: 'npx', args: ['-y', 'claude-linkedin-connector@9.8.7'] });
      expect(stdout).not.toContain('Building');
    });

    it('registers the installed script when installed globally, so updating the package is enough', () => {
      const { status, server, root } = installed('lib', secret);
      expect(status).toBe(0);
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
    });
  });

  it('says where to get Claude Code when it is not installed', () => {
    const { status, stderr } = setup([], { PATH: join(dir, 'empty') });
    expect(status).toBe(1);
    expect(stderr).toContain('`claude` was not found on your PATH. This sets up Claude Code: install it from https://code.claude.com/docs/en/setup');
    expect(stderr).toContain('If you use Claude Desktop, install the extension (.mcpb) from');
  });

  it('refuses swapped credentials without repeating them', () => {
    const swapped = setup([], { LINKEDIN_CLIENT_ID: 'WPL_AP1.hidden' });
    expect(swapped.status).toBe(1);
    expect(swapped.stderr).toContain('LINKEDIN_CLIENT_ID: That is the Client Secret.');
    expect(swapped.stderr).not.toContain('hidden');
    expect(setup(['--client-id', 'me@example.com']).stderr).toContain('--client-id: That is not a Client ID');
    const twice = setup(['--client-secret', 'id-123']);
    expect(twice.stderr).toContain('--client-secret: That is the Client ID again.');
    expect(twice.calls.some((call) => call.startsWith('mcp add-json'))).toBe(false);
  });

  describe('in a terminal', () => {
    const ID = 'LinkedIn Client ID: ';
    const SECRET = 'LinkedIn Client Secret (stays hidden as you paste it): ';

    /** Runs setup without credentials, typing each answer once its question appears; undefined ends the input (Ctrl+D). */
    async function talk(answers: [question: string, answer: string | undefined][], args: string[] = [], env: Record<string, string> = {}) {
      const child = spawn(process.execPath, ['--import', FAKE_TERMINAL, SCRIPT, '--skip-build', '--no-login', ...args], {
        env: { PATH: `${dir}${delimiter}${process.env.PATH}`, HOME: dir, FAKE_LOG: log, ...env },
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
        if (next[1] !== undefined) child.stdin.write(next[1]);
        // An open pipe, unlike a terminal, would keep the script running after the last answer.
        if (left.length === 0) child.stdin.end();
      });
      const status = await new Promise((resolve) => child.once('close', resolve));
      expect(left).toEqual([]);
      const add = existsSync(log) ? readFileSync(log, 'utf8').split('\n').find((call) => call.startsWith('mcp add-json')) : undefined;
      return { status, stdout, stderr, env: add && JSON.parse(add.slice(add.indexOf('{'), add.lastIndexOf('}') + 1)).env };
    }

    it('shows how to create the LinkedIn app, and asks again after an answer that cannot be right', async () => {
      const { status, stdout, env } = await talk([
        [ID, '\n'],
        [ID, 'WPL_AP1.secret\n'],
        [ID, 'id-123\n'],
        [SECRET, 'id-123\r'],
        [SECRET, 'WPL_AP1.secret\r'],
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('1. Open https://www.linkedin.com/developers/apps and choose "Create app".');
      expect(stdout).toContain('exactly as written:\n     http://localhost:8723/callback\n');
      expect(stdout).not.toContain('Community Management API');
      expect(stdout).toContain('The LinkedIn Client ID is needed to go on');
      expect(stdout).toContain('That is the Client Secret.');
      expect(stdout).toContain('That is the Client ID again.');
      expect(env).toMatchObject({ LINKEDIN_CLIENT_ID: 'id-123', LINKEDIN_CLIENT_SECRET: 'WPL_AP1.secret' });
    });

    it('names the redirect URL and the product the options need', async () => {
      const { stdout } = await talk([[ID, undefined]], ['--redirect-uri', 'http://localhost:9000/cb', '--comments']);
      expect(stdout).toContain('exactly as written:\n     http://localhost:9000/cb\n');
      expect(stdout).toContain('--comments and --pages also need "Community Management API"');
    });

    it('leaves out how to create an app for someone who has one', async () => {
      const { status, stdout } = await talk([[SECRET, 'secret-456\r']], ['--client-id', 'id-123']);
      expect(status).toBe(0);
      expect(stdout).toContain('LinkedIn app credentials are on the Auth tab of https://www.linkedin.com/developers/apps\n');
      expect(stdout).not.toContain('Create app');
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
  });

  it('says what to do when signing in fails after registering', () => {
    const { status, stderr, calls } = setup([], { LINKEDIN_API_VERSION: 'soon' }, { login: true });
    expect(status).toBe(1);
    expect(calls.some((call) => call.startsWith('mcp add-json'))).toBe(true);
    expect(stderr).toContain('LINKEDIN_API_VERSION must look like YYYYMM (e.g. 202609), got "soon".');
    expect(stderr).toContain('Signing in to LinkedIn failed (see above). "linkedin" is registered with Claude Code');
  });
});
