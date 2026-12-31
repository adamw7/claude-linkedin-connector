// What the smoke tests written in JavaScript share: a folder and a way to clean up after themselves, a fake LinkedIn over HTTP, a stand-in for
// the user's browser and an MCP client.
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeLinkedIn, overHttp } from '../test/helpers/fake-linkedin.ts';

export const POST_URN = /^urn:li:share:\d+$/;
/** A folder for this run, deleted at its end. */
export const work = mkdtempSync(join(tmpdir(), 'smoke-test-'));
const cleanUps = [];
/** Has `cleanUp` run at the end, whether or not a check failed. */
export const atEnd = (cleanUp) => void cleanUps.push(cleanUp);

class SmokeTestFailure extends Error {}
export function check(ok, message, detail) {
  if (!ok) throw new SmokeTestFailure(detail === undefined ? message : `${message}\n${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`);
}

/** Runs a smoke test, says why it failed, the way GitHub shows it, and cleans up. */
export async function smokeTest(main) {
  try {
    await main();
  } catch (error) {
    console.error(`::error::${error instanceof SmokeTestFailure ? error.message : error.stack}`);
    process.exitCode = 1;
  } finally {
    // After a failed check, a server may still be connected, and the script would wait for it to end for good.
    for (const cleanUp of cleanUps.reverse()) await cleanUp();
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The structured result of a tool call, with nothing in it when that failed.
 * @type {(result: { structuredContent?: any }) => Record<string, any>}
 */
export const structured = ({ structuredContent }) => structuredContent ?? {};

/** Serves requests on loopback until the end; returns the port. */
export async function serve(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  atEnd(() => {
    server.closeAllConnections();
    server.close();
  });
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
}

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  server.close();
  return port;
}

/** A fake LinkedIn, and the settings with which the connector uses it. */
export async function fakeLinkedIn() {
  const linkedin = new FakeLinkedIn();
  const base = `http://127.0.0.1:${await serve(overHttp(linkedin))}`;
  const settings = {
    LINKEDIN_CLIENT_ID: linkedin.app.id,
    LINKEDIN_CLIENT_SECRET: linkedin.app.secret,
    LINKEDIN_API_BASE_URL: base,
    LINKEDIN_OAUTH_BASE_URL: base,
    // One the fake LinkedIn has: an earlier release sends an older one by itself.
    LINKEDIN_API_VERSION: '202609',
  };
  return { linkedin, settings };
}

/** What opens links on this computer, replaced by something that fetches them, as the fake LinkedIn approves at once. Returns the folder to put first in PATH. */
export function standInBrowser() {
  const folder = join(work, 'browser');
  mkdirSync(folder);
  for (const opener of ['open', 'xdg-open']) {
    writeFileSync(join(folder, opener), `#!/bin/sh\nexec '${process.execPath}' -e 'fetch(process.argv[1])' "$1"\n`);
    chmodSync(join(folder, opener), 0o755);
  }
  return folder;
}

/** Starts a connector as Claude does and connects to it, answering what it asks the user with `onQuestion`. `stderr` returns what it wrote there so far. */
export async function connect({ command, args = [], env }, onQuestion) {
  const transport = new StdioClientTransport({ command, args, env, cwd: work, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'smoke-test', version: '1.0.0' }, { capabilities: onQuestion ? { elicitation: { form: {} } } : {} });
  atEnd(() => client.close());
  if (onQuestion) client.setRequestHandler('elicitation/create', ({ params }) => onQuestion(params.message));
  await client.connect(transport).catch((error) => check(false, `the MCP server did not start (${error.message})`, stderr));
  return { client, stderr: () => stderr };
}

/** Publishes a post for a client that can't show the connector's question, which takes the confirmation that comes with the preview. */
export async function publish(client, linkedin, args) {
  const before = linkedin.posts.length;
  const unapproved = await client.callTool({ name: 'linkedin_create_post', arguments: args });
  check(unapproved.isError && linkedin.posts.length === before, 'a post was published without approval', unapproved);
  const preview = await client.callTool({ name: 'linkedin_preview_post', arguments: args });
  return client.callTool({ name: 'linkedin_create_post', arguments: { ...args, confirmation: structured(preview).confirmation } });
}
