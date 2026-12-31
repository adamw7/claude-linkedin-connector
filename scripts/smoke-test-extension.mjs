#!/usr/bin/env node
// Unpacks the Claude Desktop extension and runs it the way Claude Desktop does, with the settings its manifest has a user fill in, against a fake
// LinkedIn on loopback: a first post with a HEIC photo and an AVIF image, which signs in through a stand-in browser on the way.
// Catches what the tests, which run src/, can't: a file left out of the extension, a dependency that doesn't work bundled, a
// setting the manifest doesn't pass on.
//
// Usage: npm run pack:mcpb && node scripts/smoke-test-extension.mjs [file]   (Linux and macOS)
//   file: the extension; default: claude-linkedin-connector.mcpb, which npm run pack:mcpb makes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb';
import { MEMBER } from '../test/helpers/fake-linkedin.ts';
import { AVIF, HEIC } from '../test/helpers/images.ts';
import { check, connect, fakeLinkedIn, freePort, POST_URN, smokeTest, standInBrowser, structured, work } from './smoke-test-helpers.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const file = resolve(process.argv[2] ?? join(ROOT, 'claude-linkedin-connector.mcpb'));

await smokeTest(async () => {
  console.log(`Unpacks ${file}`);
  const extension = join(work, 'extension');
  const unpacked = spawnSync(join(ROOT, 'node_modules', '.bin', 'mcpb'), ['unpack', file, extension], { encoding: 'utf8' });
  check(unpacked.status === 0, 'the extension does not unpack: run npm run pack:mcpb first', unpacked.stderr);
  const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));

  const { linkedin, settings } = await fakeLinkedIn();
  const { LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, ...elsewhere } = settings;
  const folder = join(work, 'files');
  mkdirSync(folder);
  writeFileSync(join(folder, 'IMG_1.HEIC'), HEIC);
  writeFileSync(join(folder, 'IMG_2.avif'), AVIF);
  const server = await getMcpConfigForManifest({
    manifest,
    extensionPath: extension,
    systemDirs: {},
    userConfig: { client_id: LINKEDIN_CLIENT_ID, client_secret: LINKEDIN_CLIENT_SECRET, redirect_uri: `http://localhost:${await freePort()}/callback`, file_dirs: folder, check_updates: false },
    pathSeparator: sep,
  });
  if (!server) return check(false, 'the manifest starts no server', manifest);
  check(!JSON.stringify(server).includes('${'), 'the manifest refers to settings it does not have', server);

  console.log('Signs in on the way to a first post with photos, which takes one call and one answer');
  const questions = [];
  const { client, stderr } = await connect(
    {
      command: server.command,
      args: server.args,
      // Not among the extension's settings: what sends it to the fake LinkedIn and keeps it off this computer's keychain and token.
      env: { PATH: `${standInBrowser()}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(work, 'home'), XDG_CONFIG_HOME: join(work, 'home'), LINKEDIN_KEYCHAIN: 'false', ...elsewhere, ...server.env },
    },
    (question) => {
      questions.push(question);
      return { action: 'accept', content: { approve: true } };
    },
  );
  check(client.getServerVersion()?.version === manifest.version, `the extension does not report version ${manifest.version}`, client.getServerVersion());
  const result = await client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Smoke test (extension)', images: [{ source: 'IMG_1.HEIC' }, { source: 'IMG_2.avif' }] } });
  check(POST_URN.test(structured(result).postUrn), 'linkedin_create_post failed', { result, stderr: stderr() });
  check(questions.length === 1 && questions[0].startsWith('Publish this on LinkedIn now, as Ada Lovelace?'), 'unexpected questions to the user', questions);
  check(linkedin.find('GET', '/oauth/v2/authorization').length === 1, 'expected one sign-in');
  const uploads = linkedin.find('PUT', '/images/').map(({ body }) => Buffer.from(/** @type {Uint8Array} */ (body)).subarray(0, 3).toString('hex'));
  check(uploads.length === 2 && uploads.every((start) => start === 'ffd8ff'), 'the photos were not uploaded as JPEGs', uploads);
  const [post, ...others] = linkedin.posts;
  check(
    others.length === 0 && post?.author === `urn:li:person:${MEMBER.sub}` && post.commentary === 'Smoke test \\(extension\\)' && post.content?.multiImage?.images.length === 2,
    'LinkedIn received an unexpected post',
    linkedin.posts,
  );
  console.log(`Smoke test passed for ${manifest.name}@${manifest.version}`);
});
