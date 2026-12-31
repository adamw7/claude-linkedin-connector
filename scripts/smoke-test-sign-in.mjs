#!/usr/bin/env node
// Connects to the remote server in a Docker image the way Claude does, against a fake LinkedIn on loopback: a client that is turned away registers, a
// person approves it on the consent screen in Chrome, and it publishes a post. Then looks for secrets in the logs.
// Catches what scripts/smoke-test-image.sh, which never signs in, and the tests, which play the browser themselves, can't: a consent screen
// that a real browser's rules for cookies, the Origin header and content security policies keep from working.
//
// Usage: node scripts/smoke-test-sign-in.mjs <image>   (after npm ci; Linux, as the container uses the computer's own network)
//   Takes Google Chrome, or the Chromium in CHROME_PATH.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { chromium } from 'playwright-core';
import { MEMBER } from '../test/helpers/fake-linkedin.ts';
import { oauthProvider } from '../test/helpers/oauth-provider.ts';
import { atEnd, check, fakeLinkedIn, freePort, POST_URN, publish, serve, smokeTest, structured } from './smoke-test-helpers.mjs';

const image = process.argv[2];
if (!image) {
  console.error('Usage: node scripts/smoke-test-sign-in.mjs <image>');
  process.exit(2);
}
const container = `linkedin-connector-sign-in-${process.pid}`;
const TEXT = 'Smoke test (Docker image)';

function docker(...args) {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8' });
  return { ok: status === 0, output: stdout + stderr };
}
const logs = () => docker('logs', container).output;

await smokeTest(async () => {
  console.log(`Starts ${image}`);
  const { linkedin, settings } = await fakeLinkedIn();
  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString('base64');
  const env = { ...settings, PUBLIC_URL: publicUrl, HOST: '127.0.0.1', PORT: port, LINKEDIN_ALLOWED_MEMBERS: MEMBER.email, SERVER_SECRET: secret };
  atEnd(() => docker('rm', '-f', container));
  const started = docker('run', '-d', '--name', container, '--read-only', '--network', 'host', ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]), image);
  check(started.ok, 'the image does not run', started.output);
  for (let i = 0; i < 100 && !logs().includes('"event":"listening"'); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  check(logs().includes('"event":"listening"'), 'the server did not start', logs());

  console.log('Turns away a client that has not signed in, and tells it where to');
  const callback = await serve((_req, res) => void res.end('Signed in.'));
  const { provider, saved } = oauthProvider(`http://127.0.0.1:${callback}/callback`, 'Smoke test client');
  const connect = async () => {
    const client = new Client({ name: 'smoke-test', version: '1.0.0' });
    atEnd(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', publicUrl), { authProvider: provider }));
    return client;
  };
  const refused = await connect().then(() => undefined, (error) => error);
  check(refused instanceof UnauthorizedError, 'the server let a client in without a sign-in', String(refused));
  if (!saved.authorizationUrl) return check(false, 'the server named no address to sign in at');

  console.log('Goes through the consent screen in a browser');
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
  atEnd(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(saved.authorizationUrl.href);
  const heading = await page.getByRole('heading').first().innerText();
  check(heading === 'Connect LinkedIn to Smoke test client', 'the consent screen does not name the client', heading);
  await page.getByRole('button', { name: 'Continue to LinkedIn' }).click();
  await page.waitForURL(`http://127.0.0.1:${callback}/callback?**`).catch(async () => check(false, `the browser got stuck at ${page.url()}`, `${await page.innerText('body')}\n${logs()}`));
  const landed = new URL(page.url()).searchParams;
  check(landed.has('code'), 'the sign-in failed', landed.toString());
  await new StreamableHTTPClientTransport(new URL('/mcp', publicUrl), { authProvider: provider }).finishAuth(landed);

  console.log('Publishes a post');
  const client = await connect();
  const result = await publish(client, linkedin, { text: TEXT });
  check(POST_URN.test(structured(result).postUrn), 'linkedin_create_post failed', { result, logs: logs() });
  const [post] = linkedin.posts;
  check(post?.author === `urn:li:person:${MEMBER.sub}` && post.commentary === 'Smoke test \\(Docker image\\)', 'LinkedIn received an unexpected post', post);

  console.log('Keeps secrets and what was posted out of the logs');
  const log = logs();
  check(log.includes('"tool":"linkedin_create_post","ok":true'), 'the post is not in the logs', log);
  const { access_token: accessToken = '' } = saved.tokens ?? {};
  const secrets = { 'the Client Secret': settings.LINKEDIN_CLIENT_SECRET, SERVER_SECRET: secret, "LinkedIn's token": 'li-token', "LinkedIn's code": 'li-code', "the client's code": landed.get('code') ?? '', "the client's token": accessToken, 'the text of the post': TEXT };
  const leaked = Object.entries(secrets).filter(([, value]) => value === '' || log.includes(value));
  check(leaked.length === 0, 'the logs have secrets in them', leaked.map(([name]) => name));
  console.log(`Smoke test passed for ${image}`);
});
