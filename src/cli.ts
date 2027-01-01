import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { otherComputerHint, signInPageHint, STILL_CONNECTED_HINT, SWITCH_ACCOUNT_HINT } from './auth/hints.js';
import { LocalAuth } from './auth/local-auth.js';
import { Drafts } from './auth/drafts.js';
import { systemKeychain } from './auth/keychain.js';
import { openBrowser } from './auth/open-browser.js';
import { PostHistory } from './auth/post-history.js';
import { StatisticsFile } from './auth/statistics-file.js';
import { TokenStore } from './auth/token-store.js';
import { UpdateCheck } from './auth/updates.js';
import { type LocalConfig, loadLocalConfig, loadRemoteConfig } from './config.js';
import { claudeSettings, examine, type Finding, hiddenSettings } from './doctor.js';
import { ConfigError, linkedInRequestId, LinkedInOAuthError, UserInputError } from './errors.js';
import { describeNetworkFailure } from './linkedin/network-failure.js';
import { edits } from './linkedin/text.js';
import { ApiVersion } from './linkedin/versions.js';
import { errorKind } from './mcp/errors.js';
import type { ToolCallEvent } from './mcp/options.js';
import { createConnectorServer } from './mcp/server.js';
import { signedInAs } from './mcp/sign-in.js';
import { StatisticsCache } from './mcp/statistics-cache.js';
import { requireCertificateChecks, requireModernTls } from './net/tls.js';
import { HOMEPAGE, NAME, VERSION } from './version.js';

const HELP = `${NAME} ${VERSION} — LinkedIn connector (MCP server) for Claude

New here? For Claude Code, run "npx ${NAME}@latest setup": it takes you from creating your LinkedIn
app to being signed in. For Claude Desktop, and Claude on the web and mobile, follow the quick start:
  ${HOMEPAGE}#quick-start

Usage: ${NAME} [command]

Commands:
  setup     Register the connector with Claude Code and sign in. See setup --help.
  login     Sign in to LinkedIn in your browser and store the token locally.
            Add --no-browser to print the link instead of opening it. To switch
            accounts, sign out of linkedin.com in the browser first.
  logout    Delete the locally stored LinkedIn token.
  status    Show whether you are signed in to LinkedIn.
  doctor    Look for what keeps the connector from working, and say how to fix it. With the settings of a remote server
            (PUBLIC_URL and the others), it looks at that server, the way Claude reaches it.
  stdio     Run the MCP server over stdio, as Claude Desktop and Claude Code do. The default, except in a terminal,
            where no command shows this help.
  http      Run the remote MCP server (Streamable HTTP + OAuth). For claude.ai custom connectors.
  help      Show this help.
  version   Show the version.

login, logout, status and doctor use the settings of Claude Code or, if you added the connector there by hand, Claude
Desktop, unless this terminal has a Client ID or access token of its own.

Configuration is read from environment variables; see the README:
  ${HOMEPAGE}#configuration`;

/** stdout belongs to the MCP protocol in stdio mode, so diagnostics go to stderr. */
function log(message: string): void {
  process.stderr.write(`[${NAME}] ${message}\n`);
}

/**
 * One line on what was wrong and, for a typo, what was meant: the whole help would push the error off the screen.
 * The help is named, not the command, which may be the installed one, npx, or node and a path.
 */
function usageError(message: string, meant?: string): void {
  log(`${message}${meant ? ` Did you mean "${meant}"?` : ''} Add --help to see the commands and their options.`);
  process.exitCode = 2;
}

/** The candidate `input` was most likely a typo of: the nearest within two edits, as "lgoin" is of "login". */
function nearest(input: string, candidates: readonly string[]): string | undefined {
  const near = candidates.map((candidate) => ({ candidate, count: edits(input, candidate).at(-1)! })).filter(({ count }) => count <= 2);
  return near.sort((a, b) => a.count - b.count)[0]?.candidate;
}

