#!/usr/bin/env node
// Runs the built connector against the real LinkedIn API, which the tests and smoke tests never reach (they use a
// fake LinkedIn): LinkedIn's error responses, the API version the connector sends and its fallback when LinkedIn has
// retired it, uploads and their processing, publishing, editing and deleting posts through the MCP tools, and the
// remote server's sign-in. Without options it changes nothing on LinkedIn; see HELP below for the options that do.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { oauthProvider } from '../test/helpers/oauth-provider.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(ROOT, 'dist', 'index.js');
const HELP = `Runs the built connector against the real LinkedIn API.

Usage: npm run build && node scripts/live-test.mjs [options]

Without options it changes nothing on LinkedIn. It signs in with LINKEDIN_ACCESS_TOKEN (a token from the OAuth 2.0
tools of your app in the LinkedIn developer portal) or the token \`claude-linkedin-connector login\` stored; without
either, only the checks that need no sign-in run.

Options:
  --login      sign in through the browser first (needs LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET); the token is
               kept in a temporary folder, apart from yours
  --statistics  also read the statistics of your posts (needs the Community Management API)
  --profile-statistics  also read how many people follow you (needs the Community Management API)
  --list-pages  also list the Pages you have a role on, and read the statistics, followers and visits of those you are super admin
               of (needs the Community Management API)
  --read-pages <id>  also read the posts of the Page with this organization ID, and the comments and reactions they got (needs the
               Community Management API, and that you are the Page's super admin); with --list-pages, also how its last video did
  --upload     also upload an image and a document without posting them, which nobody sees
  --publish    also publish test posts visible to your connections (text, images, a document, a link, a poll), edit
               and delete them
  --comments   with --publish: comment on and react to a test post, and turn its comments off and on (needs the
               Community Management API)
  --page <id>  with --publish: also post as the Page with this organization ID (needs the Community Management API)
  --video <file>  with --publish: also post this MP4, with captions and a thumbnail
  --repost <post> with --publish: also repost this public post (its URN or embed code)
  --tag <tag>  with --publish: also tag a company, written as "@[Page name](<organization ID>)"; it is notified
  --keep       with --publish: leave the test posts on LinkedIn to see how they came out; delete them yourself
  --remote     also connect to the remote server (\`http\`) the way Claude does, through its consent screen and
               LinkedIn's, in your browser (needs LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET and
               http://localhost:3000/oauth/callback, or PORT's, among your app's redirect URLs)

Behind a proxy, set NODE_USE_ENV_PROXY=1 so that Node sends its requests through HTTPS_PROXY.`;

let options;
try {
  const typed = (type, names) => names.map((name) => [name, { type }]);
  const flags = typed('boolean', ['login', 'upload', 'statistics', 'profile-statistics', 'list-pages', 'publish', 'comments', 'keep', 'remote']);
  const values = typed('string', ['read-pages', 'page', 'video', 'repost', 'tag']);
  ({ values: options } = parseArgs({ options: { ...Object.fromEntries([...flags, ...values]), help: { type: 'boolean', short: 'h' } } }));
} catch (error) {
  console.error(`${error.message}\n\n${HELP}`);
  process.exit(2);
}
if (options.help) {
  console.log(HELP);
  process.exit(0);
}
if ((options.comments || options.page || options.video || options.repost || options.tag || options.keep) && !options.publish) {
  console.error('--comments, --page, --video, --repost, --tag and --keep are about test posts: add --publish.');
  process.exit(2);
}
if (!existsSync(ENTRY)) {
  console.error(`${ENTRY} doesn't exist: run npm run build first.`);
  process.exit(2);
}

// The connector's own code, so that what runs here is what users run.
const { openBrowser } = await import('../dist/auth/open-browser.js');
const { systemKeychain } = await import('../dist/auth/keychain.js');
const { TokenStore, defaultTokenFile } = await import('../dist/auth/token-store.js');
const { LinkedInApiError, LinkedInOAuthError } = await import('../dist/errors.js');
const { LinkedInClient } = await import('../dist/linkedin/client.js');
const { checkCredentials, exchangeAuthorizationCode, LINKEDIN_OAUTH_BASE } = await import('../dist/linkedin/oauth.js');
const { LINKEDIN_API_BASE } = await import('../dist/linkedin/rest.js');
const { ApiVersion, apiVersionAge, DEFAULT_API_VERSION } = await import('../dist/linkedin/versions.js');
const { describeError } = await import('../dist/mcp/errors.js');
const { requireModernTls } = await import('../dist/net/tls.js');

requireModernTls();
const apiBase = process.env.LINKEDIN_API_BASE_URL || LINKEDIN_API_BASE;
const oauthBase = process.env.LINKEDIN_OAUTH_BASE_URL || LINKEDIN_OAUTH_BASE;
/** A LinkedIn-Version that doesn't exist yet. */
const FUTURE_VERSION = `${new Date().getUTCFullYear() + 2}01`;
/** LinkedIn supports a version for a year at least: this leaves about three months to test the connector with a newer one. */
const MAX_VERSION_AGE = 9;
const INVALID_TOKEN = 'live-test-invalid-token';
/** Until after the next weekly run, by when a new one has to be there. LinkedIn's last 60 days. */
const TOKEN_HAS_TO_LAST_MS = 8 * 24 * 60 * 60 * 1000;
const work = mkdtempSync(join(tmpdir(), 'linkedin-live-'));
/**
 * The connector's environment: the test's token and post history (posts.json, next to it) stay apart from yours.
 * @type {Record<string, any>}
 */
