import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { CREDENTIALS_HINT, STILL_CONNECTED_HINT } from '../src/auth/hints.js';
import { VERSION } from '../src/version.js';
import { FakeLinkedIn, overHttp } from './helpers/fake-linkedin.js';
import { runCli } from './helpers/cli.js';
import { callbackUrl, freePort, serve, startServer, type TestServer } from './helpers/http.js';

// The CLI is bundled from src/ for the test, so it never runs a stale dist/.
let bundleDir: string;
let ENTRY: string;
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), 'cli-bundle-'));
  ENTRY = join(bundleDir, 'cli.cjs');
  await build({ entryPoints: ['src/index.ts'], outfile: ENTRY, bundle: true, platform: 'node', format: 'cjs', target: 'node24', define: { 'import.meta.dirname': '__dirname' }, logLevel: 'silent' });
}, 30_000);
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));

let home: string;
let tokenFile: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cli-home-'));
  tokenFile = join(home, 'token.json');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Nothing answers there: a test that needs LinkedIn brings a stand-in, and none may reach the real one. */
const NO_LINKEDIN = { LINKEDIN_OAUTH_BASE_URL: 'http://127.0.0.1:1', LINKEDIN_API_BASE_URL: 'http://127.0.0.1:1' };

const APP = { LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret' };

/** A clean environment: nothing from the developer's own LinkedIn setup leaks in, nor anything into their keychain. */
function environment(env: Record<string, string> = {}): Record<string, string> {
  // On Windows, the home folder is USERPROFILE.
  return { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, APPDATA: home, LINKEDIN_TOKEN_FILE: tokenFile, LINKEDIN_KEYCHAIN: 'false', LINKEDIN_CHECK_UPDATES: 'false', ...NO_LINKEDIN, ...env };
}

const run = (command: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(command, args, { encoding: 'utf8', env: environment(env), timeout: 10_000 });

/** Runs a command to its end in this process, where the coverage and the mutation tests see what it does. */
const cli = (args: string[], env?: Record<string, string>) => runCli([ENTRY, ...args], environment(env));

/** Starts a command, which is ended with the test if it hasn't by then. */
function start(command: string, args: string[], env: Record<string, string> = {}, options: { detached?: boolean } = {}) {
  const child = spawn(command, args, { env: environment(env), ...options });
  onTestFinished(() => void child.kill('SIGKILL'));
  return child;
}

/** A copy of the CLI as installed, with `script` as its setup script, in the folder next to the one the CLI is in. */
function install(script: string): string {
  for (const folder of ['dist', 'scripts']) mkdirSync(join(home, folder));
  copyFileSync(ENTRY, join(home, 'dist', 'cli.cjs'));
  writeFileSync(join(home, 'scripts', 'setup-claude-code.mjs'), script);
  return join(home, 'dist', 'cli.cjs');
}

const storedPosts = () => JSON.parse(readFileSync(join(home, 'posts.json'), 'utf8'));

function storeToken(): void {
  const token = {
    version: 1,
    accessToken: 'li-token',
    scopes: ['openid', 'profile', 'email', 'w_member_social'],
    obtainedAt: Date.now(),
    expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    member: { id: 'abc123', name: 'Ada Lovelace' },
  };
  writeFileSync(tokenFile, JSON.stringify(token));
}

describe('command line', () => {
  it.each(['version', '--version', '-v'])('prints the version for %s', async (flag) => {
    expect(await cli([flag])).toMatchObject({ status: 0, stdout: `${VERSION}\n` });
  });

  it.each(['help', '--help', '-h'])('prints help for %s', async (flag) => {
    const { status, stdout } = await cli([flag]);
    expect(status).toBe(0);
    for (const command of ['stdio', 'http', 'login', 'setup', 'logout', 'status', 'doctor']) expect(stdout).toContain(`  ${command} `);
    // How to start comes before the list, for someone who has only just installed it.
    expect(stdout.split('\nUsage: ')[0]).toContain('run "npx claude-linkedin-connector@latest setup"');
    expect(stdout.split('\nUsage: ')[0]).toContain('\n  https://github.com/adamw7/claude-linkedin-connector#quick-start\n');
    expect(stdout).toMatch(/\n  https:\/\/github\.com\/adamw7\/claude-linkedin-connector#configuration\n$/);
    expect(stdout).toContain('To switch\n            accounts, sign out of linkedin.com in the browser first.');
  });

  it('names the Node.js version it needs when an older one cannot load it, instead of a stack trace', async () => {
    // As dist/ has it: a file of its own, which here imports what no version of Node.js has.
    const entry = join(home, 'index.mjs');
    await build({ entryPoints: ['src/index.ts'], outfile: entry, bundle: true, platform: 'node', format: 'esm', external: ['./cli.js'], logLevel: 'silent' });
    writeFileSync(join(home, 'package.json'), '{"type":"module"}');
    writeFileSync(join(home, 'cli.js'), "import { fromTheFuture } from 'node:zlib';\nfromTheFuture();\n");
    const startWith = (version: string) => {
      const posing = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '${version}' } });`)}`;
      return run(process.execPath, ['--import', posing, entry, 'setup']);
    };
    expect(startWith('20.19.5')).toMatchObject({
      status: 1,
      stdout: '',
      stderr:
        '[claude-linkedin-connector] Node.js 24 or later is required; you have 20.19.5. Install the LTS release from https://nodejs.org ' +
        '(or run `nvm install 24` if you use nvm), then run this again, or restart Claude if it started this.\n',
    });
    // A version that should be able to load it has another problem, which must show.
    const current = startWith('24.0.0');
    expect(current.status).toBe(1);
    expect(current.stderr).toContain('fromTheFuture');
    expect(current.stderr).not.toContain('is required');
  });

  it('rejects unknown commands with exit code 2, in one line naming what was meant', async () => {
    const more = ' Add --help to see the commands and their options.\n';
    expect(await cli(['nope'])).toMatchObject({ status: 2, stderr: `[claude-linkedin-connector] Unknown command "nope".${more}` });
    // The nearest command within two edits; the help is pointed to, not printed, so the error stays on screen.
    expect(await cli(['lgoin'])).toMatchObject({ status: 2, stderr: `[claude-linkedin-connector] Unknown command "lgoin". Did you mean "login"?${more}` });
    expect((await cli(['stauts'])).stderr).toContain('Did you mean "status"?');
    expect((await cli(['hepl'])).stderr).toContain('Did you mean "help"?');
    expect((await cli(['verison'])).stderr).toContain('Did you mean "version"?');
    expect((await cli(['logot'])).stderr).toContain('Did you mean "logout"?');
    expect((await cli(['stup'])).stderr).toContain('Did you mean "setup"?');
    // Three edits from every command is not a typo of one.
    expect((await cli(['lxyzn'])).stderr).not.toContain('Did you mean');
  });

  it('says where setup is when it has none, as in the Claude Desktop extension and the Docker image', () => {
    expect(run(process.execPath, [ENTRY, 'setup', '--no-login'])).toMatchObject({
      status: 1,
      stderr: '[claude-linkedin-connector] This copy of the connector can\'t set up Claude Code. Run "npx claude-linkedin-connector setup" instead.\n',
    });
  });

  it('hands setup and its options to the setup script, and exits as it does', () => {
    const installed = install('console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exitCode = 3;\n');
    // Its own --help too, which the CLI's must not replace.
    const args = ['--no-login', '--client-id', 'my app', '--help'];
    const { status, stdout } = run(process.execPath, [installed, 'setup', ...args]);
    expect({ status, args: JSON.parse(stdout) }).toEqual({ status: 3, args });
  });

  // Windows has no process groups to send Ctrl+C to.
  it.skipIf(process.platform === 'win32')('stays until setup is done after Ctrl+C, which setup may go on after', async () => {
    const script = "process.on('SIGINT', () => { console.log('goes on'); process.exit(4); }); setTimeout(() => {}, 10_000); console.log('ready');";
    const child = start(process.execPath, [install(script), 'setup'], {}, { detached: true });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout === '') process.kill(-child.pid!, 'SIGINT');
      stdout += chunk;
    });
    expect(await once(child, 'close')).toEqual([4, null]);
    expect(stdout).toBe('ready\ngoes on\n');
  });

  it('shows help for --help after a command instead of running it', async () => {
    storeToken();
    for (const args of [['logout', '--help'], ['login', '-h']]) {
      const { status, stdout } = await cli(args, APP);
      expect(status, args.join(' ')).toBe(0);
      expect(stdout).toContain('Usage:');
    }
    expect(existsSync(tokenFile)).toBe(true);
  });

  it('rejects options and arguments a command does not take, without running it', async () => {
    storeToken();
    const typo = await cli(['logout', '--all']);
    expect(typo.status).toBe(2);
    expect(typo.stderr).toBe("[claude-linkedin-connector] logout: Unknown option '--all'. Add --help to see the commands and their options.\n");
    expect(existsSync(tokenFile)).toBe(true);
    expect((await cli(['login', '--nobrowser'])).stderr).toBe(
      "[claude-linkedin-connector] login: Unknown option '--nobrowser'. Did you mean \"--no-browser\"? Add --help to see the commands and their options.\n",
    );
    expect((await cli(['status', '--hlep'])).stderr).toContain('Did you mean "--help"?');
    expect(await cli(['status', 'now'])).toMatchObject({ status: 2, stderr: expect.stringContaining("status: Unexpected argument 'now'.") });
  });

  it('reports the sign-in status', async () => {
    const terminalSignIn = 'To sign in from this terminal, run the same command with "login" in place of "status".\n';
    const signedOut = await cli(['status'], APP);
    expect(signedOut.status).toBe(1);
    expect(signedOut.stdout).toBe(
      "You are not signed in to LinkedIn. Ask Claude to run the linkedin_login tool, which opens LinkedIn's sign-in page in your browser.\n" +
        terminalSignIn,
    );

    // Signing in can't start without the app's credentials, so they are what status says to set, and nothing more.
    const unconfigured = await cli(['status']);
    expect(unconfigured.status).toBe(1);
    expect(unconfigured.stdout).toBe(`You are not signed in to LinkedIn. ${CREDENTIALS_HINT}\n`);

    storeToken();
    const signedIn = await cli(['status']);
    expect(signedIn.status).toBe(0);
    expect(signedIn.stdout).toContain('Signed in as Ada Lovelace');
    expect(signedIn.stdout).toContain('Scopes: openid profile email w_member_social');
    expect(signedIn.stdout).not.toContain(terminalSignIn);

    // Scopes added after signing in (e.g. for comments) need a new sign-in, which `npm run setup` keys off the exit code.
    const predates = await cli(['status'], { ...APP, LINKEDIN_SCOPES: 'openid profile email w_member_social w_member_social_feed' });
    expect(predates.status).toBe(1);
    expect(predates.stdout).toContain('That sign-in predates the w_member_social_feed permission now configured: sign in again to grant it.');
    expect(predates.stdout.endsWith(terminalSignIn)).toBe(true);

    expect(await cli(['status'], { LINKEDIN_ACCESS_TOKEN: 'env-token' })).toMatchObject({ status: 0, stdout: expect.stringContaining('LINKEDIN_ACCESS_TOKEN') });
  });

  it('says that LinkedIn could not be reached to renew the sign-in, rather than just "fetch failed"', async () => {
    writeFileSync(tokenFile, JSON.stringify({ version: 1, accessToken: 'li-token', scopes: ['openid'], expiresAt: 1, refreshToken: 'li-refresh' }));
    expect(await cli(['status'], { ...APP, LINKEDIN_OAUTH_BASE_URL: `http://127.0.0.1:${await freePort()}` })).toMatchObject({
      status: 1,
      stderr: '[claude-linkedin-connector] Error: Could not reach LinkedIn (ECONNREFUSED). Check the internet connection and try again.\n',
    });
  });

  it('logs out by deleting the stored token', async () => {
    storeToken();
    expect(await cli(['logout'])).toMatchObject({ status: 0, stdout: `Deleted ${tokenFile}.\n` });
    expect(existsSync(tokenFile)).toBe(false);
    expect((await cli(['logout'])).stdout).toBe('No stored LinkedIn token found.\n');
    expect((await cli(['logout'], { LINKEDIN_ACCESS_TOKEN: 'env-token' })).stdout).toBe(`No stored LinkedIn token found.\n${STILL_CONNECTED_HINT}\n`);
  });

  it('explains missing configuration instead of crashing', async () => {
    const login = await cli(['login', '--no-browser']);
    expect(login.status).toBe(1);
    expect(login.stderr).toBe(`[claude-linkedin-connector] ${CREDENTIALS_HINT}\n`);

    // As JSON, like all the server logs, and without a stack trace.
    const http = await cli(['http']);
    expect(http.status).toBe(1);
    expect(JSON.parse(http.stderr)).toEqual({
      time: expect.any(String),
      level: 'error',
      event: 'start_failed',
      message: expect.stringMatching(/^Missing required environment variables: LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, PUBLIC_URL\.\n/),
    });
  });
});

