import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { STILL_CONNECTED_HINT } from '../src/auth/hints.js';
import { VERSION } from '../src/version.js';
import { runCli, RunningCli } from './helpers/cli.js';
import { FakeLinkedIn, overHttp } from './helpers/fake-linkedin.js';
import { callbackUrl, freePort, serve } from './helpers/http.js';

// The commands that go on, or start another process, in the test's own process, where the coverage and the mutation tests see what they do.
// test/cli.test.ts has them in a process of their own, as users do.

vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawnSync: vi.fn() }));
// In a worker thread, as under Stryker, Node.js doesn't go by the HOME a test sets.
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()), homedir: () => home }));
const spawned = (status: number | null) => vi.mocked(spawnSync).mockReset().mockReturnValue({ status } as ReturnType<typeof spawnSync>);

const APP = { LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret' };

let home: string;
let tokenFile: string;
/** Stands for dist/index.js, which has loaded the CLI. */
let entry: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cli-commands-'));
  tokenFile = join(home, 'token.json');
  entry = join(home, 'index.js');
  writeFileSync(entry, '');
  spawned(0);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Nothing of the developer's own; nobody answers in LinkedIn's place unless a test has someone do so. */
const environment = (env: Record<string, string> = {}): Record<string, string> => ({
  PATH: '',
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: home,
  APPDATA: home,
  LINKEDIN_TOKEN_FILE: tokenFile,
  LINKEDIN_KEYCHAIN: 'false',
  LINKEDIN_CHECK_UPDATES: 'false',
  LINKEDIN_OAUTH_BASE_URL: 'http://127.0.0.1:1',
  LINKEDIN_API_BASE_URL: 'http://127.0.0.1:1',
  ...env,
});
const finish = (args: string[], env?: Record<string, string>, options?: { terminal?: boolean }) => runCli([entry, ...args], environment(env), options);
const start = (args: string[], env?: Record<string, string>, options?: { terminal?: boolean }) => new RunningCli([entry, ...args], environment(env), options);

const storeToken = (...more: string[]) =>
  writeFileSync(
    tokenFile,
    JSON.stringify({ version: 1, accessToken: 'li-token', scopes: ['openid', 'profile', 'email', 'w_member_social', ...more], expiresAt: Date.now() + 86_400_000, member: { id: 'abc123', name: 'Ada Lovelace' } }),
  );
/** What happens when nobody reads its diagnostics any more; ends a process that doesn't listen for it. */
const loseReader = () => process.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
/** Has Claude Code have the connector with this environment. */
const claudeCode = (env: object) => writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { linkedin: { env } } }));
const newerVersion = () => writeFileSync(join(home, 'update.json'), JSON.stringify({ checkedAt: Date.now(), latest: '999.0.0' }));
/** Has `linkedin` answer in LinkedIn's place, for a connector with an app of its own. */
const signInAt = async (linkedin: FakeLinkedIn) => {
  const { url } = await serve(overHttp(linkedin));
  return { ...APP, LINKEDIN_OAUTH_BASE_URL: url, LINKEDIN_API_BASE_URL: url, LINKEDIN_REDIRECT_URI: `http://127.0.0.1:${await freePort()}/callback` };
};

