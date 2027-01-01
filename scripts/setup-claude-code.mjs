#!/usr/bin/env node
// Registers the connector with Claude Code and signs in to LinkedIn, in one command:
//   npx claude-linkedin-connector setup       (the npm package, which has it built)
//   npm run setup                             (a clone, which it builds first)
// Uses only Node built-ins, so it runs before `npm ci`.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(ROOT, 'dist', 'index.js');
/** The skill that teaches Claude to use the connector with fewer calls, and where Claude Code finds it in every project. */
const SKILL_SOURCE = join(ROOT, '.claude', 'skills', 'use-linkedin', 'SKILL.md');
const SKILL = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills', 'use-linkedin', 'SKILL.md');
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
/** Whether this is a clone of the repository, which has the sources to build, rather than the npm package. */
const IS_CLONE = existsSync(join(ROOT, 'src'));
/** Whether npx runs this from its cache, which it may empty: Claude Code must then start the connector with npx too. */
const IS_NPX = !IS_CLONE && /[\\/]_npx[\\/]/.test(ROOT);
/** The project a server in local scope belongs to: the clone, or for the npm package the folder it is run in. */
const PROJECT = IS_CLONE ? ROOT : process.cwd();
const DEFAULT_SCOPES = 'openid profile email w_member_social';
/**
 * The same for an app with the Community Management API, which has no other product: LinkedIn refuses the whole sign-in for one scope that it
 * doesn't grant (src/linkedin/scopes.ts).
 */
const COMMUNITY_SCOPES = 'r_basicprofile w_member_social';
const DEFAULT_REDIRECT_URI = 'http://localhost:8723/callback';
/** What --comments and the like turn on: the scopes the variables add too (src/linkedin/scopes.ts). */
const FEATURES = {
  comments: { scopes: ['w_member_social_feed'], variable: 'LINKEDIN_COMMENTS' },
  pages: { scopes: ['w_organization_social', 'w_organization_social_feed'], variable: 'LINKEDIN_PAGES' },
  'list-pages': { scopes: ['rw_organization_admin'], variable: 'LINKEDIN_LIST_PAGES' },
  statistics: { scopes: ['r_member_postAnalytics'], variable: 'LINKEDIN_STATISTICS' },
  'profile-statistics': { scopes: ['r_member_profileAnalytics'], variable: 'LINKEDIN_PROFILE_STATISTICS' },
  'read-pages': { scopes: ['r_organization_social', 'r_organization_social_feed'], variable: 'LINKEDIN_READ_PAGES' },
};
const COMMUNITY_OPTIONS = '--comments, --pages, --list-pages, --statistics, --profile-statistics and --read-pages';
const APPS = 'https://www.linkedin.com/developers/apps';
/** What needs which LinkedIn product, and what to know before applying for the Community Management API. */
const TOOLS = 'https://github.com/adamw7/claude-linkedin-connector#tools';
/** Where members request their data export, which has their connections (src/mcp/tools/connections.ts). */
const DATA_EXPORT = 'https://www.linkedin.com/mypreferences/d/download-my-data';
/** The Claude Desktop extension of the latest release. */
const MCPB = 'https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb';
/** The exit code of `login` when LinkedIn refused the Client ID or Client Secret (src/cli.ts). */
const CREDENTIALS_REFUSED = 3;
const IS_WINDOWS = process.platform === 'win32';
/** How to run this script again with options, for messages. */
const SETUP = !IS_CLONE
  ? `${IS_NPX ? 'npx ' : ''}${PACKAGE.name} setup`
  : process.env.npm_lifecycle_event
    ? 'npm run setup --'
    : 'node scripts/setup-claude-code.mjs';

