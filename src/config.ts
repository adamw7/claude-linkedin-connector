import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { defaultTokenFile } from './auth/token-store.js';
import { ConfigError } from './errors.js';
import { LINKEDIN_API_BASE } from './linkedin/client.js';
import { checkClientId, LINKEDIN_OAUTH_BASE, parseScopes } from './linkedin/oauth.js';
import { COMMUNITY_SCOPES, DEFAULT_SCOPES, FEATURES } from './linkedin/scopes.js';
import { isValidApiVersion } from './linkedin/versions.js';
import { isLoopbackHostname, isSecureUrl } from './net/loopback.js';
import { expandHome, isInside, isNetworkPath } from './paths.js';
import { USER_FOLDERS, userFolders, type UserFolders } from './user-folders.js';

const DEFAULT_LOCAL_REDIRECT_URI = 'http://localhost:8723/callback';
/** Where Claude (web, desktop and mobile) receives OAuth redirects for remote connectors. */
export const CLAUDE_REDIRECT_URIS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

export interface CommonConfig {
  clientId: string | undefined;
  clientSecret: string | undefined;
  scopes: string[];
  apiVersion: string | undefined;
  apiBaseUrl: string;
  oauthBaseUrl: string;
  /** Whether to have the user approve what is published, changed or deleted in Claude's app, when it can ask them. */
  askApproval: boolean;
  /** The language to ask that in, instead of the one the user has LinkedIn in. */
  language: string | undefined;
}

export interface LocalConfig extends CommonConfig {
  redirectUri: string;
  tokenFile: string;
  /** Whether to encrypt the token with a key the system's keychain has, where there is one. */
  keychain: boolean;
  /** Posts published through the connector, next to the token file. */
  postHistoryFile: string;
  /** Posts saved for later, in the same folder. */
  draftsFile: string;
  /** The statistics LinkedIn gave in the past hour, in the same folder. */
  statisticsFile: string;
  /** Whether to look once a day whether a newer version is out, and where to remember that. */
  checkUpdates: boolean;
  updateFile: string;
  /** A pre-issued token that bypasses the sign-in flow entirely. */
  accessToken: string | undefined;
  /** Folders tools may read local images, documents and connection exports from. */
  fileDirs: string[];
}

export interface RemoteConfig extends CommonConfig {
  clientId: string;
  clientSecret: string;
  /** Public origin of the server; the MCP endpoint is `<publicUrl>/mcp`. */
  publicUrl: URL;
  host: string;
  port: number;
  /** Signs and encrypts OAuth artifacts. */
  secret: string;
  /** The secret used before `secret`; still opens tokens and client IDs issued with it, during a rotation. */
  previousSecret: string | undefined;
  /** Entries: exact URIs, `https://host/prefix*`, `loopback`, or `*`. */
  allowedRedirectUris: string[];
  /** LinkedIn member IDs or emails allowed to connect (lowercase); `*` allows anyone. */
  allowedMembers: string[];
  /** Host header values to accept; undefined disables the check. */
  allowedHosts: string[] | undefined;
  /** Express `trust proxy` setting, so client IPs are read from X-Forwarded-For behind a proxy. */
  trustProxy: boolean | number | string;
  /** Requests per minute per client IP to the OAuth endpoints; 0 disables. */
  oauthRateLimit: number;
  /** Requests per minute per connected account to /mcp; 0 disables. */
  mcpRateLimit: number;
  /** How long to wait for in-flight requests on shutdown, in milliseconds. */
  shutdownTimeoutMs: number;
  /** How long idle keep-alive connections stay open, in milliseconds; above a load balancer's idle timeout. */
  keepAliveTimeoutMs: number;
  /** How much media all requests together may hold in memory; more wait their turn. */
  mediaMemoryBytes: number;
}

type Env = NodeJS.ProcessEnv;