describe('any command', () => {
  it('runs with TLS 1.3 required of all connections already', async () => {
    const before = tls.DEFAULT_MIN_VERSION;
    onTestFinished(() => void (tls.DEFAULT_MIN_VERSION = before));
    tls.DEFAULT_MIN_VERSION = 'TLSv1.2';
    let during: string | undefined;
    vi.mocked(spawnSync).mockImplementation(() => {
      during = tls.DEFAULT_MIN_VERSION;
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    await finish(['setup']);
    expect(during).toBe('TLSv1.3');
  });
});

describe('with certificate checks turned off', () => {
  const off = { ...APP, NODE_TLS_REJECT_UNAUTHORIZED: '0' };

  it.each(['setup', 'login', 'logout', 'status', 'doctor', 'stdio', 'http'])('%s does nothing but say so', async (command) => {
    storeToken();
    expect(await finish([command], off)).toEqual({ status: 1, stdout: '', stderr: expect.stringMatching(/^\[claude-linkedin-connector\] NODE_TLS_REJECT_UNAUTHORIZED=0 turns off .*\n$/) });
    expect(spawnSync).not.toHaveBeenCalled();
    expect(existsSync(tokenFile)).toBe(true);
  });

  it('still shows the help and the version', async () => {
    expect(await finish(['version'], off)).toEqual({ status: 0, stdout: `${VERSION}\n`, stderr: '' });
    expect((await finish(['help'], off)).stdout).toContain('Usage:');
  });
});

describe('without a command', () => {
  it('shows help in a terminal', async () => {
    const help = await finish(['help']);
    expect(help.stdout).toContain('\nUsage: claude-linkedin-connector [command]\n');
    expect(await finish([], {}, { terminal: true })).toEqual(help);
  });
});

describe('setup', () => {
  it('runs the setup script with its options, and exits as that does, also after Ctrl+C', async () => {
    const listeners = process.listenerCount('SIGINT');
    vi.mocked(spawnSync).mockImplementation(() => {
      // Ctrl+C reaches both. Without a listener it would end this one.
      expect(process.listenerCount('SIGINT')).toBe(listeners + 1);
      return { status: 3 } as ReturnType<typeof spawnSync>;
    });
    expect(await finish(['setup', '--yes', '--help'])).toEqual({ status: 3, stdout: '', stderr: '' });
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'setup-claude-code.mjs'), '--yes', '--help'], { stdio: 'inherit' });
    // Ended by a signal, it has no exit code.
    spawned(null);
    expect((await finish(['setup'])).status).toBe(1);
  });
});

describe('doctor', () => {
  it('runs again with the settings of Claude Code, as Node.js looks at some only when it starts', async () => {
    const env = { ...APP, NODE_USE_ENV_PROXY: '1' };
    claudeCode(env);
    for (const [status, expected] of [[0, 0], [1, 1], [null, 1]] as const) {
      spawned(status);
      expect(await finish(['doctor'])).toEqual({ status: expected, stdout: '', stderr: '' });
      expect(spawnSync).toHaveBeenCalledExactlyOnceWith(process.execPath, [entry, 'doctor'], {
        stdio: 'inherit',
        env: { ...environment(), ...env, LINKEDIN_CONNECTOR_SETTINGS_FROM: '"linkedin" in Claude Code' },
      });
    }
  });

  it.each<Record<string, string>>([{ LINKEDIN_CLIENT_ID: 'mine' }, { LINKEDIN_ACCESS_TOKEN: 'mine' }])('goes by the settings of the terminal if it has any: %o', async (env) => {
    claudeCode(APP);
    const { stdout } = await finish(['doctor'], env);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(stdout.split('\n').slice(0, 2)).toEqual([`claude-linkedin-connector ${VERSION}, Node.js ${process.versions.node}`, '']);
  });

  it('looks at the server instead with the settings of one, as in its container', async () => {
    const env = { ...APP, PUBLIC_URL: 'https://linkedin-mcp.example.com', SERVER_SECRET: 'x'.repeat(32) };
    const { status, stdout, stderr } = await finish(['doctor'], env);
    expect(spawnSync).not.toHaveBeenCalled();
    expect([status, stderr]).toEqual([1, '']);
    expect(stdout).toBe(
      `claude-linkedin-connector ${VERSION}, Node.js ${process.versions.node}\n\n` +
        '✗ Settings: LINKEDIN_ALLOWED_MEMBERS is required unless PUBLIC_URL is localhost: list the LinkedIn emails or member IDs allowed to connect, or set it to * to allow anyone.\n\n' +
        "1 problem to fix (✗). If that doesn't help, see https://github.com/adamw7/claude-linkedin-connector/blob/main/docs/deployment.md\n",
    );
  });

  it('marks what it finds, and sums it up', async () => {
    const linkedin = new FakeLinkedIn();
    const env = { ...(await signInAt(linkedin)), LINKEDIN_FILE_DIRS: home, LINKEDIN_CONNECTOR_SETTINGS_FROM: 'the test' };
    const signedOut = await finish(['doctor'], env);
    expect(signedOut).toMatchObject({ status: 0, stderr: '' });
    expect(signedOut.stdout).toContain('\n\n✓ Settings: from the test, with a Client ID and a Client Secret.\n');
    expect(signedOut.stdout).toContain('\n! Sign-in: You are not signed in');
    expect(signedOut.stdout.endsWith('\n\nThe connector works. What is marked ! is optional.\n')).toBe(true);

    newerVersion();
    expect((await finish(['doctor'], { ...env, LINKEDIN_CHECK_UPDATES: 'true' })).stdout).toContain('999.0.0');
    expect((await finish(['doctor'], env)).stdout).not.toContain('999.0.0');

    storeToken();
    linkedin.refuse('/v2/userinfo', 401, 'Revoked');
    const revoked = await finish(['doctor'], env);
    expect(revoked.status).toBe(1);
    expect(revoked.stdout).toContain('\n✗ Sign-in: LinkedIn no longer accepts it');
    const hint = "If that doesn't help, see https://github.com/adamw7/claude-linkedin-connector#troubleshooting\n";
    expect(revoked.stdout.endsWith(`\n\n1 problem to fix (✗). ${hint}`)).toBe(true);
    const more = await finish(['doctor'], { ...env, LINKEDIN_CLIENT_ID: 'unknown' });
    expect(more.stdout.endsWith(`\n\n2 problems to fix (✗). ${hint}`)).toBe(true);
  });
});

