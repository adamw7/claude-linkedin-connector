import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CREDENTIALS_HINT, STILL_CONNECTED_HINT } from '../src/auth/local-auth.js';
import { VERSION } from '../src/version.js';
import { freePort, startServer, type TestServer } from './helpers/http.js';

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

/** A clean environment: nothing from the developer's own LinkedIn setup leaks in. */
function environment(env: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: home, APPDATA: home, LINKEDIN_TOKEN_FILE: tokenFile, ...NO_LINKEDIN, ...env };
}

function cli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', env: environment(env), timeout: 10_000 });
}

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
  it.each(['version', '--version', '-v'])('prints the version for %s', (flag) => {
    expect(cli([flag])).toMatchObject({ status: 0, stdout: `${VERSION}\n` });
  });

  it.each(['help', '--help', '-h'])('prints help for %s', (flag) => {
    const { status, stdout } = cli([flag]);
    expect(status).toBe(0);
    for (const command of ['stdio', 'http', 'login', 'setup', 'logout', 'status']) expect(stdout).toContain(`  ${command} `);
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
    const start = (version: string) => {
      const posing = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '${version}' } });`)}`;
      return spawnSync(process.execPath, ['--import', posing, entry, 'setup'], { encoding: 'utf8', env: environment(), timeout: 10_000 });
    };
    expect(start('20.19.5')).toMatchObject({
      status: 1,
      stdout: '',
      stderr:
        '[claude-linkedin-connector] Node.js 24 or later is required; you have 20.19.5. Install the LTS release from https://nodejs.org ' +
        '(or run `nvm install 24` if you use nvm), then run this again, or restart Claude if it started this.\n',
    });
    // A version that should be able to load it has another problem, which must show.
    const current = start('24.0.0');
    expect(current.status).toBe(1);
    expect(current.stderr).toContain('fromTheFuture');
    expect(current.stderr).not.toContain('is required');
  });

  it('rejects unknown commands with exit code 2, in one line naming what was meant', () => {
    const more = ' Add --help to see the commands and their options.\n';
    expect(cli(['nope'])).toMatchObject({ status: 2, stderr: `[claude-linkedin-connector] Unknown command "nope".${more}` });
    // The nearest command within two edits; the help is pointed to, not printed, so the error stays on screen.
    expect(cli(['lgoin'])).toMatchObject({ status: 2, stderr: `[claude-linkedin-connector] Unknown command "lgoin". Did you mean "login"?${more}` });
    expect(cli(['stauts']).stderr).toContain('Did you mean "status"?');
    expect(cli(['hepl']).stderr).toContain('Did you mean "help"?');
    expect(cli(['verison']).stderr).toContain('Did you mean "version"?');
    expect(cli(['logot']).stderr).toContain('Did you mean "logout"?');
    expect(cli(['stup']).stderr).toContain('Did you mean "setup"?');
    // Three edits from every command is not a typo of one.
    expect(cli(['lxyzn']).stderr).not.toContain('Did you mean');
  });

  it('says where setup is when it has none, as in the Claude Desktop extension and the Docker image', () => {
    expect(cli(['setup', '--no-login'])).toMatchObject({
      status: 1,
      stderr: '[claude-linkedin-connector] This copy of the connector can\'t set up Claude Code. Run "npx claude-linkedin-connector setup" instead.\n',
    });
  });

  it('hands setup and its options to the setup script, and exits as it does', () => {
    // As installed: the script is in the folder next to the one the CLI is in.
    const installed = join(home, 'dist', 'cli.cjs');
    mkdirSync(join(home, 'dist'));
    mkdirSync(join(home, 'scripts'));
    copyFileSync(ENTRY, installed);
    writeFileSync(join(home, 'scripts', 'setup-claude-code.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exitCode = 3;\n');
    // Its own --help too, which the CLI's must not replace.
    const args = ['--no-login', '--client-id', 'my app', '--help'];
    const { status, stdout } = spawnSync(process.execPath, [installed, 'setup', ...args], { encoding: 'utf8', env: environment(), timeout: 10_000 });
    expect({ status, args: JSON.parse(stdout) }).toEqual({ status: 3, args });
  });

  // Windows has no process groups to send Ctrl+C to.
  it.skipIf(process.platform === 'win32')('stays until setup is done after Ctrl+C, which setup may go on after', async () => {
    const installed = join(home, 'dist', 'cli.cjs');
    mkdirSync(join(home, 'dist'));
    mkdirSync(join(home, 'scripts'));
    copyFileSync(ENTRY, installed);
    const script = "process.on('SIGINT', () => { console.log('goes on'); process.exit(4); }); setTimeout(() => {}, 10_000); console.log('ready');";
    writeFileSync(join(home, 'scripts', 'setup-claude-code.mjs'), script);
    const child = spawn(process.execPath, [installed, 'setup'], { env: environment(), detached: true });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout === '') process.kill(-child.pid!, 'SIGINT');
      stdout += chunk;
    });
    expect(await once(child, 'close')).toEqual([4, null]);
    expect(stdout).toBe('ready\ngoes on\n');
  });

  it('shows help for --help after a command instead of running it', () => {
    storeToken();
    for (const args of [['logout', '--help'], ['login', '-h']]) {
      const { status, stdout } = cli(args, { LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret' });
      expect(status, args.join(' ')).toBe(0);
      expect(stdout).toContain('Usage:');
    }
    expect(existsSync(tokenFile)).toBe(true);
  });

  it('rejects options and arguments a command does not take, without running it', () => {
    storeToken();
    const typo = cli(['logout', '--all']);
    expect(typo.status).toBe(2);
    expect(typo.stderr).toBe("[claude-linkedin-connector] logout: Unknown option '--all'. Add --help to see the commands and their options.\n");
    expect(existsSync(tokenFile)).toBe(true);
    expect(cli(['login', '--nobrowser']).stderr).toBe(
      "[claude-linkedin-connector] login: Unknown option '--nobrowser'. Did you mean \"--no-browser\"? Add --help to see the commands and their options.\n",
    );
    expect(cli(['status', '--hlep']).stderr).toContain('Did you mean "--help"?');
    expect(cli(['status', 'now'])).toMatchObject({ status: 2, stderr: expect.stringContaining("status: Unexpected argument 'now'.") });
  });

  it('reports the sign-in status', () => {
    const terminalSignIn = 'To sign in from this terminal, run the same command with "login" in place of "status".\n';
    const signedOut = cli(['status'], { LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret' });
    expect(signedOut.status).toBe(1);
    expect(signedOut.stdout).toBe(
      "You are not signed in to LinkedIn. Ask Claude to run the linkedin_login tool, which opens LinkedIn's sign-in page in your browser.\n" +
        terminalSignIn,
    );

    // Signing in can't start without the app's credentials, so they are what status says to set, and nothing more.
    const unconfigured = cli(['status']);
    expect(unconfigured.status).toBe(1);
    expect(unconfigured.stdout).toBe(`You are not signed in to LinkedIn. ${CREDENTIALS_HINT}\n`);

    storeToken();
    const signedIn = cli(['status']);
    expect(signedIn.status).toBe(0);
    expect(signedIn.stdout).toContain('Signed in as Ada Lovelace');
    expect(signedIn.stdout).toContain('Scopes: openid profile email w_member_social');
    expect(signedIn.stdout).not.toContain(terminalSignIn);

    // Scopes added after signing in (e.g. for comments) need a new sign-in, which `npm run setup` keys off the exit code.
    const predates = cli(['status'], {
      LINKEDIN_SCOPES: 'openid profile email w_member_social w_member_social_feed',
      LINKEDIN_CLIENT_ID: 'test-client',
      LINKEDIN_CLIENT_SECRET: 'test-secret',
    });
    expect(predates.status).toBe(1);
    expect(predates.stdout).toContain('That sign-in predates the w_member_social_feed permission now configured: sign in again to grant it.');
    expect(predates.stdout.endsWith(terminalSignIn)).toBe(true);

    expect(cli(['status'], { LINKEDIN_ACCESS_TOKEN: 'env-token' })).toMatchObject({ status: 0, stdout: expect.stringContaining('LINKEDIN_ACCESS_TOKEN') });
  });

  it('says that LinkedIn could not be reached to renew the sign-in, rather than just "fetch failed"', async () => {
    writeFileSync(tokenFile, JSON.stringify({ version: 1, accessToken: 'li-token', scopes: ['openid'], expiresAt: 1, refreshToken: 'li-refresh' }));
    const app = { LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret' };
    expect(cli(['status'], { ...app, LINKEDIN_OAUTH_BASE_URL: `http://127.0.0.1:${await freePort()}` })).toMatchObject({
      status: 1,
      stderr: '[claude-linkedin-connector] Error: Could not reach LinkedIn (ECONNREFUSED). Check the internet connection and try again.\n',
    });
  });

  it('logs out by deleting the stored token', () => {
    storeToken();
    expect(cli(['logout'])).toMatchObject({ status: 0, stdout: `Deleted ${tokenFile}.\n` });
    expect(existsSync(tokenFile)).toBe(false);
    expect(cli(['logout']).stdout).toBe('No stored LinkedIn token found.\n');
    expect(cli(['logout'], { LINKEDIN_ACCESS_TOKEN: 'env-token' }).stdout).toBe(`No stored LinkedIn token found.\n${STILL_CONNECTED_HINT}\n`);
  });

  it('explains missing configuration instead of crashing', () => {
    const login = cli(['login', '--no-browser']);
    expect(login.status).toBe(1);
    expect(login.stderr).toBe(`[claude-linkedin-connector] ${CREDENTIALS_HINT}\n`);

    const http = cli(['http']);
    expect(http.status).toBe(1);
    expect(http.stderr).toContain('Missing required environment variables: LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, PUBLIC_URL.');
    expect(http.stderr).not.toContain('    at '); // no stack trace
  });
});

describe('login command', () => {
  let linkedin: TestServer;
  beforeAll(async () => {
    // Plays LinkedIn's token endpoint and userinfo for the whole sign-in.
    linkedin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/oauth/v2/accessToken') {
        res.end(JSON.stringify({ access_token: 'li-token', expires_in: 5_184_000, scope: 'openid,profile,w_member_social' }));
      } else if (req.url === '/v2/userinfo' && req.headers.authorization === 'Bearer li-token') {
        res.end(JSON.stringify({ sub: 'abc123', name: 'Ada Lovelace' }));
      } else res.writeHead(404).end('{}');
    });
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
    const child = spawn(process.execPath, [ENTRY, 'login', ...args], {
      env: environment({
        PATH: `${home}${delimiter}${process.env.PATH ?? ''}`,
        LINKEDIN_CLIENT_ID: 'test-client',
        LINKEDIN_CLIENT_SECRET: 'test-secret',
        LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${port}/callback`,
        LINKEDIN_OAUTH_BASE_URL: linkedin.url,
        LINKEDIN_API_BASE_URL: linkedin.url,
        ...env,
      }),
    });
    // 'close' rather than 'exit', after which there may be output still to come.
    const login = { child, port, output: '', errors: '', exited: once(child, 'close'), authorization: undefined as unknown as URL };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (login.output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (login.errors += chunk));
    // The link and what to check are printed first; the CLI is listening by the time it says it is waiting.
    while (!login.output.includes('Waiting for LinkedIn')) await once(child.stdout, 'data');
    login.authorization = new URL(/https?:\/\/\S+authorization\S*/.exec(login.output)![0]);
    return login;
  }

  it('signs in through the browser callback and stores the token', async () => {
    const login = await startLogin(['--no-browser']);
    try {
      expect(login.authorization.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${login.port}/callback`);
      // LinkedIn shows a redirect URL its app doesn't list on its own page, and the CLI would just wait.
      expect(login.output).toContain(
        `If LinkedIn shows an error instead of asking you to approve access, add http://127.0.0.1:${login.port}/callback to the authorized redirect URLs`,
      );
      const state = login.authorization.searchParams.get('state')!;

      const page = await fetch(`http://127.0.0.1:${login.port}/callback?code=li-code&state=${encodeURIComponent(state)}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Connected to LinkedIn as <strong>Ada Lovelace</strong>');

      const [code] = await login.exited;
      expect(code).toBe(0);
      expect(login.output).toContain(`Signed in to LinkedIn as Ada Lovelace. Token saved to ${tokenFile}`);
      expect(JSON.parse(readFileSync(tokenFile, 'utf8'))).toMatchObject({ accessToken: 'li-token', member: { id: 'abc123', name: 'Ada Lovelace' } });
      expect(existsSync(browserLog)).toBe(false);
      // The browser may be on another computer, where LinkedIn's redirect to this one would lead nowhere.
      expect(login.output).toContain(
        `If your browser is on another computer than the connector, for example because you use Claude over SSH, first run "ssh -L ${login.port}:127.0.0.1:${login.port} <server>" there and leave it open. ` +
          `Otherwise approving access ends on a page at 127.0.0.1:${login.port} that can't be reached, and you stay signed out.\n`,
      );
      expect(login.output).not.toContain('already signed in with');
      expect(login.errors).toBe('');
    } finally {
      login.child.kill();
    }
  });

  it('exits with the reason, storing nothing, when the user declines', async () => {
    const login = await startLogin(['--no-browser']);
    try {
      const declined = new URLSearchParams({
        error: 'user_cancelled_authorize',
        error_description: 'The user cancelled the authorization',
        state: login.authorization.searchParams.get('state')!,
      });
      expect((await fetch(`http://127.0.0.1:${login.port}/callback?${declined}`)).status).toBe(400);
      expect(await login.exited).toEqual([1, null]);
      expect(login.errors).toBe('[claude-linkedin-connector] Error: LinkedIn sign-in was not completed: The user cancelled the authorization\n');
      expect(existsSync(tokenFile)).toBe(false);
    } finally {
      login.child.kill();
    }
  });

  it('warns that the token it will store is not the one used while LINKEDIN_ACCESS_TOKEN is set', async () => {
    const login = await startLogin(['--no-browser'], { LINKEDIN_ACCESS_TOKEN: 'env-token' });
    try {
      // Polled, as stdout and stderr arrive in no set order.
      await expect
        .poll(() => login.errors)
        .toBe('[claude-linkedin-connector] Note: LINKEDIN_ACCESS_TOKEN is set and takes precedence over the token stored by this login.\n');
    } finally {
      login.child.kill();
    }
  });

  it('says how to switch accounts when signing in again kept the same one', async () => {
    storeToken();
    const login = await startLogin(['--no-browser']);
    try {
      const state = login.authorization.searchParams.get('state')!;
      await fetch(`http://127.0.0.1:${login.port}/callback?code=li-code&state=${encodeURIComponent(state)}`);
      expect(await login.exited).toEqual([0, null]);
      expect(login.output).toContain(
        'That is the account you were already signed in with. If you meant to switch to another LinkedIn account, sign out of linkedin.com ' +
          'in your browser first, then sign in again: LinkedIn signs in whoever is signed in there.',
      );
    } finally {
      login.child.kill();
    }
  });

  it.skipIf(process.platform === 'win32')('opens the link in the browser unless --no-browser is given', async () => {
    const login = await startLogin([]);
    try {
      await expect.poll(() => existsSync(browserLog) && readFileSync(browserLog, 'utf8'), { timeout: 5_000 }).toBe(`${login.authorization.href}\n`);
      const state = login.authorization.searchParams.get('state')!;
      await fetch(`http://127.0.0.1:${login.port}/callback?code=li-code&state=${encodeURIComponent(state)}`);
      expect(await login.exited).toEqual([0, null]);
      // It opened here, so it isn't on another computer.
      expect(login.output).not.toContain('ssh -L');
    } finally {
      login.child.kill();
    }
  });
});

describe('stdio command', () => {
  it('serves the LinkedIn tools over stdio', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY, 'stdio'], env: environment(), stderr: 'pipe' });
    const client = new Client({ name: 'cli-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['linkedin_create_post', 'linkedin_login', 'linkedin_logout']));
      const status = await client.callTool({ name: 'linkedin_auth_status', arguments: {} });
      // No terminal command: this install's command and app credentials are Claude's, not the user's shell's. Without
      // the credentials, linkedin_login would only fail, so they come first.
      expect(status.structuredContent).toMatchObject({ authenticated: false, source: 'none', message: `You are not signed in to LinkedIn. ${CREDENTIALS_HINT}` });
    } finally {
      await client.close();
    }
  });

  it('remembers published posts next to the token, for the next conversation', async () => {
    const linkedin = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/rest/posts') res.writeHead(201, { 'x-restli-id': 'urn:li:share:7001' }).end();
      else res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
    });
    storeToken();
    // Each conversation starts its own server process.
    const conversation = async () => {
      const env = environment({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false' });
      const client = new Client({ name: 'cli-test', version: '1.0.0' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY, 'stdio'], env, stderr: 'pipe' }));
      return client;
    };
    try {
      const first = await conversation();
      try {
        const created = await first.callTool({ name: 'linkedin_create_post', arguments: { text: 'Hello (from the CLI)' } });
        expect(created.structuredContent).toMatchObject({ postUrn: 'urn:li:share:7001', author: 'urn:li:person:abc123' });
      } finally {
        await first.close();
      }
      expect(JSON.parse(readFileSync(join(home, 'posts.json'), 'utf8'))).toMatchObject({
        version: 1,
        posts: [{ postUrn: 'urn:li:share:7001', text: 'Hello (from the CLI)' }],
      });

      const second = await conversation();
      try {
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
      } finally {
        await second.close();
      }
    } finally {
      await linkedin.close();
    }
  });

  // Windows ends a process at once instead of sending it a signal.
  it.each(process.platform === 'win32' ? ['close'] : ['close', 'SIGTERM', 'SIGINT', 'SIGHUP'])('finishes publishing a post before it quits (%s)', async (how) => {
    let answer = () => {};
    let received!: () => void;
    const sent = new Promise<void>((resolve) => (received = resolve));
    const linkedin = await startServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/rest/posts') return void res.writeHead(404).end();
      answer = () => res.writeHead(201, { 'x-restli-id': 'urn:li:share:7001' }).end();
      received();
    });
    storeToken();
    const child = spawn(process.execPath, [ENTRY, 'stdio'], { env: environment({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false' }) });
    const exited = once(child, 'exit');
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    try {
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1.0.0' } } });
      await once(child.stdout, 'data');
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/call', params: { name: 'linkedin_create_post', arguments: { text: 'Last words' } } });
      await sent;
      const stored = () => JSON.parse(readFileSync(join(home, 'posts.json'), 'utf8'));
      expect(stored()).toMatchObject({ posts: [], unconfirmed: [{ text: 'Last words' }] });
      if (how === 'close') child.stdin.end();
      else child.kill(how as NodeJS.Signals);
      // As clients do when the server doesn't quit at once.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (process.platform !== 'win32') child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(child.exitCode).toBeNull();
      answer();
      expect(await exited).toEqual([0, null]);
      expect(stored()).toEqual({ version: 1, posts: [expect.objectContaining({ postUrn: 'urn:li:share:7001', text: 'Last words' })] });
    } finally {
      child.kill('SIGKILL');
      await linkedin.close();
    }
  });

  it('goes on when nobody reads its diagnostics any more', async () => {
    const linkedin = await startServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/rest/posts') return void res.writeHead(404).end();
      // The connector notes on stderr that it switched to another version, while the post is on its way.
      if (req.headers['linkedin-version'] === '202001') return void res.writeHead(426, { 'Content-Type': 'application/json' }).end('{}');
      res.writeHead(201, { 'x-restli-id': 'urn:li:share:7001' }).end();
    });
    storeToken();
    const child = spawn(process.execPath, [ENTRY, 'stdio'], {
      env: environment({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false', LINKEDIN_API_VERSION: '202001' }),
    });
    const exited = once(child, 'exit');
    const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    try {
      child.stderr.destroy();
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1.0.0' } } });
      await messages.next();
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/call', params: { name: 'linkedin_create_post', arguments: { text: 'Unheard' } } });
      // Undefined if the process ended instead.
      const answer = (await messages.next()).value as string | undefined;
      expect(answer && JSON.parse(answer)).toMatchObject({ id: 2, result: { structuredContent: { postUrn: 'urn:li:share:7001' } } });
      expect(JSON.parse(readFileSync(join(home, 'posts.json'), 'utf8'))).toMatchObject({ posts: [{ postUrn: 'urn:li:share:7001', text: 'Unheard' }] });
      child.stdin.end();
      expect(await exited).toEqual([0, null]);
    } finally {
      child.kill('SIGKILL');
      await linkedin.close();
    }
  });

  // Without an opener on the PATH, linkedin_login answers with the link at once, and its listener waits for the browser.
  it.skipIf(process.platform === 'win32')('quits with its client, also while a sign-in is waiting for the browser', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [ENTRY, 'stdio'], {
      env: environment({
        PATH: home,
        LINKEDIN_CLIENT_ID: 'test-client',
        LINKEDIN_CLIENT_SECRET: 'test-secret',
        LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${port}/callback`,
      }),
    });
    const exited = once(child, 'exit');
    const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const request = async (id: number, method: string, params: object) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return JSON.parse((await messages.next()).value!) as { id: number; result: Record<string, any> };
    };
    try {
      await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1.0.0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const login = await request(2, 'tools/call', { name: 'linkedin_login', arguments: {} });
      expect(login.result.structuredContent).toMatchObject({ signedIn: false, authorizationUrl: expect.stringContaining('/oauth/v2/authorization?') });
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404); // listening, though not at that path

      child.stdin.end();
      expect(await exited).toEqual([0, null]);
    } finally {
      child.kill();
    }
  });

  // `script` (util-linux) runs the CLI with a terminal as stdin, as when someone starts it by hand.
  const hasScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
  it.runIf(hasScript)('shows how to start when run without a command in a terminal, instead of waiting for Claude', () => {
    const { status, stdout } = spawnSync('script', ['-qec', `"${process.execPath}" "${ENTRY}"`, '/dev/null'], { encoding: 'utf8', env: environment(), timeout: 10_000 });
    expect(status).toBe(0);
    expect(stdout.replaceAll('\r', '')).toBe(cli(['help']).stdout);
  });

  it.runIf(hasScript)('says what it is waiting for when started with stdio from a terminal', async () => {
    const child = spawn('script', ['-qec', `"${process.execPath}" "${ENTRY}" stdio`, '/dev/null'], { env: environment() });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    try {
      await expect.poll(() => output, { timeout: 5_000 }).toContain('Waiting for MCP messages on stdin');
    } finally {
      child.kill();
    }
  });
});

describe('http command', () => {
  const settings = (port: number, env: Record<string, string> = {}) =>
    environment({
      LINKEDIN_CLIENT_ID: 'test-client',
      LINKEDIN_CLIENT_SECRET: 'test-secret',
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      PORT: String(port),
      SERVER_SECRET: 'test-secret-that-is-at-least-32-characters-long',
      ...env,
    });

  /** Starts `http` and waits until it is listening. `events` are the JSON lines it logs. */
  async function startHttp(env: Record<string, string> = {}) {
    const port = await freePort();
    const child = spawn(process.execPath, [ENTRY, 'http'], { env: settings(port, env) });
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
      try {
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
      } finally {
        child.kill('SIGKILL');
      }
    });

    it('exits with 1 when it had to cut off a request still running after SHUTDOWN_TIMEOUT', async () => {
      const { child, port, events, exited } = await startHttp({ SHUTDOWN_TIMEOUT: '1' });
      // A request whose body never comes. The server's "100 Continue" shows that it has begun.
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => {});
      const ended = once(socket, 'close');
      socket.write(
        `POST /register HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n`,
      );
      try {
        expect(String((await once(socket, 'data'))[0])).toContain('100 Continue');
        child.kill('SIGTERM');
        expect(await exited).toEqual([1, null]);
        await ended;
        expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'shutdown_timeout', timeoutMs: 1000 }));
      } finally {
        socket.destroy();
        child.kill('SIGKILL');
      }
    });
  });

  it('logs JSON from the first line on, and exits with 1 when its port is taken', async () => {
    const taken = await startServer((_req, res) => res.end());
    try {
      const { status, stdout, stderr } = spawnSync(process.execPath, [ENTRY, 'http'], {
        encoding: 'utf8',
        env: settings(Number(new URL(taken.url).port), { SERVER_SECRET: '' }),
        timeout: 10_000,
      });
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
    } finally {
      await taken.close();
    }
  });
});
