import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_KEPT_ANSWERS, StatisticsFile } from '../src/auth/statistics-file.js';
import { Freshness, StatisticsCache } from '../src/mcp/statistics-cache.js';
import { VERSION } from '../src/version.js';
import { tempDir } from './helpers/files.js';

const HOUR = 60 * 60 * 1000;
const NOON = Date.UTC(2026, 11, 30, 12);
const ADA = { accessToken: 'li-token', memberId: 'ada', scopes: [] };

let path: string;
beforeEach(async () => {
  path = join(await tempDir('statistics'), 'nested', 'statistics.json');
});

const stored = () => JSON.parse(readFileSync(path, 'utf8')) as { version: string; answers: Record<string, { at: number; answer?: unknown }> };

describe('the file with the statistics', () => {
  it('has the answers of the past hour, which only the user can read', async () => {
    const file = new StatisticsFile(path);
    expect(await file.recall('a')).toBeUndefined();
    await file.keep('a', { at: 1, answer: 5 }, 0);
    await file.keep('b', { at: 2, answer: [{ day: '2026-12-30', count: 1 }] }, 1);
    await file.keep('a', { at: 3, answer: 6 }, 1);
    expect(stored()).toEqual({ version: VERSION, answers: { b: { at: 2, answer: [{ day: '2026-12-30', count: 1 }] }, a: { at: 3, answer: 6 } } });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    await file.keep('c', { at: 4 }, 3);
    expect(Object.keys(stored().answers)).toEqual(['a', 'c']);
    expect(await new StatisticsFile(path).recall('a')).toEqual({ at: 3, answer: 6 });
  });

  it('gets those of several conversations, written together where they can be', async () => {
    const files = [new StatisticsFile(path), new StatisticsFile(path)];
    const writes = Array.from({ length: 20 }, (_, n) => files[n % 2]!.keep(`key ${n}`, { at: n, answer: n }, 0));
    // Of each conversation, all are written by the first write, which begins once they are there.
    expect(new Set(writes).size).toBe(2);
    await Promise.all(writes);
    expect(Object.keys(stored().answers)).toHaveLength(20);
  });

  it('keeps only so many, the newest', async () => {
    const file = new StatisticsFile(path);
    await Promise.all(Array.from({ length: MAX_KEPT_ANSWERS + 2 }, (_, n) => file.keep(`key ${n}`, { at: 5_000 - n, answer: n }, 0)));
    const keys = Object.keys(stored().answers);
    expect(keys).toHaveLength(1_000);
    expect([keys[0], keys.at(-1)]).toEqual(['key 999', 'key 0']);
  });

  it('counts for nothing when it is damaged, or from another version, and is then replaced', async () => {
    mkdirSync(dirname(path));
    for (const content of ['damaged', 'null', '{"answers":{"a":{"at":1}}}', '{"version":"0.0.1","answers":{"a":{"at":1}}}', JSON.stringify({ version: VERSION }), JSON.stringify({ version: VERSION, answers: { a: null, b: { at: 'x' } } })]) {
      await writeFile(path, content);
      const file = new StatisticsFile(path);
      expect(await file.recall('a'), content).toBeUndefined();
      await file.keep('c', { at: 1, answer: 1 }, 0);
      expect(stored(), content).toEqual({ version: VERSION, answers: { c: { at: 1, answer: 1 } } });
    }
  });

  it('is done without when it can be neither read nor written', async () => {
    // A folder in its place.
    mkdirSync(path, { recursive: true });
    const file = new StatisticsFile(path);
    await file.keep('a', { at: 1, answer: 1 }, 0);
    expect(await file.recall('a')).toBeUndefined();
  });
});

describe('the statistics LinkedIn gave', () => {
  /** What a conversation that starts at `time` is told when it asks for the same number as the others, of which LinkedIn then gives `count`. */
  async function asks(time: number, count: number | undefined, { refresh = false, session = ADA } = {}) {
    const freshness = new Freshness(refresh);
    const answer = await new StatisticsCache(() => time, new StatisticsFile(path)).of(session, ['sum', 'REACTION'], freshness, async () => count);
    return [answer, freshness.countedAt];
  }

  it('are given to other conversations for an hour', async () => {
    expect(await asks(NOON, 1)).toEqual([1, undefined]);
    expect(await asks(NOON, 2)).toEqual([1, '2026-12-30T12:00:00.000Z']);
    expect(await asks(NOON + HOUR - 1, 2)).toEqual([1, '2026-12-30T12:00:00.000Z']);
    expect(await asks(NOON + HOUR, 2)).toEqual([2, undefined]);
    expect(Object.values(stored().answers)).toEqual([{ at: NOON + HOUR, answer: 2 }]);
  });

  it('are asked for again for the very latest, for another account, and when the clock was turned back', async () => {
    await asks(NOON, 1);
    expect(await asks(NOON + 1, 2, { refresh: true })).toEqual([2, undefined]);
    expect(await asks(NOON + 2, 3)).toEqual([2, '2026-12-30T12:00:00.001Z']);
    expect(await asks(NOON + 2, 3, { session: { ...ADA, memberId: 'grace' } })).toEqual([3, undefined]);
    expect(await asks(NOON, 4)).toEqual([4, undefined]);
  });

  it('may be that it has none', async () => {
    expect(await asks(NOON, undefined)).toEqual([undefined, undefined]);
    expect(await asks(NOON + 1, 5)).toEqual([undefined, '2026-12-30T12:00:00.000Z']);
  });

  it('are kept without the token, where it is not known whose they are', async () => {
    await asks(NOON, 1, { session: { accessToken: 'li-token', scopes: [] } as unknown as typeof ADA });
    expect(Object.keys(stored().answers)).toEqual([expect.stringMatching(/^\["[\w-]{43}","sum","REACTION"\]$/)]);
  });
});