const HELP = `Sets up the LinkedIn connector in Claude Code.

Usage: ${SETUP} [options]

Steps: ${IS_CLONE ? 'installs dependencies and builds dist/, ' : ''}registers the MCP server with \`claude mcp add\`,
then signs you in to LinkedIn in your browser.

Options:
  --client-id <id>         LinkedIn app Client ID (default: $LINKEDIN_CLIENT_ID, else asks)
  --client-secret <secret> LinkedIn app Client Secret (default: $LINKEDIN_CLIENT_SECRET, else asks)
  --comments               Let Claude comment on and react to posts (needs the Community Management API)
  --pages                  Let Claude act as LinkedIn Pages you administer (needs the Community Management API)
  --list-pages             Let Claude find those Pages by name and say how their posts did, who follows them and how often
                           they are visited (needs the Community Management API, whose permission for it is to manage your
                           Pages; the connector only reads)
  --statistics             Let Claude see how your posts did (needs the Community Management API)
  --profile-statistics     Let Claude see how many people follow you (needs the Community Management API)
  --read-pages             Let Claude read the posts of LinkedIn Pages you administer, and the comments and reactions they
                           get (needs the Community Management API)
  --no-comments, --no-pages, --no-list-pages, --no-statistics, --no-profile-statistics, --no-read-pages  Turn these off
                           again
  --no-ask-approval        Leave it to Claude to ask you before anything is published, edited or deleted, instead of
                           having the connector ask
  --ask-approval           Have the connector ask again, as it does by default
  --skill                  Add the use-linkedin skill, which teaches Claude to use the connector with fewer steps, to
                           ${SKILL}
                           without asking. Setup then updates it along with the connector, unless you change the file
  --no-skill               Don't add it, or remove it again
  --scopes <scopes>        LinkedIn permissions (default: $LINKEDIN_SCOPES, else "${DEFAULT_SCOPES}")
  --redirect-uri <url>     Sign-in callback, if not ${DEFAULT_REDIRECT_URI} (default: $LINKEDIN_REDIRECT_URI);
                           add it to your LinkedIn app's redirect URLs too
  --file-dirs <folders>    Comma-separated folders Claude may read images, documents, videos and Connections.csv
                           from (default: $LINKEDIN_FILE_DIRS). They replace the defaults, Downloads, Desktop, Pictures
                           and the project Claude Code runs in, so list the ones you want to keep. "" restores the
                           defaults
  --scope <user|local>     Claude Code config scope: user = every project (default), local = this ${IS_CLONE ? 'clone' : 'folder'} only
  --name <name>            MCP server name (default: linkedin)
  --yes, -y                Replace an existing server with the same name, and keep its settings, without asking
${IS_CLONE ? '  --skip-build             Use the existing dist/ instead of running npm\n' : ''}\
  --no-login               Don't sign in to LinkedIn now
  --help, -h               Show this help

The Community Management API is a LinkedIn product you have to apply for, with an app that has no other products: use
the Client ID and Client Secret of that app then. Before you apply, see ${TOOLS}

Before running it, create a LinkedIn app with ${DEFAULT_REDIRECT_URI} as a redirect URL. Without a
Client ID, setup shows how, step by step.
To change a setting later, run it again with --yes and that option, e.g. --yes --comments: the other settings,
the Client ID and Client Secret included, stay as they are.`;

class SetupError extends Error {}

/** The user chose to stop. Setup asks everything before it changes anything. */
class Cancelled extends Error {}

function step(message) {
  console.log(`\n==> ${message}`);
}

// Windows can only run npm.cmd / claude.cmd through cmd.exe, which has its own quoting rules on top of the
// usual ones; this follows cross-spawn. Executables (node.exe, a native claude.exe) are spawned directly.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function cmdArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  // Escaped once for cmd.exe /c and once more for the batch file it runs.
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

/** A program that comes with Windows, by its full path: Windows would otherwise look for one by that name in the folder setup runs in first. */
const system32 = (program) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', program);

/** Resolves a command on the PATH to the file Windows would run, e.g. C:\...\npm.cmd. Not to one in the folder setup runs in, where `where` looks first unless told so. */
function whereIs(command) {
  const result = spawnSync(system32('where.exe'), [`$PATH:${command}`], { encoding: 'utf8', windowsHide: true });
  // `where` also lists npm's extensionless shell-script shims, which Windows can't run.
  return result.stdout
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /\.(exe|cmd|bat|com)$/i.test(line));
}

function spawnArgs(command, args) {
  if (!IS_WINDOWS) return [command, args, {}];
  const file = /[\\/]/.test(command) ? command : whereIs(command);
  if (!file) return [command, args, {}]; // fails with ENOENT below
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args, {}];
  const line = [file.replace(CMD_META, '^$1'), ...args.map(cmdArgument)].join(' ');
  return [process.env.ComSpec ?? system32('cmd.exe'), ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
}

function run(command, args, /** @type {{ env?: NodeJS.ProcessEnv, quiet?: boolean }} */ { env, quiet = false } = {}) {
  const [file, fileArgs, extra] = spawnArgs(command, args);
  const result = spawnSync(file, fileArgs, {
    cwd: PROJECT,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: quiet ? 'pipe' : 'inherit',
    encoding: 'utf8',
    ...extra,
  });
  if (result.error) {
    if (/** @type {NodeJS.ErrnoException} */ (result.error).code === 'ENOENT') throw new SetupError(`\`${command}\` was not found on your PATH.`);
    throw result.error;
  }
  return result;
}

function runOrFail(command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    const output = options?.quiet ? `\n${(result.stderr || result.stdout).trim()}` : '';
    throw new SetupError(`\`${command} ${args[0]}\` failed (exit code ${result.status}).${output}`);
  }
  return result;
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Ctrl+C rejects the question, but Ctrl+D only closes the interface, leaving the question open for good.
    const closed = new Promise((_, reject) => rl.once('close', () => reject(new Cancelled())));
    return (await Promise.race([rl.question(question), closed])).trim();
  } catch {
    throw new Cancelled();
  } finally {
    rl.close();
  }
}