function value(env: Env, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

/** A secret from NAME, or from the file NAME_FILE names, as Docker and Kubernetes secrets are mounted. */
function secretValue(env: Env, name: string): string | undefined {
  const path = value(env, `${name}_FILE`);
  if (path === undefined) return value(env, name);
  const file = expandHome(path);
  if (value(env, name) !== undefined) throw new ConfigError(`Set either ${name} or ${name}_FILE, not both.`);
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8').trim();
  } catch (error) {
    throw new ConfigError(`${name}_FILE: cannot read ${file} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`);
  }
  if (!contents) throw new ConfigError(`${name}_FILE: ${file} is empty.`);
  return contents;
}

function list(env: Env, name: string): string[] | undefined {
  const raw = value(env, name);
  return raw === undefined ? undefined : raw.split(',').map((item) => item.trim()).filter(Boolean);
}

/** What a yes/no setting says, or undefined when it is neither. */
function yesOrNo(raw: string): boolean | undefined {
  const word = raw.toLowerCase();
  if (['false', '0', 'no', 'off'].includes(word)) return false;
  if (['true', '1', 'yes', 'on'].includes(word)) return true;
  return undefined;
}

/** A yes/no setting; the Claude Desktop extension passes its checkboxes as "true" or "false". */
function flag(env: Env, name: string, fallback = false): boolean {
  const raw = value(env, name);
  if (raw === undefined) return fallback;
  const answer = yesOrNo(raw);
  if (answer === undefined) throw new ConfigError(`${name} must be true or false, got "${raw}".`);
  return answer;
}

/** Where LinkedIn is, or a stand-in for tests. Tokens and the client secret go there, so only encrypted, except on this computer. */
function baseUrl(env: Env, name: string, fallback: string): string {
  const raw = value(env, name);
  if (raw === undefined) return fallback;
  const url = URL.parse(raw);
  if (!url || !isSecureUrl(url) || url.search || url.hash) {
    throw new ConfigError(`${name} must be an https address (plain http is only allowed for localhost), got "${raw}".`);
  }
  return raw;
}

function common(env: Env): CommonConfig {
  const apiVersion = value(env, 'LINKEDIN_API_VERSION');
  if (apiVersion !== undefined && !isValidApiVersion(apiVersion)) {
    throw new ConfigError(`LINKEDIN_API_VERSION must look like YYYYMM (e.g. 202609), got "${apiVersion}".`);
  }
  const listed = parseScopes(value(env, 'LINKEDIN_SCOPES'));
  // Yes/no switches for the features of LinkedIn's Community Management API, so nobody has to know the scope names.
  const features = FEATURES.filter(({ variable }) => flag(env, variable)).map(({ scope }) => scope);
  const scopes = new Set([...(listed.length > 0 ? listed : features.length > 0 ? COMMUNITY_SCOPES : DEFAULT_SCOPES), ...features]);
  return {
    clientId: value(env, 'LINKEDIN_CLIENT_ID'),
    clientSecret: secretValue(env, 'LINKEDIN_CLIENT_SECRET'),
    scopes: [...scopes],
    apiVersion,
    apiBaseUrl: baseUrl(env, 'LINKEDIN_API_BASE_URL', LINKEDIN_API_BASE),
    oauthBaseUrl: baseUrl(env, 'LINKEDIN_OAUTH_BASE_URL', LINKEDIN_OAUTH_BASE),
    askApproval: flag(env, 'LINKEDIN_ASK_APPROVAL', true),
    language: value(env, 'LINKEDIN_LANGUAGE'),
  };
}

function count(env: Env, name: string, fallback: number, min = 0): number {
  const raw = value(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new ConfigError(`${name} must be a whole number${min > 0 ? ` of at least ${min}` : ''}, got "${raw}".`);
  }
  return parsed;
}

const SECRET_HINT = 'at least 32 characters (try: openssl rand -base64 32)';

function serverSecret(env: Env, name: string): string | undefined {
  const secret = secretValue(env, name);
  if (secret !== undefined && secret.length < 32) throw new ConfigError(`${name} must be ${SECRET_HINT}.`);
  return secret;
}