const connectorEnv = {
  ...process.env,
  LINKEDIN_TOKEN_FILE: join(work, 'token.json'),
  LINKEDIN_FILE_DIRS: work,
  // The folder goes at the end, which would leave the key behind.
  LINKEDIN_KEYCHAIN: 'false',
  LINKEDIN_CHECK_UPDATES: 'false',
  // Whoever passes the options that publish has approved it.
  LINKEDIN_ASK_APPROVAL: 'false',
};
delete connectorEnv.LINKEDIN_ACCESS_TOKEN;
const FEATURES = { comments: 'COMMENTS', page: 'PAGES', statistics: 'STATISTICS', 'profile-statistics': 'PROFILE_STATISTICS', 'list-pages': 'LIST_PAGES', 'read-pages': 'READ_PAGES' };
for (const [option, name] of Object.entries(FEATURES)) if (options[option]) connectorEnv[`LINKEDIN_${name}`] = 'true';

// ------------------------------------------------------------------ results

const results = [];
class Failure extends Error {}
class Skipped extends Error {}
let notes = [];
const note = (text) => notes.push(text);
const skip = (reason) => {
  throw new Skipped(reason);
};
function check(ok, message, detail) {
  if (!ok) throw new Failure(detail === undefined ? message : `${message}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

async function step(name, run) {
  notes = [];
  let outcome = 'PASS';
  let detail;
  try {
    await run();
  } catch (error) {
    outcome = error instanceof Skipped ? 'SKIP' : 'FAIL';
    detail = error instanceof Failure || error instanceof Skipped ? error.message : explain(error);
  }
  results.push(outcome);
  console.log(`${outcome}  ${name}`);
  for (const line of [...(detail ? [detail] : []), ...notes]) console.log(`      ${line.replace(/\n/g, '\n      ')}`);
}

// ------------------------------------------------------------------ helpers

/**
 * An unexpected error: a network failure's reasons (fetch only says "fetch failed", and a proxy's refusal comes two
 * causes down, under "Request was cancelled."), otherwise its stack.
 */
function explain(error) {
  if (error instanceof TypeError && error.message === 'fetch failed' && error.cause) {
    const reasons = [];
    for (let cause = /** @type {any} */ (error.cause); cause && reasons.length < 5; cause = cause.cause) {
      reasons.push([typeof cause.code === 'string' ? cause.code : undefined, cause.message].filter(Boolean).join(' '));
    }
    return `Could not reach LinkedIn: ${reasons.join(' <- ')}`;
  }
  return error?.stack ?? String(error);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** What LinkedIn answered, in one line, for the report. */
async function summarize(response) {
  const text = (await response.text()).replace(/\s+/g, ' ').trim();
  return `HTTP ${response.status}${text ? ` ${text.slice(0, 200)}` : ''}`;
}
function versioned(path, version, token) {
  return fetch(apiBase + path, { headers: { Authorization: `Bearer ${token}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0' } });
}

/** The built connector over stdio, as Claude runs it. */
async function connect(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: 'ignore' });
  const client = new Client({ name: 'live-test', version: '1.0.0' });
  await client.connect(transport);
  /** @returns {Promise<{ structuredContent?: any, text: string, isError?: boolean }>} */
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    const text = (result.content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
    return { ...result, text };
  };
  return {
    close: () => client.close(),
    call,
    /**
     * Calls a tool that has to work, and returns its structured result; `failure` is what to report otherwise.
     * @returns {Promise<any>}
     */
    async use(name, args, failure = `${name} failed`) {
      const result = await call(name, args);
      check(!result.isError, failure, result.text);
      return result.structuredContent;
    },
  };
}

/** A solid-colour PNG, made here so the test needs no image files. */
function png(width, height, rgb) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width * 3 }, (_, i) => rgb[i % 3]))]);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