describe('with the settings of Claude Code', () => {
  it.each([['login', '--no-browser'], ['status'], ['logout']])('runs %s, as whoever set the connector up there has given it their LinkedIn app already', async (...args) => {
    claudeCode(APP);
    storeToken();
    // 3 has setup ask for the credentials again.
    for (const [status, expected] of [[0, 0], [3, 3], [null, 1]] as const) {
      spawned(status);
      expect(await finish(args)).toEqual({ status: expected, stdout: '', stderr: '' });
      expect(spawnSync).toHaveBeenCalledExactlyOnceWith(process.execPath, [entry, ...args], {
        stdio: 'inherit',
        env: { ...environment(), ...APP, LINKEDIN_CONNECTOR_SETTINGS_FROM: '"linkedin" in Claude Code' },
      });
    }
    expect(existsSync(tokenFile)).toBe(true);
  });

  it.each(['login', 'status', 'logout'])('does not run %s in a terminal that has some of its own', async (command) => {
    claudeCode({ LINKEDIN_CLIENT_ID: 'other' });
    await finish([command], { LINKEDIN_CLIENT_ID: 'mine' });
    await finish([command], { LINKEDIN_ACCESS_TOKEN: 'mine', LINKEDIN_CLIENT_ID: '' });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('says whose they are before it signs in', async () => {
    const { stdout } = await finish(['login'], { LINKEDIN_CLIENT_ID: 'x', LINKEDIN_CONNECTOR_SETTINGS_FROM: '"linkedin" in Claude Code' });
    expect(stdout).toBe('Using the settings of "linkedin" in Claude Code.\n\n');
  });
});

describe('login', () => {
  /** The page to approve access on, once it is shown. */
  async function link(cli: RunningCli): Promise<string> {
    await vi.waitFor(() => expect(cli.stdout).toContain('Waiting for LinkedIn to redirect'));
    return /https?:\/\/\S+authorization\S*/.exec(cli.stdout)![0];
  }

  it('says why it cannot start, and exits with 1', async () => {
    expect(await finish(['login'])).toEqual({ status: 1, stdout: '', stderr: expect.stringMatching(/^\[claude-linkedin-connector\] .*LINKEDIN_CLIENT_ID/) });
  });

  it('exits with 3 when LinkedIn refuses the credentials, by which setup asks for them again', async () => {
    const env = { ...(await signInAt(new FakeLinkedIn())), LINKEDIN_CLIENT_ID: 'unknown' };
    const { status, stderr } = await finish(['login', '--no-browser'], env);
    expect(status).toBe(3);
    expect(stderr).toMatch(/^\[claude-linkedin-connector\] Error: invalid_client_id: /);
  });

  it('signs in with a pasted address, and says when that is the same account as before', async () => {
    storeToken();
    const env = await signInAt(new FakeLinkedIn());
    const cli = start(['login', '--no-browser'], { ...env, LINKEDIN_ACCESS_TOKEN: '' });
    const page = await link(cli);
    cli.stdin.write(' \nhttps://example.com/\n');
    await vi.waitFor(() => expect(cli.stderr).toMatch(/^\[claude-linkedin-connector\] That is not the address this sign-in ends on/));
    cli.stdin.write(`${callbackUrl(page, { code: 'li-code' })}\n`);
    await cli.started;
    expect(cli.status).toBe(0);
    // The empty line was none.
    expect(cli.stderr.trim().split('\n')).toHaveLength(1);
    expect(cli.stdout.startsWith(`Open this link to sign in to LinkedIn:\n\n  ${page}\n\n`)).toBe(true);
    expect(cli.stdout).toContain(`Waiting for LinkedIn to redirect to ${env.LINKEDIN_REDIRECT_URI} ...\n`);
    expect(cli.stdout).toContain('\nIf LinkedIn shows an error instead of asking you to approve access, add ');
    expect(cli.stdout).toContain('paste it here, then press Enter');
    expect(cli.stdout).toContain(`\nSigned in to LinkedIn as Ada Lovelace. Token saved to ${tokenFile}\nThat is the account you were already signed in with. `);
    expect(JSON.parse(readFileSync(tokenFile, 'utf8'))).toMatchObject({ accessToken: 'li-token' });
  });

  it('exits with 1 when the user declines, as the credentials are right then', async () => {
    const cli = start(['login', '--no-browser'], await signInAt(new FakeLinkedIn()));
    await fetch(callbackUrl(await link(cli), { error: 'user_cancelled_authorize', error_description: 'The user cancelled the authorization' }));
    expect(await cli.exited).toBe(1);
    expect(cli.stderr).toBe('[claude-linkedin-connector] Error: LinkedIn sign-in was not completed: The user cancelled the authorization\n');
    expect(existsSync(tokenFile)).toBe(false);
  });

  it('says that a token from the environment is used instead', async () => {
    const cli = start(['login', '--no-browser'], { ...(await signInAt(new FakeLinkedIn())), LINKEDIN_ACCESS_TOKEN: 'env-token' });
    expect((await fetch(callbackUrl(await link(cli), { code: 'li-code' }))).status).toBe(200);
    await cli.started;
    expect(cli.stderr).toBe('[claude-linkedin-connector] Note: LINKEDIN_ACCESS_TOKEN is set and takes precedence over the token stored by this login.\n');
    expect(cli.stdout).not.toContain('already signed in with');
  });
});

describe('status', () => {
  it('lists the scopes of a sign-in that has some', async () => {
    storeToken();
    expect((await finish(['status'])).stdout).toContain('\nScopes: openid profile email w_member_social\n');
    expect((await finish(['status'], { LINKEDIN_ACCESS_TOKEN: 'env-token' })).status).toBe(0);
    rmSync(tokenFile);
    expect((await finish(['status'], APP)).stdout).not.toContain('Scopes:');
  });
});

describe('logout', () => {
  it('says that a token from the environment is still used', async () => {
    storeToken();
    expect(await finish(['logout'], { LINKEDIN_ACCESS_TOKEN: 'env-token' })).toEqual({ status: 0, stdout: `Deleted ${tokenFile}.\n${STILL_CONNECTED_HINT}\n`, stderr: '' });
    expect(existsSync(tokenFile)).toBe(false);
  });
});

describe('stdio', () => {
  /** Talks to it as an MCP client does, a line for each message. */
  async function converse(env?: Record<string, string>, args = ['stdio']) {
    const cli = start(args, env);
    await cli.started;
    const send = (message: object) => cli.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const answer = (id: number) =>
      vi.waitFor(() => {
        const found = cli.stdout.split('\n').slice(0, -1).map((line) => JSON.parse(line)).find((message) => message.id === id);
        expect(found).toBeDefined();
        return found.result;
      });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    const { instructions } = await answer(1);
    send({ method: 'notifications/initialized' });
    const call = (id: number, name: string, input: object = {}) => {
      send({ id, method: 'tools/call', params: { name, arguments: input } });
      return answer(id);
    };
    return { cli, instructions, call };
  }

  it('serves the tools, and quits with its client', async () => {
    newerVersion();
    const { cli, instructions, call } = await converse({ LINKEDIN_CHECK_UPDATES: 'true' });
    expect(instructions).toContain('Version 999.0.0');
    expect((await call(2, 'linkedin_auth_status')).structuredContent).toMatchObject({ authenticated: false });
    expect((await call(3, 'linkedin_list_posts')).structuredContent).toMatchObject({ posts: [] });
    expect(loseReader).not.toThrow();
    expect((await call(4, 'linkedin_list_drafts')).structuredContent).toMatchObject({ drafts: [] });
    cli.stdin.write('{"no":"message"}\n');
    await vi.waitFor(() => expect(cli.stderr).toMatch(/^\[claude-linkedin-connector\] MCP error: /));
    cli.stdin.end();
    expect(await cli.exited).toBe(0);
  });

  it('notes which tool calls failed and how, but not what was in them', async () => {
    storeToken();
    const linkedin = new FakeLinkedIn();
    const { url } = await serve(overHttp(linkedin));
    const { cli, call } = await converse({ LINKEDIN_API_BASE_URL: url, LINKEDIN_ASK_APPROVAL: 'false' });
    expect((await call(2, 'linkedin_create_post', { text: 'Out today' })).isError).toBeUndefined();
    expect(cli.stderr).toBe('');
    linkedin.on('/rest/posts', () => Response.json({ message: 'Not "Private words"', code: 'INVALID' }, { status: 422, headers: { 'x-li-uuid': 'li-42' } }));
    expect((await call(3, 'linkedin_create_post', { text: 'Private words' })).isError).toBe(true);
    expect((await call(4, 'linkedin_delete_post', { post: 'private-post' })).isError).toBe(true);
    expect(cli.stderr.trimEnd().split('\n')).toEqual([
      expect.stringMatching(/^\[claude-linkedin-connector\] linkedin_create_post failed after \d+ ms: LinkedInApiError: HTTP 422 INVALID \(LinkedIn's request ID: li-42\)$/),
      expect.stringMatching(/^\[claude-linkedin-connector\] linkedin_delete_post failed after \d+ ms: UserInputError$/),
    ]);
  });

  it('is what runs without a command, and says nothing of its own unless in a terminal', async () => {
    const { cli, instructions } = await converse({}, []);
    expect(instructions).not.toContain('999.0.0');
    expect(cli.stderr).toBe('');
    cli.emit('SIGTERM');
    expect(await cli.exited).toBe(0);
    const terminal = start(['stdio'], {}, { terminal: true });
    await terminal.started;
    expect(terminal.stderr).toBe('[claude-linkedin-connector] Waiting for MCP messages on stdin. Claude starts this server itself: press Ctrl+C to quit, or run "claude-linkedin-connector help" for the other commands.\n');
    terminal.emit('SIGINT');
    expect(await terminal.exited).toBe(0);
  });

  it('asks LinkedIn for the same statistics once an hour, for all conversations together', async () => {
    const linkedin = new FakeLinkedIn();
    const { url } = await serve(overHttp(linkedin));
    storeToken('r_member_postAnalytics');
    for (const countedAt of [undefined, expect.any(String)]) {
      const { cli, call } = await converse({ LINKEDIN_API_BASE_URL: url, LINKEDIN_STATISTICS: 'true' });
      expect((await call(2, 'linkedin_get_post_statistics', { metrics: ['reactions'] })).structuredContent).toEqual({ statistics: { reactions: expect.any(Number) }, countedAt });
      cli.stdin.end();
      expect(await cli.exited).toBe(0);
    }
    expect(linkedin.requests).toHaveLength(1);
  });

  it('finishes publishing a post before it quits, however often it is told to', async () => {
    const sent = Promise.withResolvers<void>();
    const mayAnswer = Promise.withResolvers<void>();
    const linkedin = await serve(async (_req, res) => {
      sent.resolve();
      await mayAnswer.promise;
      res.writeHead(201, { 'x-restli-id': 'urn:li:share:7001' }).end();
    });
    storeToken();
    const { cli, call } = await converse({ LINKEDIN_API_BASE_URL: linkedin.url, LINKEDIN_ASK_APPROVAL: 'false' });
    void call(2, 'linkedin_create_post', { text: 'Last words' }).catch(() => {});
    await sent.promise;
    cli.stdin.end();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) cli.emit(signal);
    // It would wait 100 ms more without a call under way.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cli.status).toBeUndefined();
    mayAnswer.resolve();
    expect(await cli.exited).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'posts.json'), 'utf8'))).toMatchObject({ posts: [{ text: 'Last words', postUrn: 'urn:li:share:7001' }] });
  });
});