/** A hop count, which 0 and 1 are here, yes or no, or the subnets Express accepts (e.g. `loopback, 10.0.0.0/8`). */
function trustProxy(raw: string | undefined): boolean | number | string {
  if (raw === undefined) return false;
  return /^\d+$/.test(raw) ? Number(raw) : (yesOrNo(raw) ?? raw);
}

/** Which redirect URIs clients may register. A prefix must reach into the path: `https://host*` would also allow `https://host.evil.example`. */
function redirectUris(env: Env): string[] | undefined {
  const entries = list(env, 'OAUTH_ALLOWED_REDIRECT_URIS');
  const open = entries?.find((entry) => entry !== '*' && entry.endsWith('*') && !/^https?:\/\/[^/?#]+\//i.test(entry));
  if (open !== undefined) {
    throw new ConfigError(`OAUTH_ALLOWED_REDIRECT_URIS: "${open}" would also allow other hosts. End the host with a slash, as in https://host/*.`);
  }
  return entries;
}

/**
 * The folders local files may come from unless LINKEDIN_FILE_DIRS says otherwise: where downloads (such as
 * LinkedIn's data export), screenshots and photos usually land, plus the working directory (Claude Code
 * starts the server in the project), unless that contains the home directory (Claude Desktop starts it in /).
 * On Windows, OneDrive's folder backup (on by default on many PCs) moves Desktop and Pictures into OneDrive.
 * `folders` are where the system says they are, as many have other names in other languages. The usual ones count as
 * well if they are there; the home folder itself never does, which is what Linux calls a folder that was turned off.
 */
export function defaultFileDirs(
  cwd: string = process.cwd(),
  home: string = homedir(),
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  folders: UserFolders = userFolders(home, env, platform),
): string[] {
  const dirs = USER_FOLDERS.flatMap((name) => {
    const usual = join(home, name);
    const actual = folders[name];
    if (actual === undefined || isInside(actual, home) || isNetworkPath(actual, platform)) return [usual];
    return existsSync(usual) ? [actual, usual] : [actual];
  });
  if (platform === 'win32') {
    const oneDrives = new Set([env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].filter((dir): dir is string => !!dir));
    for (const oneDrive of oneDrives) dirs.push(join(oneDrive, 'Desktop'), join(oneDrive, 'Pictures'));
  }
  return [...new Set(isInside(cwd, home) ? dirs : [...dirs, cwd])];
}

export function loadLocalConfig(env: Env = process.env, cwd: string = process.cwd()): LocalConfig {
  const tokenFile = expandHome(value(env, 'LINKEDIN_TOKEN_FILE') ?? defaultTokenFile(env));
  return {
    ...common(env),
    redirectUri: value(env, 'LINKEDIN_REDIRECT_URI') ?? DEFAULT_LOCAL_REDIRECT_URI,
    tokenFile,
    keychain: flag(env, 'LINKEDIN_KEYCHAIN', true),
    postHistoryFile: join(dirname(tokenFile), 'posts.json'),
    draftsFile: join(dirname(tokenFile), 'drafts.json'),
    statisticsFile: join(dirname(tokenFile), 'statistics.json'),
    checkUpdates: flag(env, 'LINKEDIN_CHECK_UPDATES', true),
    updateFile: join(dirname(tokenFile), 'update.json'),
    accessToken: value(env, 'LINKEDIN_ACCESS_TOKEN'),
    fileDirs: list(env, 'LINKEDIN_FILE_DIRS')?.map((dir) => resolve(cwd, expandHome(dir))) ?? defaultFileDirs(cwd, homedir(), env),
  };
}

/** The server's public address, if it is given: an https origin, or any on this computer. */
function publicOrigin(raw: string | undefined): URL | undefined {
  if (raw === undefined) return undefined;
  const url = URL.parse(raw);
  if (!url) throw new ConfigError(`PUBLIC_URL "${raw}" is not a valid URL.`);
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new ConfigError('PUBLIC_URL must be an origin without a path, e.g. https://linkedin-mcp.example.com');
  }
  if (!isSecureUrl(url)) {
    throw new ConfigError('PUBLIC_URL must use https (plain http is only allowed for localhost testing).');
  }
  return url;
}

export function loadRemoteConfig(env: Env = process.env, warn: (message: string) => void = () => {}): RemoteConfig {
  const base = common(env);
  const publicUrl = publicOrigin(value(env, 'PUBLIC_URL'));
  const loopback = publicUrl !== undefined && isLoopbackHostname(publicUrl.hostname);

  const port = Number(value(env, 'PORT') ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`PORT "${env.PORT}" is not a valid port.`);

  let secret = serverSecret(env, 'SERVER_SECRET');
  const previousSecret = serverSecret(env, 'SERVER_SECRET_PREVIOUS');
  // A public server must say who may use it; local testing defaults to anyone.
  const allowedMembers = list(env, 'LINKEDIN_ALLOWED_MEMBERS') ?? (loopback ? ['*'] : []);

  // All at once: whoever deploys the server would otherwise learn of the next one only from another failed start.
  const required = { LINKEDIN_CLIENT_ID: base.clientId, LINKEDIN_CLIENT_SECRET: base.clientSecret, PUBLIC_URL: publicUrl };
  const unset = Object.entries(required).filter(([, setting]) => !setting).map(([name]) => name);
  const missing = unset.length > 0 ? [`Missing required environment variables: ${unset.join(', ')}.`] : [];
  // A random secret differs per restart and per replica, so a public server would keep disconnecting everyone.
  if (secret === undefined && !loopback) {
    missing.push(`SERVER_SECRET is required unless PUBLIC_URL is localhost: set it to ${SECRET_HINT} and keep it across restarts.`);
  }
  if (allowedMembers.length === 0) {
    missing.push(
      'LINKEDIN_ALLOWED_MEMBERS is required unless PUBLIC_URL is localhost: list the LinkedIn emails or member IDs allowed to connect, or set it to * to allow anyone.',
    );
  }
  if (missing.length > 0) throw new ConfigError(missing.join('\n'));
  checkClientId(base.clientId);
  if (!base.scopes.includes('email') && allowedMembers.some((member) => member.includes('@'))) {
    warn(
      'LINKEDIN_ALLOWED_MEMBERS has email addresses, but without the "email" scope, which an app with the Community Management API can\'t have, LinkedIn doesn\'t tell those. ' +
        'List LinkedIn member IDs instead: someone who is not on the list is told theirs when they try to connect.',
    );
  }
  if (secret === undefined) {
    secret = randomBytes(32).toString('base64url');
    warn('SERVER_SECRET is not set; using a random one. Connections will stop working when the server restarts.');
  }

  return {
    ...base,
    clientId: base.clientId!,
    clientSecret: base.clientSecret!,
    publicUrl: publicUrl!,
    host: value(env, 'HOST') ?? '127.0.0.1',
    port,
    secret,
    previousSecret,
    allowedRedirectUris: redirectUris(env) ?? [...CLAUDE_REDIRECT_URIS, 'loopback'],
    allowedMembers: allowedMembers.map((member) => member.toLowerCase()),
    allowedHosts: list(env, 'ALLOWED_HOSTS'),
    trustProxy: trustProxy(value(env, 'TRUST_PROXY')),
    oauthRateLimit: count(env, 'RATE_LIMIT_OAUTH', 60),
    mcpRateLimit: count(env, 'RATE_LIMIT_MCP', 120),
    shutdownTimeoutMs: count(env, 'SHUTDOWN_TIMEOUT', 8) * 1000,
    keepAliveTimeoutMs: count(env, 'KEEP_ALIVE_TIMEOUT', 65, 1) * 1000,
    mediaMemoryBytes: count(env, 'MEDIA_MEMORY', 100, 1) * 1024 * 1024,
  };
}