/** Nobody may be reading the diagnostics any more, as when the client or a log collector crashed. That mustn't end the process, and with it the calls under way. */
function outliveReader(): void {
  process.stderr.on('error', () => {});
}

/** Notes a tool call that failed, so that it can be looked into later. Not the error's message, which can quote the post. */
function logFailure({ tool, ok, durationMs, error }: ToolCallEvent): void {
  if (ok) return;
  const id = linkedInRequestId(error);
  log(`${tool} failed after ${durationMs} ms: ${errorKind(error)}${id === undefined ? '' : ` (LinkedIn's request ID: ${id})`}`);
}

function localSetup(browser = true) {
  const config = loadLocalConfig();
  const version = new ApiVersion(config.apiVersion, undefined, log);
  const keychain = config.keychain ? systemKeychain() : undefined;
  const store = new TokenStore(config.tokenFile, keychain);
  return { config, version, keychain, auth: new LocalAuth({ config, version, store, ...(browser ? { openBrowser } : {}) }) };
}

/** Tells of a newer version, unless the user turned that off. */
const updateCheck = ({ checkUpdates, updateFile }: LocalConfig) => (checkUpdates ? new UpdateCheck({ file: updateFile, entry: realpathSync(process.argv[1]!) }) : undefined);

/** How long a post on its way may keep the process from quitting: a little over the 30 seconds LinkedIn gets to answer. */
const QUIT_WITHIN_MS = 35_000;

function runStdio(): void {
  const { config, version, auth } = localSetup();
  const updates = updateCheck(config);
  void updates?.refresh();
  if (process.stdin.isTTY) {
    log(`Waiting for MCP messages on stdin. Claude starts this server itself: press Ctrl+C to quit, or run "${NAME} help" for the other commands.`);
  }
  outliveReader();
  const calls = new Set<Promise<unknown>>();
  const track = (call: Promise<unknown>) => {
    calls.add(call);
    void call.catch(() => {}).finally(() => calls.delete(call));
  };
  // Known only to this process, which Claude keeps running for longer than it takes to approve a post.
  const confirmationKey = randomBytes(32).toString('base64url');
  const statisticsCache = new StatisticsCache(Date.now, new StatisticsFile(config.statisticsFile));
  const connection = serveStdio(
    () =>
      createConnectorServer({
        mode: 'local',
        auth,
        version,
        scopes: config.scopes,
        apiBaseUrl: config.apiBaseUrl,
        localFileDirs: config.fileDirs,
        history: new PostHistory(config.postHistoryFile),
        drafts: new Drafts(config.draftsFile),
        statisticsCache,
        updateNotice: () => updates?.notice,
        askApproval: config.askApproval,
        language: config.language,
        confirmationKey,
        onToolCall: logFailure,
        track,
      }),
    { onerror: (error) => log(`MCP error: ${error.message}`) },
  );
  // Exit with the client even if a sign-in listener is still waiting for the browser, but not before a post LinkedIn is
  // publishing: it would come out, and be missing from the post history. Closing the connection cancels everything else.
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    await connection.close().catch(() => {});
    await Promise.race([Promise.allSettled(calls), delay(QUIT_WITHIN_MS, undefined, { ref: false })]);
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.stdin.once('close', () => void quit());
  // Clients send one soon after closing the connection. Ctrl+C and closing the terminal reach the servers Claude Code
  // started too.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => void quit());
}

/** What was thrown, for the log: it may be something else than an error, which JSON can't always hold, and of which it would show all that is in it. */
const thrown = (reason: unknown) => (reason instanceof Error ? reason : inspect(reason, { depth: 0 }));

/** The HTTP server logs JSON lines to stderr, for log collectors. */
async function runHttp(): Promise<void> {
  outliveReader();
  // Loaded only here: Express and all it needs would slow down every start of the local server, which Claude waits for.
  const [{ createRemoteApp }, { jsonLogger }, { drainServer }] = await Promise.all([
    import('./remote/app.js'),
    import('./remote/logger.js'),
    import('./remote/shutdown.js'),
  ]);
  const logger = jsonLogger();
  const warn = (message: string) => logger('warn', 'warning', { message });
  const create = () => {
    const config = loadRemoteConfig(process.env, warn);
    const version = new ApiVersion(config.apiVersion, undefined, warn);
    return { config, ...createRemoteApp({ config, version, logger }) };
  };
  let remote: ReturnType<typeof create>;
  try {
    remote = create();
  } catch (error) {
    // Of all lines, a collector that takes only JSON mustn't lose the one that says why there is no server.
    const { message } = error as Error;
    logger('error', 'start_failed', { message });
    process.exit(1);
  }
  const { config, app, mcpUrl, close } = remote;
  const server = app.listen(config.port, config.host, (error?: Error) => {
    if (error) {
      logger('error', 'listen_failed', { error });
      process.exit(1);
    }
    logger('info', 'listening', {
      version: VERSION,
      address: `${config.host}:${config.port}`,
      mcpUrl: mcpUrl.href,
      linkedInRedirectUrl: new URL('/oauth/callback', config.publicUrl).href,
      allowedMembers: config.allowedMembers.includes('*') ? 'anyone' : config.allowedMembers.length,
    });
  });
  // Outlast the idle timeout of a load balancer in front, which otherwise reuses a connection just as the server
  // closes it and answers 502 (Node's default is 5 seconds; AWS load balancers keep connections for 60).
  server.keepAliveTimeout = config.keepAliveTimeoutMs;
  let stopping = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    logger('info', 'shutting_down', { signal });
    void drainServer(server, close, config.shutdownTimeoutMs, logger).then((clean) => process.exit(clean ? 0 : 1));
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
  process.on('uncaughtException', (error) => {
    logger('error', 'uncaught_exception', { error: thrown(error) });
    process.exit(1);
  });
  process.on('unhandledRejection', (error) => logger('error', 'unhandled_rejection', { error: thrown(error) }));
}

async function runLogin(browser: boolean): Promise<void> {
  const place = process.env[SETTINGS_FROM];
  if (place) console.log(`Using the settings of ${place}.\n`);
  const { config, auth } = localSetup(browser);
  if (config.accessToken) {
    log('Note: LINKEDIN_ACCESS_TOKEN is set and takes precedence over the token stored by this login.');
  }
  // Only to tell whether the account changed: a stored sign-in that can't be refreshed now mustn't stop a new one.
  const before = (await auth.status().catch(() => undefined))?.memberUrn;
  // Where the browser can't reach this computer, the user can paste the address it ended on instead.
  const pasted = createInterface({ input: process.stdin });
  pasted.on('line', (line) => {
    // Any other failure is that of the sign-in, which ends with it.
    if (line.trim()) auth.finishLogin(line).catch((error: unknown) => error instanceof UserInputError && log(error.message));
  });
  const name = await auth.loginAndWait(
    (url) => {
      console.log(`Open this link to sign in to LinkedIn:\n\n  ${url}\n`);
      console.log(signInPageHint(config.redirectUri));
      console.log(`Waiting for LinkedIn to redirect to ${config.redirectUri} ...`);
    },
    () => console.log(`\n${otherComputerHint(config.redirectUri, 'paste it here, then press Enter')}`),
  ).finally(() => pasted.close());
  console.log(`${signedInAs(name)} Token saved to ${auth.store.location}`);
  if (before !== undefined && (await auth.status()).memberUrn === before) {
    console.log(`That is the account you were already signed in with. ${SWITCH_ACCOUNT_HINT}`);
  }
}

async function runLogout(): Promise<void> {
  const { config, auth } = localSetup();
  const removed = await auth.logout();
  console.log(removed ? `Deleted ${auth.store.path}.` : 'No stored LinkedIn token found.');
  if (config.accessToken) console.log(STILL_CONNECTED_HINT);
}

async function runStatus(): Promise<void> {
  const { config, auth } = localSetup();
  const updates = updateCheck(config);
  const [status] = await Promise.all([auth.status(), updates?.refresh()]);
  console.log(status.message);
  if (status.authenticated && status.scopes.length > 0) console.log(`Scopes: ${status.scopes.join(' ')}`);
  if (updates?.notice) console.log(updates.notice);
  // Non-zero whenever signing in would help, so `npm run setup` signs in again after scopes were added.
  if (!status.authenticated || status.missingScopes) {
    // However this was started (the installed command, npx, node and a path), the same again works. Without the app's
    // credentials it would only fail, and the message above says to set them.
    if (auth.canSignIn) console.log('To sign in from this terminal, run the same command with "login" in place of "status".');
    process.exitCode = 1;
  }
}

const MARKS: Record<Finding['result'], string> = { fine: '✓', note: '!', problem: '✗' };

/** Tells a command that it runs with the settings of a Claude app, and which. */
const SETTINGS_FROM = 'LINKEDIN_CONNECTOR_SETTINGS_FROM';

/** Whether this terminal has settings of its own, which are then the ones that are meant. */
const hasOwnSettings = ({ LINKEDIN_CLIENT_ID, LINKEDIN_ACCESS_TOKEN }: NodeJS.ProcessEnv): boolean => Boolean(LINKEDIN_CLIENT_ID || LINKEDIN_ACCESS_TOKEN);

/**
 * Runs this same command with the settings a Claude app has for the connector, if this terminal has none; resolves with whether it did.
 * In a process of its own, as Claude starts the connector: Node.js looks at some, such as those for a proxy, only when it starts.
 */
async function ranWithClaudeSettings(): Promise<boolean> {
  const { env, argv, execPath } = process;
  const settings = hasOwnSettings(env) ? undefined : await claudeSettings();
  if (!settings) return false;
  const child = spawnSync(execPath, argv.slice(1), { stdio: 'inherit', env: { ...env, ...settings.env, [SETTINGS_FROM]: settings.place } });
  process.exitCode = child.status ?? 1;
  return true;
}

async function runDoctor(): Promise<void> {
  const { env } = process;
  // Only a server has one: these are its settings, as in its container.
  if (env.PUBLIC_URL) return runServerDoctor();
  if (await ranWithClaudeSettings()) return;
  const hiding = hasOwnSettings(env) ? [] : await hiddenSettings();
  const { config, version, keychain, auth } = localSetup(false);
  const updates = updateCheck(config);
  await updates?.refresh();
  const findings = await examine({ config, version, keychain, auth, place: env[SETTINGS_FROM] ?? 'this terminal', hiding, updateNotice: updates?.notice });
  const works = hiding.length > 0 ? "No problem was found, but the settings couldn't be checked." : 'The connector works. What is marked ! is optional.';
  report(findings, works, `${HOMEPAGE}#troubleshooting`);
}

/** The same for a remote server. */
async function runServerDoctor(): Promise<void> {
  const { examineServer, SERVER_GUIDE } = await import('./server-doctor.js');
  report(await examineServer({ loadConfig: (warn) => loadRemoteConfig(process.env, warn) }), 'The server works. Look at what is marked !.', SERVER_GUIDE);
}

/** Prints what a doctor found; `works` is what to say when there is nothing to fix, only something to note, and `guide` where to read on. */
function report(findings: Finding[], works: string, guide: string): void {
  console.log(`${NAME} ${VERSION}, Node.js ${process.versions.node}\n`);
  for (const { result, message } of findings) console.log(`${MARKS[result]} ${message}`);
  const count = (result: Finding['result']) => findings.filter((finding) => finding.result === result).length;
  const [problems, notes] = [count('problem'), count('note')];
  const verdict = problems > 0 ? `${problems} problem${problems === 1 ? '' : 's'} to fix (✗).` : notes > 0 ? works : 'All is well.';
  console.log(`\n${verdict}${problems > 0 ? ` If that doesn't help, see ${guide}` : ''}`);
  if (problems > 0) process.exitCode = 1;
}

/** Runs the setup script, which has its own options. It is a file of its own because in a clone it runs before this is built. */
function runSetup(args: string[]): void {
  const script = join(import.meta.dirname, '..', 'scripts', 'setup-claude-code.mjs');
  if (!existsSync(script)) {
    // The Claude Desktop extension and the Docker image.
    throw new ConfigError(`This copy of the connector can't set up Claude Code. Run "npx ${NAME} setup" instead.`);
  }
  // Ctrl+C reaches the script too, which may go on after it: quitting here would leave it behind, still reading the terminal.
  process.on('SIGINT', () => {});
  process.exitCode = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' }).status ?? 1;
}

interface Command {
  /** The options it takes besides --help, which shows the help instead of running it. Anything else is an error. */
  options?: ParseArgsOptionsConfig;
  run: (values: Record<string, unknown>) => void | Promise<void>;
}

/** What `run` does, with the settings of a Claude app where this terminal has none: else a sign-in would ask for the app the user has given Claude already. */
const asInClaude =
  (run: Command['run']): Command['run'] =>
  async (values) => {
    if (!(await ranWithClaudeSettings())) await run(values);
  };

const COMMANDS = new Map<string, Command>([
  ['stdio', { run: runStdio }],
  ['http', { run: runHttp }],
  ['login', { options: { 'no-browser': { type: 'boolean' } }, run: asInClaude((values) => runLogin(!values['no-browser'])) }],
  ['logout', { run: asInClaude(runLogout) }],
  ['status', { run: asInClaude(runStatus) }],
  ['doctor', { run: runDoctor }],
]);

async function main(argv: string[]): Promise<void> {
  // Claude starts the server without a terminal. Someone who runs just the command in one wants to know what to do with it.
  const [command = process.stdin.isTTY ? 'help' : 'stdio', ...rest] = argv;
  if (['help', '--help', '-h'].includes(command)) return console.log(HELP);
  if (['version', '--version', '-v'].includes(command)) return console.log(VERSION);
  requireCertificateChecks(process.env);
  if (command === 'setup') return runSetup(rest);
  const entry = COMMANDS.get(command);
  if (!entry) return usageError(`Unknown command "${command}".`, nearest(command, [...COMMANDS.keys(), 'setup', 'help', 'version']));
  const options = { ...entry.options, help: { type: 'boolean', short: 'h' } } satisfies ParseArgsOptionsConfig;
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: rest, options }));
  } catch (error) {
    // The first sentence names the problem; the rest is about positional arguments starting with "-".
    const message = (error as Error).message;
    const unknown = /^Unknown option '(--[^']+)'/.exec(message)?.[1];
    const meant = unknown && nearest(unknown, Object.keys(options).map((name) => `--${name}`));
    return usageError(`${command}: ${message.split('. ')[0]}.`, meant);
  }
  return values.help ? console.log(HELP) : entry.run(values);
}

/** The exit code when LinkedIn refused the Client ID or Client Secret, by which `setup` asks for them again. */
const CREDENTIALS_REFUSED = 3;

requireModernTls();
/** Settles once the command is done or, for one that goes on, has started. Only the tests, which run this in their own process, need to know. */
export const started = main(process.argv.slice(2)).catch((error: unknown) => {
  log(error instanceof ConfigError ? error.message : `Error: ${describeNetworkFailure(error) ?? (error as Error).message ?? String(error)}`);
  process.exit(error instanceof LinkedInOAuthError && error.refusedCredentials ? CREDENTIALS_REFUSED : 1);
});
