import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Keychain } from './auth/keychain.js';
import { ACCESS_TOKEN_HINT } from './auth/hints.js';
import type { LocalAuth } from './auth/local-auth.js';
import { lookUpMember } from './auth/member.js';
import { checkCallback } from './auth/loopback-login.js';
import type { CommonConfig, LocalConfig } from './config.js';
import { LinkedInApiError, LinkedInOAuthError, sentence } from './errors.js';
import { parseJson } from './json.js';
import { LinkedInClient } from './linkedin/client.js';
import { BASIC_PROFILE } from './linkedin/scopes.js';
import { connectedDay, findConnectionsExports, parseConnections } from './linkedin/connections.js';
import { MAX_EXPORT_BYTES } from './linkedin/data-export.js';
import { readSource } from './linkedin/media.js';
import { describeNetworkFailure } from './linkedin/network-failure.js';
import { checkClientId, testCredentials } from './linkedin/oauth.js';
import { findSharesExports, parseShares } from './linkedin/shares.js';
import type { ApiVersion } from './linkedin/versions.js';
import { DATA_EXPORT_URL, latest, searchExports } from './mcp/exports.js';
import { DENIED_HINT, isDenied } from './paths.js';
import { HOMEPAGE, NAME } from './version.js';

/** What came of looking at one thing: `problem` when the connector doesn't work until it is fixed, `note` when it does, but not in full. */
export interface Finding {
  result: 'fine' | 'note' | 'problem';
  /** What was found and, unless all is fine, what to do. */
  message: string;
}
export const fine = (message: string): Finding => ({ result: 'fine', message });
export const note = (message: string): Finding => ({ result: 'note', message });
export const problem = (message: string): Finding => ({ result: 'problem', message });

/** The settings a Claude app starts the connector with. */
export interface ClaudeSettings {
  /** Which app has them, and by what name. */
  place: string;
  env: Record<string, string>;
}

const readJson = async (path: string): Promise<unknown> => parseJson(await readFile(path, 'utf8').catch(() => ''));