/** A PDF with one line of text on each page. */
function pdf(pages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, text] of pages.entries()) {
    const stream = `BT /F1 32 Tf 60 180 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 720 405] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ------------------------------------------------------------------ the checks

async function main() {
  console.log(`Live test of ${ENTRY} against ${apiBase} (API version ${DEFAULT_API_VERSION})`);
  if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
    console.log('Note: HTTPS_PROXY is set but NODE_USE_ENV_PROXY is not, so Node connects directly. Set NODE_USE_ENV_PROXY=1 to use the proxy.');
  }
  console.log('');

  // ---------------------------------------------------------------- no sign-in needed

  const unknownApp = { clientId: 'live-test-unknown-app', clientSecret: 'not-a-secret', scopes: ['openid'], oauthBaseUrl: oauthBase };

  await step("LinkedIn's token endpoint refuses made-up app credentials in the format the connector reads", async () => {
    const form = { grant_type: 'authorization_code', code: 'not-a-code', redirect_uri: 'http://localhost:8723/callback', client_id: unknownApp.clientId, client_secret: unknownApp.clientSecret };
    note(`POST /oauth/v2/accessToken: ${await summarize(await fetch(`${oauthBase}/oauth/v2/accessToken`, { method: 'POST', body: new URLSearchParams(form) }))}`);
    const error = await exchangeAuthorizationCode(unknownApp, 'not-a-code', 'http://localhost:8723/callback').then(() => undefined, (cause) => cause);
    check(error instanceof LinkedInOAuthError, 'it did not answer with an OAuth error', error?.message ?? 'it issued a token');
    check(!error.error.startsWith('http_'), 'its answer has no "error" field', error.message);
    note(`The connector says: ${describeError(error, 'local')}`);
  });

  await step('LinkedIn refuses a made-up Client ID before the user is sent to sign in', async () => {
    const error = await checkCredentials(unknownApp).catch((cause) => cause);
    check(error instanceof LinkedInOAuthError, 'the check found nothing wrong with it, so users only learn on LinkedIn\'s page', error?.message);
    note(`The connector says: ${describeError(error, 'local')}`);
  });

  await step('A token LinkedIn rejects gets the "expired or been revoked" message', async () => {
    note(`GET /v2/userinfo with an invalid token: ${await summarize(await fetch(`${apiBase}/v2/userinfo`, { headers: { Authorization: `Bearer ${INVALID_TOKEN}` } }))}`);
    const connector = await connect({ ...connectorEnv, LINKEDIN_ACCESS_TOKEN: INVALID_TOKEN });
    try {
      const result = await connector.call('linkedin_get_profile');
      const expected = 'LinkedIn rejected the access token in LINKEDIN_ACCESS_TOKEN (it has expired or been revoked).';
      check(result.isError === true && result.text.startsWith(expected), 'unexpected answer', result.text);
    } finally {
      await connector.close();
    }
  });

  await step(`LinkedIn answers a LinkedIn-Version it doesn't have with 426, before looking at the token`, async () => {
    const future = await versioned('/rest/posts?q=author&author=urn%3Ali%3Aperson%3Ax&count=1', FUTURE_VERSION, INVALID_TOKEN);
    const current = await versioned('/rest/posts?q=author&author=urn%3Ali%3Aperson%3Ax&count=1', DEFAULT_API_VERSION, INVALID_TOKEN);
    const futureStatus = future.status;
    note(`Version ${FUTURE_VERSION}: ${await summarize(future)}`);
    note(`Version ${DEFAULT_API_VERSION}: ${await summarize(current)}`);
    if (futureStatus !== 426) skip('LinkedIn checks the token first, so this needs a sign-in (see the version checks below).');
    check(current.status !== 426, `LinkedIn no longer accepts ${DEFAULT_API_VERSION}, the connector's default`);
  });

  await step(`The API version the connector sends (${DEFAULT_API_VERSION}) is less than ${MAX_VERSION_AGE} months old`, async () => {
    const age = apiVersionAge(DEFAULT_API_VERSION, new Date());
    check(
      age < MAX_VERSION_AGE,
      `it is ${age} months old, and LinkedIn retires versions after a year. Run this script signed in, with --upload and --publish, against a newer one ` +
        '(LINKEDIN_API_VERSION), then set DEFAULT_API_VERSION in src/linkedin/versions.ts',
    );
  });

  // ---------------------------------------------------------------- signed in, read-only

  let token;
  let source;
  if (options.login) {
    console.log('\nSigning in through the browser (the token goes to a temporary folder)...');
    const code = await new Promise((resolve) => spawn(process.execPath, [ENTRY, 'login'], { env: connectorEnv, stdio: 'inherit' }).on('exit', resolve));
    token = (await new TokenStore(connectorEnv.LINKEDIN_TOKEN_FILE).read())?.accessToken;
    if (code !== 0 || !token) throw new Failure('Signing in failed (see above).');
    source = 'the browser sign-in';
  } else if (process.env.LINKEDIN_ACCESS_TOKEN) {
    token = process.env.LINKEDIN_ACCESS_TOKEN.trim();
    source = 'LINKEDIN_ACCESS_TOKEN';
  } else {
    const file = process.env.LINKEDIN_TOKEN_FILE || defaultTokenFile();
    const stored = await new TokenStore(file, systemKeychain()).read();
    if (stored?.expiresAt !== undefined && stored.expiresAt <= Date.now()) {
      console.log(`\nThe sign-in stored in ${file} has expired: sign in again, or set LINKEDIN_ACCESS_TOKEN.`);
    } else if (stored) {
      token = stored.accessToken;
      source = file;
    }
  }
  if (!token) {
    console.log('\nNo sign-in: set LINKEDIN_ACCESS_TOKEN, run "claude-linkedin-connector login", or pass --login for the checks that need one.');
    return;
  }
  console.log(`\nSigned in with ${source}.`);
  // The connector reads the token from LINKEDIN_ACCESS_TOKEN, except after --login, where it uses the stored one.
  const env = options.login ? connectorEnv : { ...connectorEnv, LINKEDIN_ACCESS_TOKEN: token };
  const connector = await connect(env);
  const created = [];
  try {
    let memberUrn;
    await step('The connector reads your profile', async () => {
      const status = await connector.call('linkedin_auth_status');
      check(status.structuredContent?.authenticated === true, 'linkedin_auth_status', status.text);
      const { memberUrn: urn, name, email, locale } = await connector.use('linkedin_get_profile');
      check(/^urn:li:person:[\w-]+$/.test(urn), 'unexpected member URN', urn);
      memberUrn = urn;
      note(`${name ?? '(no name: the token lacks the profile scope)'}, ${urn}; email ${email ? 'present' : 'absent'}; locale ${locale ?? 'absent'}`);
    });
    if (!memberUrn) return;

    const { LINKEDIN_CLIENT_ID: clientId, LINKEDIN_CLIENT_SECRET: clientSecret } = process.env;
    if (source === 'LINKEDIN_ACCESS_TOKEN' && clientId && clientSecret) {
      await step('The access token lasts for another week', async () => {
        const answer = await fetch(`${oauthBase}/oauth/v2/introspectToken`, { method: 'POST', body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, token }) });
        const { active, expires_at: expiresAt, scope } = /** @type {{ active?: boolean, expires_at?: number, scope?: string }} */ (await answer.json());
        if (!active || expiresAt === undefined) return skip(`LinkedIn doesn't tell this app until when (HTTP ${answer.status}): the token has to be one of its own.`);
        const day = new Date(expiresAt * 1000).toISOString().slice(0, 10);
        note(`Until ${day}, for ${scope}`);
        check(expiresAt * 1000 - Date.now() > TOKEN_HAS_TO_LAST_MS, `it ends on ${day}. Get a new one and store it (see "Signed in, every week" in docs/development.md), or these checks stop then`);
      });
    }

    await step(`LinkedIn accepts the API version the connector sends (${DEFAULT_API_VERSION})`, async () => {
      const path = `/rest/posts?q=author&author=${encodeURIComponent(memberUrn)}&count=1`;
      const current = await versioned(path, DEFAULT_API_VERSION, token);
      const status = current.status;
      note(`GET /rest/posts?q=author with ${DEFAULT_API_VERSION}: ${await summarize(current)}`);
      note(`... with ${FUTURE_VERSION}: ${await summarize(await versioned(path, FUTURE_VERSION, token))}`);
      check(status !== 426, `LinkedIn no longer accepts ${DEFAULT_API_VERSION}: update DEFAULT_API_VERSION in src/linkedin/versions.ts`);
    });

    await step('The connector switches to a live API version when LinkedIn has retired the one it sends', async () => {
      const version = new ApiVersion('202001');
      const client = new LinkedInClient({ accessToken: token, version, apiBaseUrl: apiBase });
      const answer = await client.getAssetStatus('images', 'urn:li:image:C4E00AQLiveTestNone').then(
        (status) => `status ${status}`,
        (error) => (error instanceof LinkedInApiError ? `HTTP ${error.status} ${error.message}` : error.message),
      );
      note(`Then looking up a made-up image got: ${answer}`);
      check(version.value !== '202001', 'it kept sending 202001');
      note(`Switched from 202001 to ${version.value}.`);
    });

    if (options.statistics) {
      await step('LinkedIn counts how your posts did', async () => {
        const { statistics } = await connector.use('linkedin_get_post_statistics');
        check(Object.keys(statistics).length > 0, 'LinkedIn gave no numbers');
        note(`All posts: ${JSON.stringify(statistics)}`);
      });
      await step('LinkedIn counts them day by day, for more days than fit in the smallest of its answers', async () => {
        const [from, to] = [30, 1].map((ago) => new Date(Date.now() - ago * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
        const { statistics, days } = await connector.use('linkedin_get_post_statistics', { from, to, daily: true, metrics: ['impressions'] });
        note(`From ${from} to ${to}: ${statistics.impressions} impressions on ${days.length} days`);
        // LinkedIn doesn't document whether it leaves out days without any, or gives long lists in parts.
        const total = await connector.call('linkedin_get_post_statistics', { from, to, metrics: ['impressions'] });
        note(`Without daily: ${total.structuredContent?.statistics.impressions}. If that is much more, some days are missing.`);
      });
    }
    if (options['profile-statistics']) {
      await step('LinkedIn counts how many people follow you, and how many are new each day', async () => {
        const { followers, from, to, gained, days } = await connector.use('linkedin_get_followers', { daily: true });
        check(followers !== undefined, 'LinkedIn did not say how many follow you');
        note(`${followers} followers; from ${from} to ${to}, on ${days.length} days: ${gained} new`);
        // LinkedIn's documentation only calls them the "daily followers count".
        if (days.length < 2 || followers === 0) skip("Too little to tell whether LinkedIn's numbers for each day are of new followers, as the connector says, or of all there were.");
        note(`The last day: ${JSON.stringify(days.at(-1))}`);
        check(!days.every((day) => day.gained > followers / 2), 'LinkedIn gives how many followers there were on each day, not how many were new: getOwnFollowerGains in src/linkedin/client.ts has to take the difference', days);
      });
    }
    if (options['list-pages']) {
      await step('LinkedIn lists the Pages you have a role on', async () => {
        const { pages } = await connector.use('linkedin_list_pages');
        for (const { organization, name, roles } of pages) note(`${name ?? '(no name)'}, ${organization}: ${roles.join(', ')}`);
        const own = pages.find(({ roles }) => roles.includes('super admin'));
        if (!own) return note("You are no Page's super admin, so there are no statistics to read.");
        const to = new Date().toISOString().slice(0, 10);
        for (const args of [{}, { from: `${to.slice(0, 7)}-01`, to }, { from: to, to, daily: true }]) {
          const { days, statistics } = await connector.use('linkedin_get_post_statistics', { organization: own.organization, ...args }, `linkedin_get_post_statistics failed with ${JSON.stringify(args)}`);
          note(`${JSON.stringify(args)}: ${JSON.stringify(days ?? statistics)}`);
        }
        const { followers, from, to: last, gained, days } = await connector.use('linkedin_get_page_followers', { organization: own.organization, daily: true });
        check(followers !== undefined, 'LinkedIn did not say how many follow the Page');
        note(`${followers} followers; from ${from} to ${last}, on ${days.length} days: ${JSON.stringify(gained)}`);
        const kinds = ['industry', 'function', 'seniority', 'country', 'area', 'companySize'];
        const { audience } = await connector.use('linkedin_get_page_followers', { organization: own.organization, audience: kinds }, 'linkedin_get_page_followers failed with audience');
        for (const { by, groups } of audience) note(`By ${by}: ${groups.slice(0, 3).map(({ name, urn, followers }) => `${name ?? urn} ${followers}`).join(', ') || 'none'}`);
        // LinkedIn's documentation doesn't say whether apps with this product may look those up.
        const unnamed = audience.filter(({ groups }) => groups.some(({ urn }) => urn));
        if (unnamed.length > 0) note(`LinkedIn doesn't name all of these to the app: ${unnamed.map(({ by }) => by).join(', ')}`);
        const visits = await connector.use('linkedin_get_page_visits', { organization: own.organization, daily: true });
        note(`${visits.views} visits from ${visits.from} to ${visits.to}, on ${visits.days.length} days, the last ${JSON.stringify(visits.days.at(-1))}`);
      });
    }

    if (options['read-pages']) {
      await step(`LinkedIn gives the posts of the Page ${options['read-pages']}, and the comments and reactions they got`, async () => {
        const { posts, nextOffset } = await connector.use('linkedin_list_page_posts', { organization: options['read-pages'], limit: 5 });
        note(`${posts.length} posts${nextOffset === undefined ? '' : ', and more'}: ${posts.map(({ text, attachment = 'text' }) => `${attachment} ${JSON.stringify(text.slice(0, 40))}`).join(', ')}`);
        for (const { postUrn } of posts) {
          const { comments } = await connector.use('linkedin_list_page_comments', { post: postUrn }, `linkedin_list_page_comments failed for ${postUrn}`);
          const { counts, reactions } = await connector.use('linkedin_list_page_reactions', { post: postUrn, limit: 5 }, `linkedin_list_page_reactions failed for ${postUrn}`);
          note(`${postUrn}: ${comments.length} comments, reactions ${JSON.stringify(counts)}, the latest ${JSON.stringify(reactions[0])}`);
          const answered = comments.find(({ replies }) => replies);
          if (!answered) continue;
          const replies = await connector.use('linkedin_list_page_comments', { post: postUrn, comment: answered.commentId }, `linkedin_list_page_comments failed for the replies to ${answered.commentId}`);
          note(`${answered.commentId}: ${replies.comments.length} of ${answered.replies} replies`);
        }
      });
    }

    if (options['list-pages'] && options['read-pages']) {
      await step(`LinkedIn counts how the videos of the Page ${options['read-pages']} did`, async () => {
        const { posts } = await connector.use('linkedin_list_page_posts', { organization: options['read-pages'], limit: 50 });
        const video = posts.find(({ attachment }) => attachment === 'video');
        if (!video) skip('None of its last 50 posts has a video.');
        const args = { organization: options['read-pages'], post: video.postUrn, metrics: ['videoPlays', 'videoViewers', 'videoSecondsWatched'] };
        const { statistics, missing } = await connector.use('linkedin_get_post_statistics', args, `linkedin_get_post_statistics failed for ${video.postUrn}`);
        note(`${video.postUrn}: ${JSON.stringify(statistics)}${missing ? `, without ${JSON.stringify(missing)}` : ''}`);
      });
    }

    // -------------------------------------------------------------- invisible writes

    if (options.upload) {
      /** @type {Array<[kind: 'images' | 'documents', label: string, data: Buffer]>} */
      const uploads = [
        ['images', 'an image', png(1200, 627, [10, 102, 194])],
        ['documents', 'a document', pdf(['claude-linkedin-connector', 'live test, page 2'])],
      ];
      for (const [kind, label, data] of uploads) {
        await step(`Uploading ${label} without posting it, and waiting for LinkedIn to process it`, async () => {
          const client = new LinkedInClient({ accessToken: token, version: new ApiVersion(), apiBaseUrl: apiBase });
          const { uploadUrl, urn } = await client.initializeUpload(kind, memberUrn);
          note(`${urn}, uploaded to ${new URL(uploadUrl).host}`);
          await client.upload(uploadUrl, data);
          const started = Date.now();
          const seen = [];
          for (;;) {
            const status = await client.getAssetStatus(kind, urn).catch((error) =>
              error instanceof LinkedInApiError ? `lookup refused (HTTP ${error.status} ${error.message})` : `lookup failed (${error.message})`,
            );
            if (seen.at(-1) !== status) seen.push(status);
            if (!['WAITING_UPLOAD', 'PROCESSING'].includes(status ?? '') || Date.now() - started > 120_000) break;
            await sleep(2_000);
          }
          note(`Status: ${seen.join(' → ')}, after ${Math.round((Date.now() - started) / 1000)} s`);
          check(seen.at(-1) === 'AVAILABLE', 'it never became AVAILABLE');
        });
      }
    }

    // -------------------------------------------------------------- posts, through the connector's tools

    if (!options.publish) return;
    const card = join(work, 'card.png');
    const second = join(work, 'second.png');
    const deck = join(work, 'Live test.pdf');
    writeFileSync(card, png(1200, 627, [10, 102, 194]));
    writeFileSync(second, png(1080, 1080, [244, 162, 97]));
    writeFileSync(deck, pdf(['claude-linkedin-connector', 'live test, page 2']));
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const intro = `Test post from the claude-linkedin-connector live test (${stamp} UTC), please ignore${options.keep ? '.' : ': it is deleted right away.'}`;
    const markup = 'These should show as typed: \\ | { } @ [ ] ( ) < > * _ ~ and the hashtags as links: #ClaudeConnectorTest #LiveTest2026';

    const publish = async (args) => {
      await connector.use('linkedin_preview_post', args);
      const post = await connector.use('linkedin_create_post', args);
      const { postUrn, url } = post;
      created.push({ postUrn, url });
      check(/^urn:li:(share|ugcPost):\d+$/.test(postUrn), 'unexpected post URN', postUrn);
      note(url);
      return post;
    };

    /** `${intro} ${text}` for your connections, with this attached. */
    const share = (text, attached) => publish({ text: `${intro} ${text}`, visibility: 'CONNECTIONS', ...attached });

    let first;
    await step('A text post with the characters LinkedIn treats as markup, for your connections', async () => {
      first = await publish({ text: `${intro}\n${markup}`, visibility: 'CONNECTIONS' });
    });

    await step('Editing its text', async () => {
      check(first, 'there is no post to edit');
      const result = await connector.call('linkedin_edit_post', { post: first.postUrn, text: `${intro} (Edited.)\n${markup}` });
      check(result.structuredContent?.updated === true, 'linkedin_edit_post failed', result.text);
    });

    await step('A post with an image and alt text', () => share('One image.', { images: [{ source: card, altText: 'A plain blue test card' }] }));
    await step('A post with two images', () => share('Two images.', { images: [{ source: card }, { source: second }] }));
    await step('A post with a PDF document (carousel), titled after the file', async () => {
      const { attachment } = await share('A document.', { document: { source: deck } });
      check(attachment === 'document', 'unexpected attachment', attachment);
    });
    await step('A link post with its own title, description and image', async () => {
      const article = { url: 'https://github.com/adamw7/claude-linkedin-connector', title: 'claude-linkedin-connector', description: 'Live test link preview.', thumbnail: card };
      const { linkPreview } = await share('A link.', { article });
      check(linkPreview?.thumbnail === true, 'the card has no image', linkPreview);
    });

    await step('A poll', async () => {
      const { attachment } = await share('A poll.', { poll: { question: 'Does the live test work?', options: ['Yes', 'No'], days: 1 } });
      check(attachment === 'poll', 'unexpected attachment', attachment);
    });
    await step('A post nobody can repost', async () => {
      const { url } = await share('No reposts.', { allowReposts: false });
      note(options.keep ? `Check on ${url} that it can't be reposted.` : "Add --keep to check on LinkedIn that it can't be reposted.");
    });
    if (options.video) {
      await step('A video', async () => {
        // Into the one folder the connector may read here.
        const clip = join(work, 'clip.mp4');
        copyFileSync(options.video, clip);
        const started = Date.now();
        const captions = join(work, 'captions.srt');
        writeFileSync(captions, '1\n00:00:00,000 --> 00:00:03,000\nCaptions of the live test\n');
        const { url, postUrn } = await share('A video.', { video: { source: clip, title: 'Live test', captions, thumbnail: card } });
        note(options.keep ? `Check on ${url} that it has a blue thumbnail and captions.` : 'Add --keep to check on LinkedIn that it has a blue thumbnail and captions.');
        note(`Published after ${Math.round((Date.now() - started) / 1000)} s; the connector waits up to 45 s for LinkedIn to process it`);
        if (!options.statistics) return;
        const { statistics, missing } = await connector.use('linkedin_get_post_statistics', { post: postUrn, metrics: ['videoPlays', 'videoViewers', 'videoSecondsWatched'] });
        note(`Its statistics: ${JSON.stringify(statistics)}${missing ? `, without ${JSON.stringify(missing)}` : ''}`);
      });
    }
    if (options.repost) {
      await step('A repost with a comment', () => share('A repost.', { repost: options.repost }));
    }
    if (options.tag) {
      await step('Tagging a company', async () => {
        const args = { text: `${intro} A tag: ${options.tag}`, visibility: 'CONNECTIONS' };
        const preview = await connector.call('linkedin_preview_post', args);
        check(preview.structuredContent?.companyTags?.length === 1, '--tag is not written as "@[Page name](<organization ID>)"', options.tag);
        const { url } = await publish(args);
        // LinkedIn shows plain text, without an error, when the name isn't exactly the Page's.
        note(options.keep ? `Check on ${url} that the name links to the Page.` : 'Add --keep to check on LinkedIn that the name links to the Page.');
      });
    }

    await step('linkedin_list_posts remembers them', async () => {
      const list = await connector.call('linkedin_list_posts', { limit: 100 });
      const remembered = new Set(list.structuredContent?.posts?.map((post) => post.postUrn));
      check(created.every((post) => remembered.has(post.postUrn)), 'some are missing', list.text);
    });

    if (options.comments) {
      let commentId;
      await step('Commenting on a test post, replying to and editing the comment, and reacting', async () => {
        check(first, 'there is no post to comment on');
        const COMMENT = 'Test comment (please ignore): [a] *b* c_d.';
        ({ commentId } = await connector.use('linkedin_comment_on_post', { post: first.postUrn, text: COMMENT }));
        note(`Comment ${commentId ?? '(LinkedIn returned no ID)'}`);
        // LinkedIn documents the escaping for posts, not for comments, so they aren't escaped; and apps can't read a comment back.
        note(
          options.keep
            ? `Check on ${first.url} that the comment reads exactly: ${COMMENT}  If it is cut off, comments must be escaped as posts are.`
            : 'Add --keep to check on LinkedIn that the comment reads as it was written.',
        );
        check(commentId?.startsWith('urn:li:comment:('), 'LinkedIn did not return the URN of the comment, which replying to it needs', commentId);
        const reply = await connector.use('linkedin_comment_on_post', { post: first.postUrn, replyTo: commentId, text: 'Test reply (please ignore).' }, 'replying with linkedin_comment_on_post failed');
        note(`Reply ${reply.commentId} to ${reply.repliedTo}`);
        const edited = await connector.use('linkedin_edit_comment', { post: first.postUrn, comment: commentId, text: `${COMMENT} Edited.` });
        check(edited.previousText === COMMENT, 'the connector did not remember the comment', edited);
        await connector.use('linkedin_comment_on_post', { post: first.postUrn, text: 'Test comment with an image (please ignore).', image: card }, 'linkedin_comment_on_post failed with an image');
        // LinkedIn documents that some comments can't have one, but not which.
        const pictured = await connector.call('linkedin_comment_on_post', { post: first.postUrn, replyTo: commentId, text: 'Test reply with an image (please ignore).', image: card });
        note(`A reply with an image: ${pictured.structuredContent ? 'posted' : pictured.text}`);
        await connector.use('linkedin_react_to_post', { post: first.postUrn, reaction: 'like' });
        await connector.use('linkedin_react_to_post', { post: first.postUrn, comment: commentId, reaction: 'celebrate' }, 'linkedin_react_to_post failed for a comment');
      });
      if (!options.keep) {
        await step('Taking back the reactions and the comment', async () => {
          await connector.use('linkedin_remove_reaction', { post: first.postUrn });
          if (!commentId) return note('LinkedIn returned no comment ID, so the comment goes with the post.');
          await connector.use('linkedin_remove_reaction', { post: first.postUrn, comment: commentId }, 'linkedin_remove_reaction failed for a comment');
          await connector.use('linkedin_delete_comment', { post: first.postUrn, comment: commentId });
        });
        await step('Turning comments on the test post off, and on again', async () => {
          await connector.use('linkedin_set_commenting', { post: first.postUrn, comments: 'off' });
          const refused = await connector.call('linkedin_comment_on_post', { post: first.postUrn, text: 'Test comment (please ignore).' });
          note(`Commenting then got: ${refused.structuredContent ? 'posted, so LinkedIn may take a while to turn them off' : refused.text}`);
          await connector.use('linkedin_set_commenting', { post: first.postUrn, comments: 'on' });
        });
      }
    }

    if (options.page) {
      await step(`Posting as the Page ${options.page}`, async () => {
        const post = await publish({ text: `${intro} As a Page.`, organization: options.page });
        check(post.author === `urn:li:organization:${options.page.replace(/\D/g, '')}`, 'unexpected author', post.author);
        if (!options['list-pages']) return;
        const { statistics } = await connector.use('linkedin_get_post_statistics', { organization: options.page, post: post.postUrn }, `linkedin_get_post_statistics failed for ${post.postUrn}`);
        note(`Its statistics: ${JSON.stringify(statistics)}`);
      });
      if (options.comments && options['read-pages']) {
        await step('Reading back a comment on that post, to see whether LinkedIn keeps its text, which is not escaped as that of posts', async () => {
          const post = created.at(-1);
          const COMMENT = 'Test comment (please ignore): [a] *b* c_d.';
          const comment = await connector.use('linkedin_comment_on_post', { post: post.postUrn, text: COMMENT, organization: options.page }, 'linkedin_comment_on_post failed as the Page');
          const list = await connector.use('linkedin_list_page_comments', { post: post.postUrn });
          const read = list.comments.find(({ commentId }) => commentId === comment.commentId);
          check(read, 'the comment is not among those on the post', list);
          check(read.text === COMMENT, 'LinkedIn gives the comment back differently: if it is cut off, comments must be escaped as posts are', read.text);
        });
      }
    }
  } finally {
    if (created.length > 0 && !options.keep) {
      await step('Deleting the test posts', async () => {
        const left = [];
        for (const post of created) {
          const result = await connector.call('linkedin_delete_post', { post: post.postUrn });
          if (result.structuredContent?.deleted !== true) left.push(`${post.url} (${result.text})`);
        }
        check(left.length === 0, 'some are still on LinkedIn: delete them there', left.join('\n'));
        const again = await connector.call('linkedin_delete_post', { post: created[0].postUrn });
        note(`Deleting one a second time: ${again.text.slice(0, 200)}`);
      });
    } else if (created.length > 0) {
      console.log(`\nThe test posts are still on LinkedIn (--keep). Check that the characters in the first one show as typed and its`);
      console.log(`hashtags as links, then delete them:\n${created.map((post) => `  ${post.url}`).join('\n')}`);
    }
    await connector.close();
  }
}