describe('a newer version', () => {
  const remember = (latest: string) => writeFileSync(join(home, 'update.json'), JSON.stringify({ checkedAt: Date.now(), latest }));

  it('is told of by status, unless that is turned off', async () => {
    storeToken();
    remember('999.0.0');
    const { status, stdout } = await cli(['status'], { ...APP, LINKEDIN_CHECK_UPDATES: 'true' });
    expect(status).toBe(0);
    // The bundle is in neither an npm folder nor a plugin's, and a .cjs file, like the Claude Desktop extension's.
    expect(stdout.split('\n')[2]).toMatch(new RegExp(`^Version 999\\.0\\.0 of the LinkedIn connector is out; this is ${VERSION.replaceAll('.', '\\.')}\\. To update, download https://\\S+\\.mcpb and double-click it, then restart Claude\\.`));
    expect((await cli(['status'], APP)).stdout).not.toContain('999.0.0');
    remember(VERSION);
    expect((await cli(['status'], { ...APP, LINKEDIN_CHECK_UPDATES: 'true' })).stdout).not.toContain('is out');
  });
});

describe('doctor command', () => {
  it('uses the settings of Claude Code, and says what is wrong', async () => {
    const fake = new FakeLinkedIn();
    fake.refuse('/v2/userinfo', 401, 'Revoked');
    const linkedin = await serve(overHttp(fake));
    const doctor = async (env: Record<string, string> = {}) => {
      // Not spawnSync, which would keep the stand-in for LinkedIn from answering.
      const child = start(process.execPath, [ENTRY, 'doctor'], { LINKEDIN_FILE_DIRS: home, ...env });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      const [status] = await once(child, 'close');
      return { status, stdout, lines: stdout.split('\n') };
    };
    const without = await doctor();
    expect(without.status).toBe(1);
    expect(without.lines[0]).toBe(`claude-linkedin-connector ${VERSION}, Node.js ${process.versions.node}`);
    expect(without.lines[2]).toMatch(/^✗ Settings: no Client ID and Client Secret/);
    expect(without.stdout).toMatch(/\n\n1 problem to fix \(✗\)\. If that doesn't help, see \S+#troubleshooting\n$/);

    // The plugin may work all the same.
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'linkedin@claude-linkedin-connector': true } }));
    const plugin = await doctor();
    expect(plugin.lines[2]).toMatch(/^! Settings: not checked, as only the Claude Code plugin can read those entered there\./);
    expect(plugin.stdout).toMatch(/\n\nNo problem was found, but the settings couldn't be checked\.\n$/);
    expect(plugin.status).toBe(0);
    // With some of its own, the terminal is what is meant.
    expect((await doctor({ LINKEDIN_CLIENT_ID: 'test-client' })).lines[2]).toMatch(/^✗ Settings: no Client ID and Client Secret/);

    const env = { ...APP, LINKEDIN_OAUTH_BASE_URL: linkedin.url, LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${await freePort()}/callback` };
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { linkedin: { env } } }));
    const signedOut = await doctor();
    expect(signedOut.lines[2]).toBe('✓ Settings: from "linkedin" in Claude Code, with a Client ID and a Client Secret.');
    expect(signedOut.stdout).toContain('✓ LinkedIn app: LinkedIn accepts');
    expect(signedOut.stdout).toMatch(/\n! Sign-in: You are not signed in/);
    expect(signedOut.stdout).toMatch(/\n\nThe connector works\. What is marked ! is optional\.\n$/);
    expect(signedOut.status).toBe(0);
    storeToken();
    const revoked = await doctor();
    expect(revoked).toMatchObject({ status: 1, stdout: expect.stringContaining('✗ Sign-in: LinkedIn no longer accepts it') });
    // Its own come first.
    expect((await doctor({ ...env, LINKEDIN_CLIENT_ID: 'other' })).stdout).toContain('✓ Settings: from this terminal');
    for (const { stdout } of [signedOut, revoked]) expect(stdout).not.toContain('test-secret');
  });
});

describe('login command', () => {
  let linkedin: TestServer;
  beforeAll(async () => {
    linkedin = await startServer(overHttp(new FakeLinkedIn()));
  });
  afterAll(() => linkedin.close());

  let browserLog: string;
  beforeEach(() => {
    // Stand-ins for the commands the CLI opens links with, logging what they were asked to open.
    browserLog = join(home, 'browser.log');
    for (const opener of ['xdg-open', 'open']) {
      writeFileSync(join(home, opener), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${browserLog}"\n`);
      chmodSync(join(home, opener), 0o755);
    }
  });

  /** Starts `login` and waits until it is listening for the callback. */
  async function startLogin(args: string[], env: Record<string, string> = {}) {
    const port = await freePort();
    const child = start(process.execPath, [ENTRY, 'login', ...args], {
      ...APP,
      PATH: `${home}${delimiter}${process.env.PATH ?? ''}`,
      LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${port}/callback`,
      LINKEDIN_OAUTH_BASE_URL: linkedin.url,
      LINKEDIN_API_BASE_URL: linkedin.url,
      ...env,
    });
    /** Opens the page LinkedIn sends the browser back to, with what came of asking the user. */
    const redirect = (params: Record<string, string>) => fetch(callbackUrl(login.authorization.href, params));
    // 'close' rather than 'exit', after which there may be output still to come.
    const paste = (address: string) => child.stdin.write(`${address}\n`);
    const login = { redirect, paste, port, output: '', errors: '', exited: once(child, 'close'), authorization: undefined as unknown as URL };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (login.output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (login.errors += chunk));
    // The link and what to check are printed first; the CLI is listening by the time it says it is waiting.
    while (!login.output.includes('Waiting for LinkedIn')) await once(child.stdout, 'data');
    login.authorization = new URL(/https?:\/\/\S+authorization\S*/.exec(login.output)![0]);
    return login;
  }

  it('signs in, says so and signs out with the settings setup gave Claude Code, where the terminal has none', async () => {
    const [port, elsewhere] = [await freePort(), join(home, 'elsewhere.json')];
    const env = { ...APP, LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${port}/callback`, LINKEDIN_OAUTH_BASE_URL: linkedin.url, LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_TOKEN_FILE: elsewhere };
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { linkedin: { env } } }));
    const none = { LINKEDIN_CLIENT_ID: '', LINKEDIN_CLIENT_SECRET: '' };
    const signedOut = run(process.execPath, [ENTRY, 'status'], none);
    expect(signedOut).toMatchObject({ status: 1, stdout: expect.stringMatching(/^You are not signed in to LinkedIn\. Ask Claude to run [^]*\nTo sign in from this terminal, run the same command with "login" in place of "status"\.\n$/) });
    const login = await startLogin(['--no-browser'], { ...none, LINKEDIN_REDIRECT_URI: '' });
    expect(login.output.startsWith('Using the settings of "linkedin" in Claude Code.\n\nOpen this link to sign in to LinkedIn:\n')).toBe(true);
    await login.redirect({ code: 'li-code' });
    expect(await login.exited).toEqual([0, null]);
    expect(login.output).toContain(`Token saved to ${elsewhere}\n`);
    expect(run(process.execPath, [ENTRY, 'status'], none)).toMatchObject({ status: 0, stdout: expect.stringMatching(/^Signed in as Ada Lovelace until /) });
    expect(run(process.execPath, [ENTRY, 'logout'], none)).toMatchObject({ status: 0, stdout: `Deleted ${elsewhere}.\n` });
  });

  it('signs in through the browser callback and stores the token', async () => {
    const login = await startLogin(['--no-browser']);
    expect(login.authorization.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${login.port}/callback`);
    // LinkedIn shows a redirect URL its app doesn't list on its own page, and the CLI would just wait.
    expect(login.output).toContain(
      `If LinkedIn shows an error instead of asking you to approve access, add http://127.0.0.1:${login.port}/callback to the authorized redirect URLs`,
    );
    const page = await login.redirect({ code: 'li-code' });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Connected to LinkedIn as <strong>Ada Lovelace</strong>');

    const [code] = await login.exited;
    expect(code).toBe(0);
    expect(login.output).toContain(`Signed in to LinkedIn as Ada Lovelace. Token saved to ${tokenFile}`);
    expect(JSON.parse(readFileSync(tokenFile, 'utf8'))).toMatchObject({ accessToken: 'li-token', member: { id: 'abc123', name: 'Ada Lovelace' } });
    expect(existsSync(browserLog)).toBe(false);
    // The browser may be on another computer, where LinkedIn's redirect to this one would lead nowhere.
    expect(login.output).toContain(
      `If your browser is on another computer than the connector, for example because you use Claude over SSH, approving access ends on a page at 127.0.0.1:${login.port} that can't be reached. ` +
        'That is fine: copy the whole address of that page from the address bar, and paste it here, then press Enter.\n',
    );
    expect(login.output).not.toContain('already signed in with');
    expect(login.errors).toBe('');
  });

  // The program for the keyring is looked up on the PATH on Linux only.
  it.runIf(process.platform === 'linux')('encrypts the token with a key in the keyring, which signing out deletes', async () => {
    const keyring = join(home, 'keyring');
    mkdirSync(keyring);
    // The account is the last argument.
    writeFileSync(
      join(home, 'secret-tool'),
      `#!/bin/sh\nfor account; do :; done\ncase "$1" in store) cat > "${keyring}/$account";; lookup) cat "${keyring}/$account" 2>/dev/null;; clear) rm "${keyring}/$account";; esac\n`,
    );
    chmodSync(join(home, 'secret-tool'), 0o755);
    const env = { LINKEDIN_KEYCHAIN: 'true', PATH: `${home}${delimiter}${process.env.PATH ?? ''}` };
    const login = await startLogin(['--no-browser'], env);
    await login.redirect({ code: 'li-code' });
    expect(await login.exited).toEqual([0, null]);
    const place = `${tokenFile}, encrypted with a key only the system's keyring has`;
    expect(login.output).toContain(`Signed in to LinkedIn as Ada Lovelace. Token saved to ${place}\n`);
    expect(readFileSync(tokenFile, 'utf8')).not.toMatch(/li-token|Ada/);
    expect(readdirSync(keyring)).toEqual([JSON.parse(readFileSync(tokenFile, 'utf8')).key]);
    expect((await cli(['status'], { ...APP, ...env })).stdout).toMatch(new RegExp(`^Signed in as Ada Lovelace until \\d{4}-\\d\\d-\\d\\d \\(token stored in ${place}\\)\\.`));
    // Without it, the token is as good as none, and signing in stores one that can be read.
    expect((await cli(['status'], { ...APP, ...env, LINKEDIN_KEYCHAIN: 'false' })).stdout).toMatch(/^Your LinkedIn sign-in can't be read: it is encrypted, and LINKEDIN_KEYCHAIN is false\. /);
    expect(await cli(['logout'], env)).toMatchObject({ status: 0, stdout: `Deleted ${tokenFile}.\n` });
    expect(readdirSync(keyring)).toEqual([]);
  });

  it('signs in with the address the browser ended on, pasted by a user whose browser cannot reach this computer', async () => {
    const login = await startLogin(['--no-browser']);
    login.paste('');
    login.paste('https://www.linkedin.com/feed/');
    await expect.poll(() => login.errors).toBe(
      `[claude-linkedin-connector] That is not the address this sign-in ends on, which starts with http://127.0.0.1:${login.port}/callback?. ` +
        "After approving access on LinkedIn's page, copy the whole address of the page that can't be reached from the browser's address bar.\n",
    );
    login.paste(callbackUrl(login.authorization.href, { code: 'li-code' }));
    expect(await login.exited).toEqual([0, null]);
    expect(login.output).toContain(`Signed in to LinkedIn as Ada Lovelace. Token saved to ${tokenFile}`);
    expect(JSON.parse(readFileSync(tokenFile, 'utf8'))).toMatchObject({ accessToken: 'li-token' });
  });

  it('says once why a pasted address did not sign in', async () => {
    const login = await startLogin(['--no-browser']);
    login.paste(callbackUrl(login.authorization.href, { error: 'user_cancelled_authorize', error_description: 'The user cancelled the authorization' }));
    expect(await login.exited).toEqual([1, null]);
    expect(login.errors).toBe('[claude-linkedin-connector] Error: LinkedIn sign-in was not completed: The user cancelled the authorization\n');
  });

  it('exits with the reason, storing nothing, when the user declines', async () => {
    const login = await startLogin(['--no-browser']);
    const declined = { error: 'user_cancelled_authorize', error_description: 'The user cancelled the authorization' };
    expect((await login.redirect(declined)).status).toBe(400);
    expect(await login.exited).toEqual([1, null]);
    expect(login.errors).toBe('[claude-linkedin-connector] Error: LinkedIn sign-in was not completed: The user cancelled the authorization\n');
    expect(existsSync(tokenFile)).toBe(false);
  });

  it('warns that the token it will store is not the one used while LINKEDIN_ACCESS_TOKEN is set', async () => {
    const login = await startLogin(['--no-browser'], { LINKEDIN_ACCESS_TOKEN: 'env-token' });
    // Polled, as stdout and stderr arrive in no set order.
    await expect
      .poll(() => login.errors)
      .toBe('[claude-linkedin-connector] Note: LINKEDIN_ACCESS_TOKEN is set and takes precedence over the token stored by this login.\n');
  });

  it('says how to switch accounts when signing in again kept the same one', async () => {
    storeToken();
    const login = await startLogin(['--no-browser']);
    await login.redirect({ code: 'li-code' });
    expect(await login.exited).toEqual([0, null]);
    expect(login.output).toContain(
      'That is the account you were already signed in with. If you meant to switch to another LinkedIn account, sign out of linkedin.com ' +
        'in your browser first, then sign in again: LinkedIn signs in whoever is signed in there.',
    );
  });

  it.skipIf(process.platform === 'win32')('opens the link in the browser unless --no-browser is given', async () => {
    const login = await startLogin([]);
    await expect.poll(() => existsSync(browserLog) && readFileSync(browserLog, 'utf8'), { timeout: 5_000 }).toBe(`${login.authorization.href}\n`);
    await login.redirect({ code: 'li-code' });
    expect(await login.exited).toEqual([0, null]);
    // It opened here, so it isn't on another computer.
    expect(login.output).not.toContain('another computer');
  });
});