/** Reads a line from the terminal without echoing it. */
function askSecret(question) {
  process.stdout.write(question);
  const { stdin } = process;
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let answer = '';
    const done = (error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error);
      else resolve(answer.trim());
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done();
        if (char === '\u0003' || char === '\u0004') return done(new Cancelled());
        if (char === '\u007f' || char === '\b') answer = answer.slice(0, -1);
        else if (char >= ' ') answer += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function confirm(question) {
  return /^y(es)?$/i.test(await ask(`${question} [y/N] `));
}

/**
 * Puts `value` on the user's clipboard, best effort, and returns whether that worked. Over SSH it would be the clipboard
 * of the wrong computer.
 */
function copyToClipboard(value) {
  if (process.env.SSH_CONNECTION) return false;
  const tools =
    process.platform === 'darwin'
      ? [['pbcopy']]
      : IS_WINDOWS
        ? [[system32('clip.exe')]]
        : [...(process.env.WAYLAND_DISPLAY ? [['wl-copy']] : []), ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input'], ['clip.exe']]; // the last in WSL
  return tools.some(
    ([command, ...args]) => spawnSync(/** @type {string} */ (command), args, { input: value, stdio: ['pipe', 'ignore', 'ignore'], timeout: 3_000, windowsHide: true }).status === 0,
  );
}

/** Opens a page in the user's browser, best effort, as src/auth/open-browser.ts does, which a clone may not have built yet. */
function openPage(url) {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]] : IS_WINDOWS ? [system32('rundll32.exe'), ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  // Without a browser here, as over SSH, the user opens the link shown.
  spawn(command, args, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

/** The options that "no-" before them turns off again. */
const SWITCHES = [...Object.keys(FEATURES), 'ask-approval', 'skill'];
/** @type {(type: 'string' | 'boolean', options: string[]) => import('node:util').ParseArgsOptionsConfig} */
const typed = (type, options) => Object.fromEntries(options.map((option) => [option, { type }]));
/** @type {import('node:util').ParseArgsOptionsConfig} */
const OPTIONS = {
  ...typed('string', ['client-id', 'client-secret', 'scopes', 'redirect-uri', 'file-dirs', 'scope']),
  ...typed('boolean', [...SWITCHES, ...SWITCHES.map((option) => `no-${option}`), 'skip-build', 'no-login']),
  name: { type: 'string', default: 'linkedin' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
};

// Without `--`, `npm run setup --scope local` hands the options to npm, which keeps them as its own config
// (npm_config_*) and runs this script without them. `--yes` isn't checked: npm_config_yes may come from .npmrc.
// Nor are those that turn something off, such as --no-comments, which npm keeps under the names without the "no-".
const NPM_CONFIG_OPTIONS = Object.keys(OPTIONS).filter((option) => !['yes', 'help'].includes(option) && !(option.replace(/^no-/, '') in OPTIONS && option.startsWith('no-')));

function checkOptionsReachedSetup(env) {
  if (!IS_CLONE || !env.npm_lifecycle_event) return;
  const kept = NPM_CONFIG_OPTIONS
    // npm names --client-id `client_id`, and --no-login `login`.
    .filter((option) => env[`npm_config_${option.replace(/^no-/, '').replaceAll('-', '_')}`] !== undefined)
    // An npm scope (@org, e.g. from .npmrc) is npm's own; only a Claude Code scope was meant for setup.
    .filter((option) => option !== 'scope' || ['user', 'local', 'project'].includes(env.npm_config_scope))
    .map((option) => `--${option}`);
  if (kept.length > 0) {
    throw new SetupError(
      `npm kept ${kept.join(', ')} for itself instead of passing ${kept.length > 1 ? 'them' : 'it'} to setup. ` +
        'Put -- before the setup options: npm run setup -- <options>',
    );
  }
}

/** @returns {Record<string, any>} */
function parseOptions() {
  try {
    return parseArgs({ options: OPTIONS }).values;
  } catch (error) {
    // The first sentence names the problem; the rest is about positional arguments starting with "-".
    throw new SetupError(`${error.message.split('. ')[0]}. Run "${SETUP} --help" to see the options.`);
  }
}

/** A sign-in callback the connector can listen on, as it checks it (src/auth/loopback-login.ts), before it is registered. */
function checkRedirectUri(uri, source) {
  const url = URL.parse(uri);
  if (url?.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.port === '0') {
    throw new SetupError(`${source} must look like http://localhost:<port>/<path> (got "${uri}").`);
  }
}

/**
 * Whether the folders of --file-dirs are there: with a typo in one, the connector would find no files in it. Relative
 * ones are left alone, as they depend on the project Claude Code runs in.
 */
function checkFolders(dirs) {
  const missing = dirs
    .split(',')
    .map((dir) => dir.trim().replace(/^~(?=$|[\\/])/, () => homedir()))
    .filter((dir) => isAbsolute(dir) && !statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  if (missing.length > 0) throw new SetupError(`--file-dirs: there is no folder ${missing.join(' or ')}. Check the spelling, or create it first.`);
}

/** Whether a yes/no setting says yes, as the connector reads it (src/config.ts). */
const isOn = (setting = '') => ['true', '1', 'yes', 'on'].includes(setting.trim().toLowerCase());

/**
 * `scopes` once what needs the Community Management API was turned on, or off: that takes another app, and LinkedIn refuses what its products
 * don't grant. Left alone are those that differ from the usual ones, and when only some of it was turned off, as they may well work. `byVariable`
 * says that more of it is on by its variable, whose scopes needn't be among these.
 */
function forApp(scopes, turnedOn, byVariable) {
  const listed = scopes.split(/[\s,]+/);
  const features = Object.values(FEATURES).flatMap(({ scopes: needed }) => needed.filter((scope) => listed.includes(scope)));
  const others = listed.filter((scope) => !features.includes(scope)).join(' ');
  if (turnedOn) return others === DEFAULT_SCOPES ? [COMMUNITY_SCOPES, ...features].join(' ') : scopes;
  return features.length === 0 && !byVariable && others === COMMUNITY_SCOPES ? DEFAULT_SCOPES : scopes;
}

/** How to get the credentials setup is about to ask for, for someone who may not have a LinkedIn app yet. */
function appGuide(redirectUri, communityManagement) {
  const products = communityManagement
    ? `On the app's Products tab, request "Community Management API", and add nothing else: LinkedIn gives
     it only to an app without other products. It is enough to sign in and post, too. LinkedIn reviews the
     request first, and takes only registered organizations: see ${TOOLS}
     Until you have it, use an app with "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn", and
     run setup without ${COMMUNITY_OPTIONS}.`
    : 'On the app\'s Products tab, add "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn".';
  return `The connector needs a LinkedIn app of your own. It is free and takes about five minutes, once.

  1. Press Enter below. It opens ${APPS}
     and copies the redirect URL for step 3. Choose "Create app" there, or your app if you have one already.
     LinkedIn asks for a Page: pick one you administer, or create one (type "Company") at
     https://www.linkedin.com/company/setup/new/ first. The Page can't be changed later. You still post as
     yourself, not as the Page. It also asks for a logo: any square picture will do.
  2. ${products}
  3. On its Auth tab, add this redirect URL, exactly as written:
     ${redirectUri}
  4. Copy the Client ID and the Primary Client Secret from the Auth tab, and paste them here.

Press Ctrl+C to stop; nothing is changed until you have entered both.
`;
}

/**
 * What is wrong with a credential, if it surely is: LinkedIn only says so at the sign-in, after setup has built and
 * registered the connector, and not which value was pasted instead. Never quotes the value, which may be the secret.
 */
function credentialProblem(option, value, clientId) {
  if (option === 'client-id') {
    if (value.startsWith('WPL_')) return 'That is the Client Secret. The Client ID is the shorter code above it on the Auth tab.';
    if (/[\s@:/]/.test(value)) return 'That is not a Client ID, which is a short code of letters and digits on the Auth tab.';
  } else if (value === clientId) {
    return 'That is the Client ID again. The Client Secret is below it on the Auth tab.';
  }
  return undefined;
}

/**
 * Asks until the answer can be right. `kept` is the value Enter keeps; without one, Enter opens the page that has the
 * credentials. With `redirectUri`, the user may not have an app yet, so the first Enter also copies that URL, to add to
 * the app. Only the first, as the clipboard may hold the Client ID by the next.
 */
async function askCredential(option, /** @type {{ kept?: string, clientId?: string, redirectUri?: string }} */ { kept, clientId, redirectUri } = {}) {
  const secret = option === 'client-secret';
  const name = secret ? 'LinkedIn Client Secret' : 'LinkedIn Client ID';
  const question = `${name}${secret ? ' (stays hidden as you paste it)' : ''}${kept ? ` [Enter keeps ${secret ? 'the current one' : kept}]` : ''}: `;
  let toCopy = redirectUri;
  for (;;) {
    const answer = secret ? await askSecret(question) : await ask(question);
    if (!answer && kept) return kept;
    if (!answer) {
      openPage(APPS);
      const copied = toCopy && copyToClipboard(toCopy) ? ' The redirect URL for step 3 is on your clipboard.' : '';
      toCopy = undefined;
      console.log(`Opening ${APPS} in your browser. If nothing opens, open it yourself.${copied} Then paste the ${name} from your app's Auth tab.\n`);
      continue;
    }
    const problem = credentialProblem(option, answer, clientId);
    if (!problem) return answer;
    console.log(`${problem}\n`);
  }
}

/** What to do about a sign-in that didn't work: 'retry', 'credentials' (enter them again) or 'stop'. */
async function askAfterFailedSignIn() {
  console.log(
    '\nYou are not signed in to LinkedIn yet. Once you have fixed what went wrong:\n' +
      '  Enter  try again\n' +
      '  c      enter the Client ID and Client Secret again\n' +
      '  s      stop, and sign in later',
  );
  for (;;) {
    const answer = (await ask('Enter, c or s: ')).toLowerCase();
    if (answer === '') return 'retry';
    if (answer === 'c') return 'credentials';
    if (answer === 's') return 'stop';
  }
}

/**
 * The config scope and environment variables a server is registered with, so that changing one setting keeps the
 * others, and its whole registration in each scope (`servers`), to put back if replacing it fails. Read from Claude
 * Code's own file, as `claude mcp get` hides the Client Secret. If there is no such server, or the file can't be read,
 * setup goes on as it does the first time.
 */
function registered(name) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8'));
  } catch {
    return { scope: 'user', env: {}, servers: {} };
  }
  // A server in local scope is the one Claude Code uses here, as setup registers it for this project.
  const project = config?.projects?.[PROJECT] ?? config?.projects?.[PROJECT.replaceAll('\\', '/')];
  const servers = { user: config?.mcpServers?.[name], local: project?.mcpServers?.[name] };
  return { scope: servers.local ? 'local' : 'user', env: (servers.local ?? servers.user)?.env ?? {}, servers };
}

function register(name, server, scope) {
  runOrFail('claude', ['mcp', 'add-json', name, JSON.stringify(server), '--scope', scope], { quiet: true });
}

/**
 * Registers `server` in place of the ones in `servers`. Claude Code doesn't add a server under a name that is taken, so
 * those have to go first; if it then refuses the new one, they are put back rather than lost.
 */
function replaceServer(name, server, configScope, servers) {
  // From both scopes, so Claude Code doesn't end up with two servers of the same name.
  const removed = ['user', 'local'].filter((scope) => run('claude', ['mcp', 'remove', name, '--scope', scope], { quiet: true }).status === 0);
  try {
    register(name, server, configScope);
  } catch (error) {
    if (removed.length === 0) throw error;
    const lost = removed.filter((scope) => {
      if (!servers[scope]) return true;
      try {
        register(name, servers[scope], scope);
        return false;
      } catch {
        return true;
      }
    });
    throw new SetupError(
      `${error.message}\n` +
        (lost.length === 0
          ? `"${name}" is still registered as it was before.`
          : `"${name}" had to be removed first (${lost.join(' and ')} scope) and could not be put back, so its settings are gone, the Client Secret included. ` +
            `Once the problem is fixed, run "${SETUP}" again with the options you want and the Client ID and Client Secret from the Auth tab of ${APPS}.`),
    );
  }
}

/** Asks for the Client ID and Client Secret again and registers the server with them. Returns its new registration. */
async function correctCredentials(name, server, configScope) {
  const { LINKEDIN_CLIENT_ID: oldId, LINKEDIN_CLIENT_SECRET: oldSecret } = server.env;
  const id = await askCredential('client-id', { kept: oldId });
  const secret = await askCredential('client-secret', { kept: id === oldId ? oldSecret : undefined, clientId: id });
  const corrected = { ...server, env: { ...server.env, LINKEDIN_CLIENT_ID: id, LINKEDIN_CLIENT_SECRET: secret } };
  replaceServer(name, corrected, configScope, { [configScope]: server });
  return corrected;
}

/**
 * Signs in through the browser and returns whether that worked. In a terminal, the user can correct what went wrong and
 * try again: a Client ID or Client Secret LinkedIn refuses, for which this asks at once, or a redirect URL, with which
 * LinkedIn finds fault only on its own page, so that the sign-in waits until they press Ctrl+C.
 */
async function signIn(name, server, configScope, interactive) {
  if (interactive) {
    // Ctrl+C then ends the sign-in, a process of its own, but not setup. For good, as npm passes the signal on once more,
    // which may be after the sign-in ended; the questions get Ctrl+C as a key.
    process.on('SIGINT', () => {});
    console.log('To correct the Client ID or Client Secret, or to start over, press Ctrl+C here.\n');
  }
  for (;;) {
    const { status } = run(process.execPath, [ENTRY, 'login'], { env: server.env });
    if (status === 0) return true;
    if (!interactive) return false;
    try {
      // Trying again with the same ones would only fail again.
      const refused = status === CREDENTIALS_REFUSED;
      if (refused) console.log('\nEnter them again, or press Ctrl+C to sign in later.\n');
      const next = refused ? 'credentials' : await askAfterFailedSignIn();
      if (next === 'stop') return false;
      if (next === 'credentials') server = await correctCredentials(name, server, configScope);
    } catch (error) {
      if (error instanceof Cancelled) return false;
      throw error;
    }
  }
}

/** The last line of a skill that setup saved, by which it tells later whether anyone has changed the file. */
const skillMark = (content) =>
  `<!-- Saved by ${PACKAGE.name} setup, which updates it with the connector, unless you change it: ${createHash('sha256').update(content).digest('hex')} -->\n`;

/** The skill Claude Code has: 'none', 'ours' (as setup saved it) or 'changed' (also when someone else saved it). */
function skillState() {
  let saved;
  try {
    saved = readFileSync(SKILL, 'utf8');
  } catch (error) {
    // One that is there but can't be read is best left alone.
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'none' : 'changed';
  }
  const at = saved.lastIndexOf('<!-- Saved by ');
  return at >= 0 && saved.slice(at) === skillMark(saved.slice(0, at)) ? 'ours' : 'changed';
}

/** Whether to save the skill. In a terminal, setup asks for it the first time; without one, it takes --skill. */
async function wantsSkill(options, interactive) {
  if (options['no-skill'] || !existsSync(SKILL_SOURCE)) return false;
  if (options.skill || skillState() === 'ours') return true;
  if (!interactive || options.yes || skillState() !== 'none') return false;
  const answer = await ask(`Add a skill that teaches Claude to use LinkedIn with fewer steps, to ${SKILL}? [Y/n] `);
  return !/^n(o)?$/i.test(answer);
}

/** Saves the skill, or the version of it that comes with this connector. Best effort: the connector works without it. */
function saveSkill() {
  if (skillState() === 'changed') {
    console.log(`\nLeft the skill in ${SKILL} as it is, as it isn't the one setup saved. To get this version, delete it and run "${SETUP} --yes --skill".`);
    return;
  }
  try {
    const content = `${readFileSync(SKILL_SOURCE, 'utf8').trimEnd()}\n\n`;
    mkdirSync(dirname(SKILL), { recursive: true });
    writeFileSync(SKILL, content + skillMark(content));
    console.log(`\nSaved the use-linkedin skill to ${SKILL}.`);
  } catch (error) {
    console.log(`\nCouldn't save the use-linkedin skill, which the connector works without: ${error.message}`);
  }
}

/** Removes the skill setup saved, for --no-skill. */
function removeSkill() {
  const state = skillState();
  if (state === 'changed') console.log(`\nLeft the skill in ${SKILL}, as it isn't the one setup saved. Delete it yourself if you don't want it.`);
  if (state !== 'ours') return;
  rmSync(SKILL);
  try {
    rmdirSync(dirname(SKILL));
  } catch {
    // Something else is in the folder, which setup didn't put there.
  }
  console.log(`\nRemoved the use-linkedin skill from ${SKILL}.`);
}

/**
 * What to do first. LinkedIn takes a while to send the export, so whoever wants to search their connections had better
 * request it now, rather than learn of it once they ask Claude.
 */
function firstSteps(fileDirs) {
  return `
"Draft a LinkedIn post about ..." works too: nothing is published before you approve it.
To ask who you know at a company, or for a post you wrote before, request your data from LinkedIn first, which takes a while.
Choose the larger archive: the quick one with only the connections has no posts.
  ${DATA_EXPORT}
Save the zip archive LinkedIn emails you in ${fileDirs ? 'a folder you allowed with --file-dirs' : 'your Downloads folder'}, where Claude finds it.${
    skillState() === 'none' ? `\nTo have Claude do all this in fewer steps, add the connector's skill: ${SETUP} --yes --skill` : ''
  }`;
}

/** How Claude Code starts the connector. Through npx it is this version, so that updating is up to the user. */
function startCommand() {
  if (!IS_NPX) return { command: process.execPath, args: [ENTRY] };
  const npx = ['npx', '-y', `${PACKAGE.name}@${PACKAGE.version}`];
  // Windows can only run npx.cmd through cmd.exe.
  const [command, ...args] = IS_WINDOWS ? ['cmd', '/c', ...npx] : npx;
  return { command, args };
}

/**
 * Starts the connector once, as Claude Code will. Setup runs from what npx fetched for "@latest", or for no version at all,
 * and npx keeps this version apart from that: it would fetch it only when Claude Code first starts the connector, and Claude Code
 * gives up on a server that takes long. It also shows now, not there, when npx can't fetch it.
 */
function fetchForNpx({ command, args }) {
  // `npx -p <package>` leaves its option in the environment, where this npx would take it for its own.
  const { status, stdout, stderr } = run(command, [...args, '--version'], { env: { npm_config_package: undefined }, quiet: true });
  if (status === 0) return;
  throw new SetupError(
    `Claude Code couldn't start the connector: \`${[command, ...args].join(' ')}\` failed (exit code ${status}).\n${(stderr || stdout).trim()}\n` +
      'Nothing was changed. Once the problem is fixed, run this again.',
  );
}

function checkClaudeCode() {
  let problem = '`claude --version` failed.';
  try {
    if (run('claude', ['--version'], { quiet: true }).status === 0) return;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    problem = error.message;
  }
  throw new SetupError(
    `${problem} This sets up Claude Code: install it from https://code.claude.com/docs/en/setup, open a new terminal and run this again. ` +
      `If you use Claude Desktop, install the extension instead: download ${MCPB} and double-click it.`,
  );
}

async function main() {
  checkOptionsReachedSetup(process.env);
  const options = parseOptions();
  if (options.help) {
    console.log(HELP);
    return;
  }
  // Project scope would write the Client Secret into .mcp.json, which is meant to be committed.
  if (options.scope !== undefined && !['user', 'local'].includes(options.scope)) {
    const hint = options.scope === 'project' ? '' : ' LinkedIn permissions go in --scopes.';
    throw new SetupError(`--scope must be "user" or "local", not "${options.scope}".${hint}`);
  }
  for (const option of SWITCHES) {
    if (options[option] && options[`no-${option}`]) throw new SetupError(`Pass either --${option} or --no-${option}, not both.`);
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 24) {
    throw new SetupError(
      `Node.js 24 or later is required; you have ${process.versions.node}. ` +
        'Install the LTS release from https://nodejs.org (or run `nvm install 24` if you use nvm), then run this again.',
    );
  }
  checkClaudeCode();

  const { scope: currentScope, env: current, servers } = registered(options.name);
  const configScope = options.scope ?? currentScope;
  // Registered with the server, not only used to sign in now: its own sign-ins would otherwise listen on the default
  // port, and it wouldn't read files from the folders given here. Checked before asking for anything.
  const redirectUri = (options['redirect-uri'] ?? (process.env.LINKEDIN_REDIRECT_URI || current.LINKEDIN_REDIRECT_URI))?.trim();
  if (redirectUri) checkRedirectUri(redirectUri, options['redirect-uri'] === undefined ? 'LINKEDIN_REDIRECT_URI' : '--redirect-uri');
  if (options['file-dirs']) checkFolders(options['file-dirs']);
  const fileDirs = (options['file-dirs'] ?? (process.env.LINKEDIN_FILE_DIRS || current.LINKEDIN_FILE_DIRS))?.trim();

  const interactive = Boolean(process.stdin.isTTY);
  const exists = run('claude', ['mcp', 'get', options.name], { quiet: true }).status === 0;
  if (exists && !options.yes) {
    if (!interactive) {
      throw new SetupError(`"${options.name}" already exists. Run "${SETUP} --yes" to replace it, or pick another name with --name.`);
    }
    if (!(await confirm(`A server named "${options.name}" already exists. Replace it?`))) {
      throw new Cancelled(`To set up a second server next to "${options.name}", pick another name with --name.`);
    }
  }

  /** `kept` is the value registered now: --yes takes it without asking, and otherwise Enter does. */
  const value = async (option, envName, context) => {
    const { kept, clientId } = context;
    const given = options[option] ?? process.env[envName];
    if (given) {
      const problem = credentialProblem(option, given.trim(), clientId);
      if (problem) throw new SetupError(`${options[option] === undefined ? envName : `--${option}`}: ${problem}`);
      return given;
    }
    if (kept && (options.yes || !interactive)) return kept;
    if (!interactive) throw new SetupError(`Pass --${option} or set ${envName}.`);
    return askCredential(option, context);
  };
  const callback = redirectUri || DEFAULT_REDIRECT_URI;
  const knownId = options['client-id'] || process.env.LINKEDIN_CLIENT_ID || current.LINKEDIN_CLIENT_ID;
  console.log(
    interactive && !knownId
      ? appGuide(callback, Object.keys(FEATURES).some((feature) => options[feature]))
      : `LinkedIn app credentials are on the Auth tab of ${APPS}`,
  );
  const clientId = await value('client-id', 'LINKEDIN_CLIENT_ID', { kept: current.LINKEDIN_CLIENT_ID, redirectUri: callback });
  // The secret belongs to the app: another app's Client ID needs its own.
  const currentSecret = clientId === current.LINKEDIN_CLIENT_ID ? current.LINKEDIN_CLIENT_SECRET : undefined;
  const clientSecret = await value('client-secret', 'LINKEDIN_CLIENT_SECRET', { kept: currentSecret, clientId });
  const skill = await wantsSkill(options, interactive);
  // Settings without an option, such as LINKEDIN_API_VERSION or a proxy, are kept as well.
  const { LINKEDIN_REDIRECT_URI: _redirectUri, LINKEDIN_FILE_DIRS: _fileDirs, ...kept } = current;
  if (options['ask-approval']) delete kept.LINKEDIN_ASK_APPROVAL;
  // Blank ones mean the defaults, as they do for the connector.
  const chosen = (options.scopes ?? (process.env.LINKEDIN_SCOPES || current.LINKEDIN_SCOPES || '')).trim();
  // Someone who registered the server by hand may have turned these on by their variables, to which the connector adds the scopes by itself.
  const byVariable = Object.entries(FEATURES).some(([feature, { variable }]) => !options[`no-${feature}`] && isOn(kept[variable]));
  let scopes = chosen || (byVariable ? COMMUNITY_SCOPES : DEFAULT_SCOPES);
  for (const [feature, { scopes: needed, variable }] of Object.entries(FEATURES)) {
    const listed = scopes.split(/[\s,]+/);
    if (options[feature]) scopes = [scopes, ...needed.filter((scope) => !listed.includes(scope))].join(' ');
    if (options[`no-${feature}`]) {
      delete kept[variable];
      if (needed.some((scope) => listed.includes(scope))) scopes = listed.filter((scope) => !needed.includes(scope)).join(' ');
    }
  }
  const turned = (prefix) => Object.keys(FEATURES).some((feature) => options[`${prefix}${feature}`]);
  // Those given as an option are exactly what the user wants.
  if ((turned('') || turned('no-')) && (options.scopes === undefined || chosen === '')) scopes = forApp(scopes, turned(''), byVariable);
  const env = {
    ...kept,
    LINKEDIN_CLIENT_ID: clientId,
    LINKEDIN_CLIENT_SECRET: clientSecret,
    LINKEDIN_SCOPES: scopes,
    ...(redirectUri ? { LINKEDIN_REDIRECT_URI: redirectUri } : {}),
    ...(fileDirs ? { LINKEDIN_FILE_DIRS: fileDirs } : {}),
    ...(options['no-ask-approval'] ? { LINKEDIN_ASK_APPROVAL: 'false' } : {}),
  };

  if (!IS_CLONE) {
    // The npm package comes built.
  } else if (options['skip-build']) {
    if (!existsSync(ENTRY)) throw new SetupError(`${ENTRY} doesn't exist; run without --skip-build.`);
  } else if (existsSync(join(ROOT, 'node_modules'))) {
    step('Building');
    runOrFail('npm', ['run', 'build']);
  } else {
    step('Installing dependencies and building');
    runOrFail('npm', ['ci']);
  }

  const start = startCommand();
  if (IS_NPX) {
    step('Fetching the connector for Claude Code');
    fetchForNpx(start);
  }

  step(`Registering "${options.name}" with Claude Code (${configScope} scope)`);
  const server = { type: 'stdio', ...start, env };
  if (exists) replaceServer(options.name, server, configScope, servers);
  else register(options.name, server, configScope);
  console.log(`Added. \`claude mcp get ${options.name}\` shows it.`);
  if (skill) saveSkill();
  else if (options['no-skill']) removeSkill();

  if (options['no-login']) {
    console.log(`\nDone. In Claude Code, ask Claude to "connect my LinkedIn account" to sign in.${exists ? '' : firstSteps(fileDirs)}`);
    return;
  }
  step('Signing in to LinkedIn');
  const status = run(process.execPath, [ENTRY, 'status'], { env, quiet: true });
  const signedIn = status.status === 0;
  if (signedIn) {
    // As whom, on the first line: another account may still be signed in here than the one they expect.
    console.log(`Already done: ${status.stdout.split('\n')[0]}`);
  } else if (!(await signIn(options.name, server, configScope, interactive))) {
    throw new SetupError(
      `Signing in to LinkedIn failed (see above). "${options.name}" is registered with Claude Code: once the problem is fixed, ` +
        `ask Claude to "connect my LinkedIn account", or run "${SETUP}" again to change a setting (Enter keeps the current one; ` +
        '--no-comments, --no-pages, --no-list-pages, --no-statistics, --no-profile-statistics and --no-read-pages turn those off).',
    );
  }
  // Not to someone who only updates the connector or changes a setting.
  const next = exists && signedIn ? '' : firstSteps(fileDirs);
  console.log(`\nDone. Start \`claude\` (if it is open, restart it) and ask it to, for example, "show my LinkedIn profile".${next}`);
}

main().catch((error) => {
  process.exitCode = 1;
  if (error instanceof Cancelled) {
    console.error(`\nCancelled: nothing was changed.${error.message ? ` ${error.message}` : ''}`);
    return;
  }
  console.error(`\nSetup failed: ${error instanceof SetupError ? error.message : (error?.stack ?? error)}`);
});
