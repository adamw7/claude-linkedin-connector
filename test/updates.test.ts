import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { howToUpdate, UpdateCheck } from '../src/auth/updates.js';
import { VERSION } from '../src/version.js';
import { tempDir } from './helpers/files.js';

const HOUR_MS = 60 * 60 * 1000;
let file: string;
beforeEach(async () => {
  file = join(await tempDir('updates'), 'update.json');
});

describe('the check for a newer version', () => {
  /** A check by version 0.8.9, of a registry with `latest` as its newest. */
  function check(latest: string | (() => Promise<string>), version = '0.8.9') {
    const clock = { time: Date.UTC(2026, 11, 30) };
    const asked: number[] = [];
    const fetchLatest = async () => {
      asked.push(clock.time);
      return typeof latest === 'string' ? JSON.stringify({ name: 'claude-linkedin-connector', version: latest }) : latest();
    };
    return { clock, asked, updates: new UpdateCheck({ file, entry: '/x/_npx/1/node_modules/claude-linkedin-connector/dist/index.js', version, fetchLatest, now: () => clock.time }) };
  }

  it('says what is new and how to get it', async () => {
    const { updates } = check('0.10.0');
    expect(updates.notice).toBeUndefined();
    await updates.refresh();
    expect(updates.notice).toBe(
      'Version 0.10.0 of the LinkedIn connector is out; this is 0.8.9. To update, run "npx claude-linkedin-connector@latest setup --yes" in a terminal, then restart Claude. ' +
        'What is new: https://github.com/adamw7/claude-linkedin-connector/blob/main/CHANGELOG.md',
    );
    // The next conversation knows it at once.
    expect(check('0.10.0').updates.notice).toBe(updates.notice);
  });

  it.each(['0.8.9', '0.8.8', '0.7.10', '0.9.0-rc.1', 'latest', '<script>'])('says nothing when the newest is %s', async (latest) => {
    const { updates } = check(latest);
    await updates.refresh();
    expect(updates.notice).toBeUndefined();
  });

  it.each(['0.8.10', '0.9.0', '1.0.0'])('counts the parts of a version as numbers: %s is newer', async (latest) => {
    const { updates } = check(latest);
    await updates.refresh();
    expect(updates.notice).toContain(`Version ${latest} of the LinkedIn connector is out`);
  });

  it('says nothing to someone who runs a pre-release', async () => {
    const { updates } = check('1.0.0', '0.9.0-rc.1');
    await updates.refresh();
    expect(updates.notice).toBeUndefined();
  });

  it('asks once a day, for all conversations together', async () => {
    const { clock, asked, updates } = check('0.9.0');
    await updates.refresh();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ checkedAt: clock.time, latest: '0.9.0' });
    clock.time += 24 * HOUR_MS - 1;
    await updates.refresh();
    expect(asked).toHaveLength(1);
    clock.time += 1;
    await updates.refresh();
    expect(asked).toHaveLength(2);
    // The clock was set back.
    clock.time -= HOUR_MS;
    await updates.refresh();
    expect(asked).toHaveLength(3);
  });

  it('goes unnoticed when it fails, and keeps what was known', async () => {
    await check('0.9.0').updates.refresh();
    const before = readFileSync(file, 'utf8');
    for (const latest of [() => Promise.reject(new Error('offline')), async () => '<html>', async () => 'null', async () => '{"version":7}']) {
      const { clock, updates } = check(latest);
      clock.time += 48 * HOUR_MS;
      await updates.refresh();
      expect(updates.notice).toContain('Version 0.9.0');
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    await writeFile(file, 'damaged');
    expect(check('0.9.0').updates.notice).toBeUndefined();
  });

  it('compares with the version that runs', async () => {
    await writeFile(file, JSON.stringify({ checkedAt: Date.now(), latest: '999.0.0' }));
    expect(new UpdateCheck({ file, entry: '/a/index.cjs' }).notice).toContain(`Version 999.0.0 of the LinkedIn connector is out; this is ${VERSION}.`);
    await writeFile(file, JSON.stringify({ checkedAt: Date.now(), latest: VERSION }));
    expect(new UpdateCheck({ file, entry: '/a/index.cjs' }).notice).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });
});

describe('how to update', () => {
  it.each([
    ['the plugin', '/home/ada/.claude/plugins/cache/claude-linkedin-connector/linkedin/0.9.0/dist/index.js', 'run "claude plugin update linkedin@claude-linkedin-connector" in a terminal'],
    ['the extension', 'C:\\Users\\Ada\\Claude Extensions\\linkedin\\server\\index.cjs', 'download https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb and double-click it'],
    ['npx', 'C:\\npm-cache\\_npx\\ab12\\node_modules\\claude-linkedin-connector\\dist\\index.js', 'run "npx claude-linkedin-connector@latest setup --yes" in a terminal'],
    ['npm', '/usr/lib/node_modules/claude-linkedin-connector/dist/index.js', 'run "npm install -g claude-linkedin-connector@latest" in a terminal'],
    ['a clone', '/home/ada/connector/dist/index.js', 'run "git pull && npm ci" in /home/ada/connector'],
  ])('is as %s was installed', (_how, entry, expected) => {
    expect(howToUpdate(entry)).toBe(expected);
  });
});