describe('stdio command', () => {
  /** A conversation with a server process of its own, as in Claude. */
  async function conversation(env: Record<string, string> = {}) {
    const client = new Client({ name: 'cli-test', version: '1.0.0' });
    onTestFinished(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY, 'stdio'], env: environment(env), stderr: 'pipe' }));
    return client;
  }

  /** The same without the SDK's client, whose process a test can then watch. */
  async function startStdio(env: Record<string, string>) {
    const child = start(process.execPath, [ENTRY, 'stdio'], env);
    const exited = once(child, 'exit');
    const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1.0.0' } } });
    await messages.next();
    send({ method: 'notifications/initialized' });
    /** Calls a tool and returns the answer, undefined if the process ended instead. */
    const call = async (name: string, args: object) => {
      send({ id: 2, method: 'tools/call', params: { name, arguments: args } });
      const { value } = await messages.next();
      return value === undefined ? undefined : JSON.parse(value);
    };
    return { child, call, exited };
  }

  /** A LinkedIn that answers posts being published with `answer`, and finds nothing else. */
  const servePosts = (answer: (req: IncomingMessage, res: ServerResponse) => void) =>
    serve((req, res) => {
      if (req.method === 'POST' && req.url === '/rest/posts') answer(req, res);
      else res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
    });
  const publish = (res: ServerResponse) => res.writeHead(201, { 'x-restli-id': 'urn:li:share:7001' }).end();

  it('has Claude tell the user of a newer version', async () => {
    writeFileSync(join(home, 'update.json'), JSON.stringify({ checkedAt: Date.now(), latest: '999.0.0' }));
    expect((await conversation({ LINKEDIN_CHECK_UPDATES: 'true' })).getInstructions()).toContain('Version 999.0.0 of the LinkedIn connector is out');
    expect((await conversation()).getInstructions()).not.toContain('999.0.0');
  });

  it('serves the LinkedIn tools over stdio', async () => {
    const client = await conversation();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['linkedin_create_post', 'linkedin_login', 'linkedin_logout']));
    const status = await client.callTool({ name: 'linkedin_auth_status', arguments: {} });
    // No terminal command: this install's command and app credentials are Claude's, not the user's shell's. Without
    // the credentials, linkedin_login would only fail, so they come first.
    expect(status.structuredContent).toMatchObject({ authenticated: false, source: 'none', message: `You are not signed in to LinkedIn. ${CREDENTIALS_HINT}` });
  });

  it('remembers published posts next to the token, for the next conversation', async () => {
    const linkedin = await servePosts((_req, res) => publish(res));
    storeToken();
    const env = { LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false' };
    const first = await conversation(env);
    const created = await first.callTool({ name: 'linkedin_create_post', arguments: { text: 'Hello (from the CLI)' } });
    expect(created.structuredContent).toMatchObject({ postUrn: 'urn:li:share:7001', author: 'urn:li:person:abc123' });
    await first.close();
    expect(storedPosts()).toMatchObject({ version: 1, posts: [{ postUrn: 'urn:li:share:7001', text: 'Hello (from the CLI)' }] });

    const second = await conversation(env);
    const listed = await second.callTool({ name: 'linkedin_list_posts', arguments: {} });
    expect(listed.structuredContent).toEqual({
      matched: 1,
      posts: [
        {
          postUrn: 'urn:li:share:7001',
          url: 'https://www.linkedin.com/feed/update/urn:li:share:7001/',
          author: 'urn:li:person:abc123',
          text: 'Hello (from the CLI)',
          visibility: 'PUBLIC',
          attachment: 'none',
          publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        },
      ],
    });
  });

  // Windows ends a process at once instead of sending it a signal.
  it.each(process.platform === 'win32' ? ['close'] : ['close', 'SIGTERM', 'SIGINT', 'SIGHUP'])('finishes publishing a post before it quits (%s)', async (how) => {
    let answer = () => {};
    const sent = Promise.withResolvers<void>();
    const linkedin = await servePosts((_req, res) => {
      answer = () => publish(res);
      sent.resolve();
    });
    storeToken();
    const { child, call, exited } = await startStdio({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false' });
    void call('linkedin_create_post', { text: 'Last words' });
    await sent.promise;
    expect(storedPosts()).toMatchObject({ posts: [], unconfirmed: [{ text: 'Last words' }] });
    if (how === 'close') child.stdin.end();
    else child.kill(how as NodeJS.Signals);
    // As clients do when the server doesn't quit at once.
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (process.platform !== 'win32') child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    answer();
    expect(await exited).toEqual([0, null]);
    expect(storedPosts()).toEqual({ version: 1, posts: [expect.objectContaining({ postUrn: 'urn:li:share:7001', text: 'Last words' })] });
  });

  it('goes on when nobody reads its diagnostics any more', async () => {
    const linkedin = await servePosts((req, res) => {
      // The connector notes on stderr that it switched to another version, while the post is on its way.
      if (req.headers['linkedin-version'] === '202001') return void res.writeHead(426, { 'Content-Type': 'application/json' }).end('{}');
      publish(res);
    });
    storeToken();
    const { child, call, exited } = await startStdio({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false', LINKEDIN_API_VERSION: '202001' });
    child.stderr.destroy();
    expect(await call('linkedin_create_post', { text: 'Unheard' })).toMatchObject({ id: 2, result: { structuredContent: { postUrn: 'urn:li:share:7001' } } });
    expect(storedPosts()).toMatchObject({ posts: [{ postUrn: 'urn:li:share:7001', text: 'Unheard' }] });
    child.stdin.end();
    expect(await exited).toEqual([0, null]);
  });

  // Without an opener on the PATH, linkedin_login answers with the link at once, and its listener waits for the browser.
  it.skipIf(process.platform === 'win32')('quits with its client, also while a sign-in is waiting for the browser', async () => {
    const port = await freePort();
    const { child, call, exited } = await startStdio({ ...APP, PATH: home, LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${port}/callback` });
    expect((await call('linkedin_login', {})).result.structuredContent).toMatchObject({ signedIn: false, authorizationUrl: expect.stringContaining('/oauth/v2/authorization?') });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404); // listening, though not at that path

    child.stdin.end();
    expect(await exited).toEqual([0, null]);
  });

  // `script` (util-linux) runs the CLI with a terminal as stdin, as when someone starts it by hand.
  const hasScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
  it.runIf(hasScript)('shows how to start when run without a command in a terminal, instead of waiting for Claude', async () => {
    const { status, stdout } = run('script', ['-qec', `"${process.execPath}" "${ENTRY}"`, '/dev/null']);
    expect(status).toBe(0);
    expect(stdout.replaceAll('\r', '')).toBe((await cli(['help'])).stdout);
  });

  it.runIf(hasScript)('says what it is waiting for when started with stdio from a terminal', async () => {
    const child = start('script', ['-qec', `"${process.execPath}" "${ENTRY}" stdio`, '/dev/null']);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    await expect.poll(() => output, { timeout: 5_000 }).toContain('Waiting for MCP messages on stdin');
  });
});

describe('http command', () => {
  const settings = (port: number | string, env: Record<string, string>) =>
    ({ ...APP, PUBLIC_URL: `http://127.0.0.1:${port}`, PORT: String(port), SERVER_SECRET: 'test-secret-that-is-at-least-32-characters-long', ...env });

  /** Starts `http` and waits until it is listening. `events` are the JSON lines it logs. */
  async function startHttp(env: Record<string, string> = {}) {
    const port = await freePort();
    const child = start(process.execPath, [ENTRY, 'http'], settings(port, env));
    const events: Array<Record<string, unknown>> = [];
    const listening = Promise.withResolvers<void>();
    createInterface({ input: child.stderr }).on('line', (line) => {
      const event = JSON.parse(line) as Record<string, unknown>;
      events.push(event);
      if (event.event === 'listening') listening.resolve();
    });
    // 'close' rather than 'exit', after which there may be events still to come.
    const exited = once(child, 'close');
    await Promise.race([listening.promise, exited.then(() => Promise.reject(new Error(`http exited: ${JSON.stringify(events)}`)))]);
    return { child, port, events, exited };
  }

  // Windows has no signals: ending a process there never gives it a chance to shut down.
  describe.skipIf(process.platform === 'win32')('stopping', () => {
    it.each(['SIGTERM', 'SIGINT'] as const)('serves until %s, then shuts down cleanly', async (signal) => {
      const { child, port, events, exited } = await startHttp({ KEEP_ALIVE_TIMEOUT: '61' });
      expect(events).toEqual([
        expect.objectContaining({
          level: 'info',
          event: 'listening',
          version: VERSION,
          address: `127.0.0.1:${port}`,
          mcpUrl: `http://127.0.0.1:${port}/mcp`,
          linkedInRedirectUrl: `http://127.0.0.1:${port}/oauth/callback`,
          allowedMembers: 'anyone',
        }),
      ]);
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await health.json()).toEqual({ status: 'ok' });
      expect(health.headers.get('keep-alive')).toBe('timeout=61');

      child.kill(signal);
      expect(await exited).toEqual([0, null]);
      expect(events.slice(1)).toEqual([expect.objectContaining({ level: 'info', event: 'shutting_down', signal })]);
    });

    it('exits with 1 when it had to cut off a request still running after SHUTDOWN_TIMEOUT', async () => {
      const { child, port, events, exited } = await startHttp({ SHUTDOWN_TIMEOUT: '1' });
      // A request whose body never comes. The server's "100 Continue" shows that it has begun.
      const socket = connect(port, '127.0.0.1');
      onTestFinished(() => void socket.destroy());
      socket.on('error', () => {});
      const ended = once(socket, 'close');
      socket.write(
        `POST /register HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n`,
      );
      expect(String((await once(socket, 'data'))[0])).toContain('100 Continue');
      child.kill('SIGTERM');
      expect(await exited).toEqual([1, null]);
      await ended;
      expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'shutdown_timeout', timeoutMs: 1000 }));
    });
  });

  it('goes on when nobody reads its log any more', async () => {
    const { child, port } = await startHttp();
    child.stderr.destroy();
    // Each is logged once it is answered.
    for (let i = 0; i < 3; i++) {
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(child.exitCode).toBeNull();
  });

  it('logs JSON from the first line on, and exits with 1 when its port is taken', async () => {
    const taken = await serve((_req, res) => res.end());
    const { status, stdout, stderr } = await cli(['http'], settings(new URL(taken.url).port, { SERVER_SECRET: '' }));
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'warning',
        message: 'SERVER_SECRET is not set; using a random one. Connections will stop working when the server restarts.',
      }),
      expect.objectContaining({ level: 'error', event: 'listen_failed', error: expect.objectContaining({ code: 'EADDRINUSE' }) }),
    ]);
  });
});