describe('http', () => {
  async function listen(env: Record<string, string> = {}) {
    const port = await freePort();
    const cli = start(['http'], { ...APP, PUBLIC_URL: `http://127.0.0.1:${port}`, PORT: String(port), SERVER_SECRET: 'test-secret-that-is-at-least-32-characters-long', SHUTDOWN_TIMEOUT: '1', ...env });
    const events = () => cli.stderr.split('\n').slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
    await vi.waitFor(() => expect(events().at(-1)).toMatchObject({ event: 'listening' }));
    return { cli, port, events };
  }

  it('serves until it is told to stop, once', async () => {
    const { cli, port, events } = await listen({ KEEP_ALIVE_TIMEOUT: '61', LINKEDIN_ALLOWED_MEMBERS: 'ada@example.com,abc123' });
    expect(events()).toEqual([
      {
        time: expect.any(String),
        level: 'info',
        event: 'listening',
        version: VERSION,
        address: `127.0.0.1:${port}`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        linkedInRedirectUrl: `http://127.0.0.1:${port}/oauth/callback`,
        allowedMembers: 2,
      },
    ]);
    expect(loseReader).not.toThrow();
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.headers.get('keep-alive')).toBe('timeout=61');
    cli.emit('SIGTERM', 'SIGTERM');
    cli.emit('SIGINT', 'SIGINT');
    expect(await cli.exited).toBe(0);
    expect(events().slice(1)).toEqual([{ time: expect.any(String), level: 'info', event: 'shutting_down', signal: 'SIGTERM' }]);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it('logs also what was thrown without being an error, without all there is in it', async () => {
    const { cli, events } = await listen();
    const reason = { status: 401, request: { headers: { authorization: 'Bearer li-token' } }, self: {} };
    reason.self = reason;
    for (const thrown of [reason, 10n, undefined]) cli.emit('unhandledRejection', thrown);
    expect(events().slice(1)).toEqual(
      ['<ref *1> { status: 401, request: [Object], self: [Circular *1] }', '10n', 'undefined'].map((error) => ({ time: expect.any(String), level: 'error', event: 'unhandled_rejection', error })),
    );
    cli.emit('uncaughtException', 'thrown');
    expect(await cli.exited).toBe(1);
    expect(events().at(-1)).toMatchObject({ event: 'uncaught_exception', error: "'thrown'" });
  });

  it('logs what nobody caught, and ends after an exception', async () => {
    const { cli, events } = await listen({ LINKEDIN_ALLOWED_MEMBERS: '*' });
    expect(events()[0]).toMatchObject({ allowedMembers: 'anyone' });
    cli.emit('unhandledRejection', new Error('forgotten'));
    expect(events()[1]).toMatchObject({ level: 'error', event: 'unhandled_rejection', error: { message: 'forgotten' } });
    expect(cli.status).toBeUndefined();
    cli.emit('uncaughtException', new Error('thrown'));
    expect(await cli.exited).toBe(1);
    expect(events()[2]).toMatchObject({ level: 'error', event: 'uncaught_exception', error: { message: 'thrown' } });
    // It goes on here, where its exit is only noted.
    cli.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(cli.exits).toEqual([1, 0]));
  });
});
