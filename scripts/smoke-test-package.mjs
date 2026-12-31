#!/usr/bin/env node
// Builds and packs the npm package, installs it the way `npm install -g` does and runs the installed command against a fake LinkedIn on loopback: registering it with a stand-in for Claude Code, signing in
// from the terminal, an MCP session over stdio that publishes a post with an image, another that starts signed out and
// signs in through a stand-in browser on the way to its first post, converting a photo, the doctor, and the remote server's startup and shutdown.
// Catches what the tests, which run src/, can't: a file left out of the package, a dependency that doesn't work bundled, a
// broken bin.
//
// Usage: node scripts/smoke-test-package.mjs [package]   (after npm ci; Linux and macOS)
//   package: anything `npm pack` takes; default: this checkout, built into npm-package/ (scripts/build-npm-package.mjs).
//   E.g. claude-linkedin-connector@0.3.0 tests a release.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeLinkedIn, MEMBER, overHttp } from '../test/helpers/fake-linkedin.ts';
import { AVIF, HEIC } from '../test/helpers/images.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const spec = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'package-smoke-'));
/** 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const POST_URN = /^urn:li:share:\d+$/;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const children = [];
const clients = [];

class SmokeTestFailure extends Error {}
function check(ok, message, detail) {
  if (!ok) throw new SmokeTestFailure(detail === undefined ? message : `${message}\n${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`);
}

function npm(args, cwd = work) {
  const env = { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };
  const result = spawnSync('npm', args, { cwd, encoding: 'utf8', env });
  check(result.status === 0, `npm ${args.join(' ')} failed`, result.stderr);
  return result.stdout;
}

/**
 * The structured result of a tool call, with nothing in it when that failed.
 * @type {(result: { structuredContent?: any }) => Record<string, any>}
 */
const structured = ({ structuredContent }) => structuredContent ?? {};

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  server.close();
  return port;
}

/** Resolves with the exit code, or undefined if the process is still running after `ms`. */
function exited(child, ms) {
  return Promise.race([once(child, 'exit').then(([code]) => code), new Promise((resolve) => setTimeout(resolve, ms).unref())]);
}

/** Runs the installed command; `onOutput` sees stdout as it arrives. */
function run(bin, args, env, onOutput) {
  const child = spawn(bin, args, { cwd: work, env });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    onOutput?.(stdout);
  });
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => child.kill(), 30_000);
  return once(child, 'close').then(([status]) => {
    clearTimeout(timer);
    return { status, stdout, stderr };
  });
}

/** Starts the installed command as Claude does and connects to it. `stderr` returns what it wrote there so far. */
async function connect(bin, env, onQuestion) {
  const transport = new StdioClientTransport({ command: bin, args: [], env, cwd: work, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'package-smoke-test', version: '1.0.0' }, { capabilities: onQuestion ? { elicitation: { form: {} } } : {} });
  clients.push(client);
  if (onQuestion) client.setRequestHandler('elicitation/create', ({ params }) => onQuestion(params.message));
  await client.connect(transport).catch((error) => check(false, `the MCP server did not start (${error.message})`, stderr));
  return { client, stderr: () => stderr };
}