/** Remote mode: connects as Claude does, through the server's consent screen and LinkedIn's, in the user's browser. */
async function remote() {
  const port = Number(process.env.PORT || 3000);
  const base = `http://localhost:${port}`;
  const server = spawn(process.execPath, [ENTRY, 'http'], {
    env: { ...connectorEnv, PUBLIC_URL: base, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let logs = '';
  server.stderr.on('data', (chunk) => (logs += chunk));
  const callback = createServer();
  try {
    await step(`Remote mode: connecting through the consent screen and LinkedIn's, then reading your profile`, async () => {
      for (let i = 0; i < 100 && !logs.includes('"event":"listening"'); i++) await sleep(100);
      check(logs.includes('"event":"listening"'), 'the server did not start', logs.slice(-500));
      // Claude's side: a redirect URI for the authorization code, here on loopback.
      await new Promise((resolve) => callback.listen(0, '127.0.0.1', () => resolve(undefined)));
      const redirectUrl = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (callback.address()).port}/callback`;
      const landed = new Promise((resolve) =>
        callback.on('request', (req, res) => {
          res.end('The live test has the result: go back to the terminal.');
          resolve(new URL(req.url ?? '', redirectUrl));
        }),
      );
      const { provider, saved } = oauthProvider(redirectUrl, 'claude-linkedin-connector live test');
      const mcpUrl = new URL('/mcp', base);
      const refused = await new Client({ name: 'live-test', version: '1.0.0' })
        .connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
        .then(() => undefined, (error) => error);
      check(refused instanceof UnauthorizedError, 'the server let the client in without a sign-in', refused?.message);
      if (!saved.authorizationUrl) throw new Failure('the server named no address to sign in at');
      console.log(`\nApprove in your browser (${base}/oauth/callback must be among your app's redirect URLs):\n  ${saved.authorizationUrl}\n`);
      await openBrowser(saved.authorizationUrl.href);
      // Unref'd: once the browser is back, the script mustn't wait out the 5 minutes before exiting.
      const landing = await Promise.race([landed, new Promise((resolve) => setTimeout(resolve, 300_000).unref())]);
      check(landing, 'nobody approved within 5 minutes');
      check(!landing.searchParams.has('error'), 'the sign-in failed', landing.searchParams.get('error_description') ?? landing.searchParams.get('error'));
      const transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
      await transport.finishAuth(landing.searchParams);
      const client = new Client({ name: 'live-test', version: '1.0.0' });
      await client.connect(transport);
      try {
        const status = /** @type {any} */ (await client.callTool({ name: 'linkedin_auth_status', arguments: {} })).structuredContent;
        check(status?.authenticated === true && status.source === 'connector', 'linkedin_auth_status', status);
        const profile = await client.callTool({ name: 'linkedin_get_profile', arguments: {} });
        check(!profile.isError, 'linkedin_get_profile failed', JSON.stringify(profile.content));
        // Only a verified email may match LINKEDIN_ALLOWED_MEMBERS.
        note(`${status.name ?? '(no name)'}; email ${status.email ? 'verified, so the allowlist can name it' : 'not verified: list the member ID instead'}`);
      } finally {
        await client.close();
      }
    });
  } finally {
    callback.close();
    server.kill('SIGTERM');
  }
}

try {
  await main();
  if (options.remote) await remote();
} catch (error) {
  results.push('FAIL');
  console.error(`FAIL  ${error instanceof Failure ? error.message : explain(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
const count = (outcome) => results.filter((result) => result === outcome).length;
console.log(`\nLive test against ${apiBase}: ${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped.`);
process.exitCode = count('FAIL') > 0 ? 1 : 0;