/** Where Claude Desktop may keep its files. */
const desktopFolders = (env: NodeJS.ProcessEnv, home: string): string[] =>
  env.APPDATA
    ? [join(env.APPDATA, 'Claude')]
    : [join(home, 'Library', 'Application Support', 'Claude'), join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude')];

/**
 * The settings the connector is registered with in Claude Code or, by hand, in Claude Desktop: a terminal doesn't have them, and
 * what works with others says nothing. Undefined when there are none, or only in the Claude Desktop extension or the plugin, which keep the
 * Client Secret where no other program can read it.
 */
export async function claudeSettings(env: NodeJS.ProcessEnv = process.env, home = homedir(), cwd = process.cwd()): Promise<ClaudeSettings | undefined> {
  type Servers = Record<string, { env?: Record<string, string> } | undefined>;
  type Config = { mcpServers?: Servers; projects?: Record<string, { mcpServers?: Servers } | undefined> } | null | undefined;
  const read = async (path: string) => (await readJson(path)) as Config;
  const code = await read(join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'));
  const registered: Array<[app: string, servers: Servers | undefined]> = [
    // One for this folder alone comes before one for all. On Windows, Claude Code may write its path with slashes.
    ['Claude Code', (code?.projects?.[cwd] ?? code?.projects?.[cwd.replaceAll('\\', '/')])?.mcpServers],
    ['Claude Code', code?.mcpServers],
    ...(await Promise.all(desktopFolders(env, home).map(async (folder): Promise<[string, Servers | undefined]> => ['Claude Desktop', (await read(join(folder, 'claude_desktop_config.json')))?.mcpServers]))),
  ];
  for (const [app, servers] of registered) {
    for (const [name, server] of Object.entries(servers ?? {})) {
      if (server?.env?.LINKEDIN_CLIENT_ID || server?.env?.LINKEDIN_ACCESS_TOKEN) return { place: `"${name}" in ${app}`, env: server.env };
    }
  }
  return undefined;
}

/** The ways to install the connector that keep its settings to themselves, as messages call them. */
const PLUGIN = 'the Claude Code plugin' as const;
const EXTENSION = 'the Claude Desktop extension' as const;
export type Hiding = typeof PLUGIN | typeof EXTENSION;

/** Which of those are in use: what {@link claudeSettings} doesn't find may then be there all the same. */
export async function hiddenSettings(env: NodeJS.ProcessEnv = process.env, home = homedir(), cwd = process.cwd()): Promise<Hiding[]> {
  type Settings = { enabledPlugins?: Record<string, unknown> } | null | undefined;
  // Those of the project count for more than the user's, and the user's own for the project for the most.
  const files = [join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
  const plugins: Record<string, unknown> = Object.assign({}, ...(await Promise.all(files.map(async (file) => ((await readJson(file)) as Settings)?.enabledPlugins))));
  // By what each extension says it is, as Claude Desktop doesn't document how it names their folders.
  const extensions = await Promise.all(
    desktopFolders(env, home).map(async (desktop) => {
      const folder = join(desktop, 'Claude Extensions');
      const names = await readdir(folder).catch(() => []);
      return Promise.all(names.map(async (name) => ((await readJson(join(folder, name, 'manifest.json'))) as { name?: unknown } | null | undefined)?.name));
    }),
  );
  return [...(plugins[`linkedin@${NAME}`] ? [PLUGIN] : []), ...(extensions.flat().includes(NAME) ? [EXTENSION] : [])];
}

export interface Patient {
  config: LocalConfig;
  auth: LocalAuth;
  version: ApiVersion;
  keychain?: Keychain;
  /** Where the settings come from. */
  place: string;
  /** What may have the settings, when they are nowhere else. */
  hiding?: Hiding[];
  /** What there is to say about a newer version, if anything. */
  updateNotice?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
}

/** Why something failed, for the user. */
const reason = (error: unknown): string => describeNetworkFailure(error) ?? sentence(error instanceof Error ? error.message : String(error));

function settingsFound({ config, place, hiding = [] }: Patient): Finding {
  if (config.accessToken) return fine(`Settings: from ${place}, with an access token of your own (LINKEDIN_ACCESS_TOKEN), so you need not sign in.`);
  if (config.clientId && config.clientSecret) return fine(`Settings: from ${place}, with a Client ID and a Client Secret.`);
  const setup = `run "npx ${NAME}@latest setup"`;
  if (hiding.length > 0) {
    // With the plugin, setup would have Claude Code start the connector twice.
    const forClaudeCode = hiding.includes(PLUGIN) ? '' : ` To use the connector in Claude Code too, ${setup}.`;
    return note(
      `Settings: not checked, as only ${hiding.join(' and ')} can read those entered there. Ask Claude "Am I connected to LinkedIn?" instead. ` +
        `The rest was checked without them.${forClaudeCode}`,
    );
  }
  return problem(
    `Settings: no Client ID and Client Secret, neither in this terminal nor in Claude Code. For Claude Code, ${setup}. ` +
      'If you use the Claude Desktop extension or the Claude Code plugin, nothing may be wrong: those keep their settings to themselves, so ask Claude "Am I connected to LinkedIn?" instead.',
  );
}

/** Whether LinkedIn takes the Client ID and Client Secret, of a local connector or a server. */
export async function credentialsAccepted({ config, fetch }: { config: CommonConfig; fetch?: typeof globalThis.fetch }): Promise<Finding | undefined> {
  const { clientId, clientSecret, scopes, oauthBaseUrl } = config;
  if (!clientId || !clientSecret) return undefined;
  try {
    checkClientId(clientId);
    const accepted = await testCredentials({ clientId, clientSecret, scopes, oauthBaseUrl, fetch });
    if (accepted) return fine('LinkedIn app: LinkedIn accepts the Client ID and Client Secret.');
    return note("LinkedIn app: LinkedIn didn't say whether it accepts the Client ID and Client Secret. Try again later; if something on your network, such as a proxy, answers in its place, let api.linkedin.com and www.linkedin.com through.");
  } catch (error) {
    return problem(`LinkedIn app: ${error instanceof LinkedInOAuthError ? sentence(error.description ?? error.message) : reason(error)}`);
  }
}

async function callbackReady({ config }: Patient): Promise<Finding | undefined> {
  if (!config.clientId) return undefined;
  try {
    await checkCallback(config.redirectUri);
    return fine(`Sign-in address: ${config.redirectUri} is free. Your LinkedIn app has to list it, exactly as written, on its Auth tab; only LinkedIn can tell whether it does.`);
  } catch (error) {
    return problem(`Sign-in address: ${reason(error)}`);
  }
}

async function signedIn({ config, auth, version, fetch }: Patient): Promise<Finding> {
  try {
    const status = await auth.status();
    if (!status.authenticated) return note(`Sign-in: ${sentence(status.message)}`);
    const { accessToken } = await auth.getSession();
    // Whether LinkedIn still takes it: it may have been revoked.
    if (status.scopes.includes('openid') || status.scopes.includes(BASIC_PROFILE)) await lookUpMember(new LinkedInClient({ accessToken, version, apiBaseUrl: config.apiBaseUrl, fetch }), status.scopes);
    return status.missingScopes ? note(`Sign-in: ${status.message}`) : fine(`Sign-in: ${status.message}`);
  } catch (error) {
    if (error instanceof LinkedInApiError && error.status === 401) {
      if (config.accessToken) return problem(`Sign-in: LinkedIn no longer accepts the access token in LINKEDIN_ACCESS_TOKEN. ${ACCESS_TOKEN_HINT}`);
      // Not to connect the account again: linkedin_login finds a stored sign-in, and says that all is done.
      return problem(
        'Sign-in: LinkedIn no longer accepts it, as when you withdrew the access you gave. Ask Claude to "show my LinkedIn profile": it then finds that out too, and opens LinkedIn\'s sign-in page.',
      );
    }
    return problem(`Sign-in: ${reason(error)}`);
  }
}

async function keychainWorks({ keychain }: Patient): Promise<Finding> {
  if (!keychain) return note('Keychain: turned off with LINKEDIN_KEYCHAIN, so your sign-in is stored without encryption, in a file only you can read.');
  try {
    // As a sign-in does, which stores nothing it can't get back.
    await keychain.remove(await keychain.store(randomBytes(32)));
    return fine(`Keychain: ${keychain.name} works, so your next sign-in is encrypted with a key it has.`);
  } catch (error) {
    const install = process.platform === 'linux' ? ' On a desktop, installing secret-tool (the package libsecret-tools or libsecret) may help; a server often has no keyring.' : '';
    return note(`Keychain: ${reason(error)} So your sign-in is stored without encryption, in a file only you can read.${install}`);
  }
}

async function foldersReadable({ config, env = process.env }: Patient): Promise<Finding> {
  const answers = await Promise.all(
    config.fileDirs.map((dir) => readdir(dir).then(() => ({ dir, how: 'readable' }), (error: unknown) => ({ dir, how: isDenied(error) ? 'denied' : 'missing' }))),
  );
  const those = (how: string) => answers.filter((answer) => answer.how === how).map(({ dir }) => dir);
  const [readable, denied, missing] = [those('readable'), those('denied'), those('missing')];
  if (denied.length > 0) return problem(`Folders: the connector may not look in ${denied.join(' or ')}. ${DENIED_HINT}`);
  // Not everyone has all of the usual ones.
  if (missing.length > 0 && env.LINKEDIN_FILE_DIRS) return problem(`Folders: there is no ${missing.join(' or ')}, which LINKEDIN_FILE_DIRS names. Correct it, or create the folder.`);
  if (readable.length === 0) return note('Folders: none to read files from. Set LINKEDIN_FILE_DIRS to one.');
  return fine(`Folders: Claude can use files in ${readable.join(', ')}.`);
}

async function exportFound({ config }: Patient): Promise<Finding> {
  const { fileDirs: localFileDirs } = config;
  const read = async (path: string) => (await readSource(path, MAX_EXPORT_BYTES, 'file', { localFileDirs })).data;
  const connections = (await searchExports(await findConnectionsExports(localFileDirs), async (file) => parseConnections(await read(file)))).found;
  const posts = (await searchExports(await findSharesExports(localFileDirs), async (file) => parseShares(await read(file)))).found;
  const get = `Request the larger archive at ${DATA_EXPORT_URL} and save the zip archive LinkedIn emails you in one of those folders`;
  if (!connections && !posts) return note(`Data export: none found, so Claude can't search your connections or find older posts. ${get}.`);
  const upTo = (day: string | undefined) => (day === undefined ? '' : `, the newest from ${day.slice(0, 10)}`);
  const found = [
    connections && `${connections.content.length.toLocaleString('en-US')} connections${upTo(latest(connections.content.map(connectedDay)))} (${connections.file})`,
    posts && `${posts.content.length.toLocaleString('en-US')} posts${upTo(latest(posts.content.map(({ publishedAt }) => publishedAt)))} (${posts.file})`,
  ].filter(Boolean);
  const message = `Data export: ${found.join('; ')}.`;
  return connections && posts ? fine(message) : note(`${message} It has no ${connections ? 'posts' : 'connections'}. ${get}, to have both.`);
}

/** Node.js takes no notice of a proxy unless it is told to, and the connector then can't reach anything. */
function proxyUsed({ env = process.env }: Patient): Finding | undefined {
  const proxy = ['HTTPS_PROXY', 'https_proxy'].find((name) => env[name]);
  if (!proxy) return undefined;
  if (env.NODE_USE_ENV_PROXY === '1') return fine(`Proxy: ${proxy} is used.`);
  return note(`Proxy: ${proxy} is set, but Node.js ignores it. If you need it to reach the internet, set NODE_USE_ENV_PROXY=1 too: ${HOMEPAGE}#behind-a-company-proxy`);
}

/** Looks at all that has to work for the connector to, without changing anything or signing in. */
export async function examine(patient: Patient): Promise<Finding[]> {
  const { updateNotice } = patient;
  const settings = settingsFound(patient);
  const findings = await Promise.all([
    settings,
    proxyUsed(patient),
    credentialsAccepted(patient),
    callbackReady(patient),
    // Without credentials, all it could say is that they are missing.
    ...(settings.result === 'fine' ? [signedIn(patient)] : []),
    keychainWorks(patient),
    foldersReadable(patient),
    exportFound(patient),
    updateNotice === undefined ? undefined : note(`Version: ${updateNotice}`),
  ]);
  return findings.filter((finding) => finding !== undefined);
}