async function main() {
  console.log(`Packs ${spec ?? ROOT}`);
  if (!spec) {
    const built = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-npm-package.mjs')], { encoding: 'utf8' });
    check(built.status === 0, 'the package does not build', built.stderr);
  }
  const [pack] = JSON.parse(npm(['pack', '--json', '--pack-destination', work, ...(spec ? [spec] : [])], spec ? process.cwd() : join(ROOT, 'npm-package')));
  const files = pack.files.map((file) => file.path);
  const expected = ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'THIRD-PARTY-LICENSES.txt', 'scripts/setup-claude-code.mjs', '.claude/skills/use-linkedin/SKILL.md', '.claude-plugin/plugin.json'];
  const stray = files.filter((path) => !path.startsWith('dist/') && !expected.includes(path));
  check(stray.length === 0, 'the package contains files outside dist/ besides the setup script, the skill, README, changelog and licenses', stray);
  check(files.includes('dist/index.js'), 'the package has no dist/index.js', files);
  const unmapped = files.filter((path) => path.endsWith('.js') && !files.includes(`${path}.map`));
  check(unmapped.length === 0, 'compiled files without a source map', unmapped);

  console.log(`Installs ${pack.filename}`);
  const prefix = join(work, 'prefix');
  npm(['install', '--global', '--prefix', prefix, join(work, pack.filename)]);
  const installed = join(prefix, 'lib', 'node_modules', pack.name);
  const bin = join(prefix, 'bin', pack.name);
  // Releases up to 0.6.0 had their dependencies installed with them.
  if (!spec) check(!existsSync(join(installed, 'node_modules')), 'the package installs dependencies, which it should have bundled');
  const env = (extra = {}) => ({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(work, 'home'), XDG_CONFIG_HOME: join(work, 'home'), LINKEDIN_KEYCHAIN: 'false', LINKEDIN_CHECK_UPDATES: 'false', ...extra });
  const version = await run(bin, ['--version'], env());
  check(version.status === 0 && version.stdout.trim() === pack.version, `--version does not print ${pack.version}`, version);
  for (const map of readdirSync(join(installed, 'dist'), { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.map'))) {
    const { sources, sourcesContent = [] } = JSON.parse(readFileSync(join(installed, 'dist', map), 'utf8'));
    const missing = sources.filter((source, index) => source.includes('/src/') && !source.includes('node_modules') && !sourcesContent[index]);
    check(missing.length === 0, `dist/${map} does not carry its sources`, missing);
  }

  console.log('Registers itself with Claude Code');
  const claude = join(work, 'claude');
  // `mcp get` fails: no such server yet.
  writeFileSync(claude, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${work}/claude.log'\n[ "$1 $2" != "mcp get" ]\n`);
  chmodSync(claude, 0o755);
  // Releases up to 0.7.0 came without the skill.
  const setup = await run(bin, ['setup', '--no-login', '--client-id', 'smoke-client', '--client-secret', 'smoke-secret', ...(spec ? [] : ['--skill'])], env({ PATH: `${work}:${env().PATH}` }));
  check(setup.status === 0, 'setup failed', setup);
  if (!spec) check(existsSync(join(work, 'home', '.claude', 'skills', 'use-linkedin', 'SKILL.md')), 'setup did not save the skill', setup);
  const added = readFileSync(join(work, 'claude.log'), 'utf8').split('\n').find((line) => line.startsWith('mcp add-json linkedin '));
  const server = JSON.parse(/\{.*\}/.exec(added ?? '')?.[0] ?? '{}');
  check(server.args?.length === 1 && realpathSync(server.args[0]) === realpathSync(join(installed, 'dist', 'index.js')), 'setup registered an unexpected server', server);

  const linkedin = new FakeLinkedIn();
  const web = createServer(overHttp(linkedin)).listen(0, '127.0.0.1');
  await once(web, 'listening');
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (web.address()).port}`;
  try {
    const folder = join(work, 'files');
    const photo = join(folder, 'photo.png');
    mkdirSync(folder);
    writeFileSync(photo, PNG);
    const local = env({
      LINKEDIN_CLIENT_ID: linkedin.app.id,
      LINKEDIN_CLIENT_SECRET: linkedin.app.secret,
      LINKEDIN_API_BASE_URL: base,
      LINKEDIN_OAUTH_BASE_URL: base,
      // One the fake LinkedIn has: an earlier release sends an older one by itself.
      LINKEDIN_API_VERSION: '202609',
      LINKEDIN_REDIRECT_URI: `http://localhost:${await freePort()}/callback`,
      LINKEDIN_FILE_DIRS: folder,
    });

    console.log('Signs in from the terminal');
    let approved = false;
    const login = await run(bin, ['login', '--no-browser'], local, (output) => {
      const link = /http\S+\/oauth\/v2\/authorization\S+/.exec(output)?.[0];
      if (link && !approved) {
        approved = true;
        fetch(link).catch(() => {});
      }
    });
    check(login.status === 0 && login.stdout.includes('Signed in to LinkedIn as Ada Lovelace.'), 'login --no-browser did not sign in', login);

    console.log('Publishes a post with an image over stdio');
    const { client, stderr } = await connect(bin, local);
    check(client.getServerVersion()?.version === pack.version, `the MCP server does not report version ${pack.version}`, client.getServerVersion());
    const { tools } = await client.listTools();
    check(tools.some((tool) => tool.name === 'linkedin_create_post'), 'linkedin_create_post is not offered', tools.map((tool) => tool.name));
    // This client can't show the connector's question, so publishing takes the confirmation that comes with the preview.
    const args = { text: 'Smoke test (npm package)', images: [{ source: photo, altText: 'A pixel' }] };
    const unapproved = await client.callTool({ name: 'linkedin_create_post', arguments: args });
    check(unapproved.isError && linkedin.posts.length === 0, 'a post was published without approval', unapproved);
    const preview = await client.callTool({ name: 'linkedin_preview_post', arguments: args });
    const result = await client.callTool({ name: 'linkedin_create_post', arguments: { ...args, confirmation: structured(preview).confirmation } });
    check(POST_URN.test(structured(result).postUrn), 'linkedin_create_post failed', { result, stderr: stderr() });
    const [upload] = linkedin.find('PUT', '/images/');
    check(upload && sha256(upload.body) === sha256(PNG), 'the image was not uploaded byte for byte');
    const [post] = linkedin.posts;
    check(
      post?.author === `urn:li:person:${MEMBER.sub}` && post.commentary === 'Smoke test \\(npm package\\)' && post.content?.media?.id === 'urn:li:image:D1',
      'LinkedIn received an unexpected post',
      post,
    );

    // Releases up to 0.7.0 could do neither.
    if (!spec) {
      console.log('Converts a photo with the codecs in the package, and has the doctor look at it all');
      writeFileSync(join(folder, 'IMG_1.HEIC'), HEIC);
      writeFileSync(join(folder, 'IMG_2.avif'), AVIF);
      const { content } = await client.callTool({ name: 'linkedin_preview_post', arguments: { text: 'Photos', images: [{ source: 'IMG_1.HEIC' }, { source: 'IMG_2.avif' }] } });
      check(content.filter((item) => item.type === 'image' && item.mimeType === 'image/jpeg').length === 2, 'the HEIC photo or the AVIF image was not converted', content);
      const doctor = await run(bin, ['doctor'], local);
      check(doctor.status === 0 && doctor.stdout.includes('✓ LinkedIn app') && doctor.stdout.includes('✓ Sign-in: Signed in as Ada Lovelace'), 'the doctor found a problem', doctor);
    }
    await client.close();

    const logout = await run(bin, ['logout'], local);
    check(logout.status === 0 && logout.stdout.startsWith('Deleted '), 'logout did not delete the token', logout);

    console.log('Signs in from Claude on the way to a first post, which takes one call and one answer');
    const browser = join(work, 'browser');
    mkdirSync(browser);
    for (const opener of ['open', 'xdg-open']) {
      writeFileSync(join(browser, opener), `#!/bin/sh\nexec '${process.execPath}' -e 'fetch(process.argv[1])' "$1"\n`);
      chmodSync(join(browser, opener), 0o755);
    }
    const questions = [];
    const signedOut = await connect(bin, { ...local, PATH: `${browser}:${local.PATH}` }, (question) => {
      questions.push(question);
      return { action: 'accept', content: { approve: true } };
    });
    linkedin.requests.length = 0;
    const first = await signedOut.client.callTool({ name: 'linkedin_create_post', arguments: { text: 'First post' } });
    check(POST_URN.test(structured(first).postUrn), 'the first post did not go out after signing in', { first, stderr: signedOut.stderr() });
    check(questions.length === 1 && questions[0] === 'Publish this on LinkedIn now, as Ada Lovelace? Anyone can see it.\n\nFirst post', 'unexpected questions to the user', questions);
    const signIns = linkedin.find('GET', '/oauth/v2/authorization');
    check(signIns.length === 1 && linkedin.posts.length === 1, 'expected one sign-in and one post', linkedin.requests.map(({ method, url }) => `${method} ${url.pathname}`));
    await signedOut.client.close();

    console.log('Starts the remote server, serves OAuth metadata, has the doctor look at it and shuts down on SIGTERM');
    const port = await freePort();
    const publicUrl = `http://127.0.0.1:${port}`;
    const secret = randomBytes(32).toString('base64');
    const server = spawn(bin, ['http'], { cwd: work, env: { ...local, PUBLIC_URL: publicUrl, PORT: String(port), LINKEDIN_ALLOWED_MEMBERS: '*', SERVER_SECRET: secret } });
    children.push(server);
    let logs = '';
    server.stderr.on('data', (chunk) => (logs += chunk));
    for (let i = 0; i < 100 && !logs.includes('"event":"listening"'); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    check(logs.includes('"event":"listening"'), 'the remote server did not start', logs);
    const metadata = /** @type {{ issuer?: string }} */ (await (await fetch(`${publicUrl}/.well-known/oauth-authorization-server`)).json());
    check(metadata.issuer === publicUrl, 'unexpected authorization server metadata', metadata);
    const mcp = await fetch(`${publicUrl}/mcp`);
    check(mcp.status === 401, `/mcp answered ${mcp.status} without a token instead of 401`);
    if (!spec) {
      const doctor = await run(bin, ['doctor'], { ...local, PUBLIC_URL: publicUrl, PORT: String(port), LINKEDIN_ALLOWED_MEMBERS: '*', SERVER_SECRET: secret });
      check(doctor.status === 0 && doctor.stdout.includes('✓ Secret: ') && doctor.stdout.includes('\n\nAll is well.'), 'the doctor found a problem with the server', doctor);
    }
    server.kill('SIGTERM');
    const code = await exited(server, 15_000);
    check(code === 0 && logs.includes('"event":"shutting_down"'), `exited with ${code} on SIGTERM`, logs);
  } finally {
    web.closeAllConnections();
    web.close();
  }
  console.log(`Smoke test passed for ${pack.name}@${pack.version}`);
}

try {
  await main();
} catch (error) {
  console.error(`::error::${error instanceof SmokeTestFailure ? error.message : error.stack}`);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  // After a failed check, a server may still be connected, and this script would wait for it to end for good.
  await Promise.all(clients.map((client) => client.close()));
  rmSync(work, { recursive: true, force: true });
}
