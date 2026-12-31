import { readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Drafts, MAX_DRAFTS } from '../src/auth/drafts.js';
import { tempDir } from './helpers/files.js';

let drafts: Drafts;
beforeEach(async () => {
  drafts = new Drafts(join(await tempDir('drafts'), 'drafts.json'), () => Date.UTC(2026, 11, 30));
});

describe('the file with the drafts', () => {
  it('has those saved at the same time, by several connectors', async () => {
    const other = new Drafts(drafts.path);
    const saved = await Promise.all(Array.from({ length: 10 }, (_, n) => (n % 2 ? drafts : other).save({ post: { text: `Draft ${n}` } })));
    const ids = saved.map(({ saved: { id } }) => id).sort();
    expect(new Set(ids).size).toBe(10);
    expect((await drafts.list()).map(({ id }) => id).sort()).toEqual(ids);
  });

  it('holds only so many', async () => {
    const full = Array.from({ length: MAX_DRAFTS }, (_, n) => ({ id: String(n), post: { text: 'x' }, createdAt: '2026-01-01T00:00:00.000Z' }));
    await writeFile(drafts.path, JSON.stringify({ version: 1, drafts: full }));
    await expect(drafts.save({ post: { text: 'One more' } })).rejects.toThrow('There are 100 drafts already, which is the most the connector keeps. Delete one first: linkedin_list_drafts has them.');
    // Changing one doesn't add any.
    expect(await drafts.save({ post: { text: 'Changed' } }, '7')).toEqual({
      saved: { id: '7', post: { text: 'Changed' }, createdAt: '2026-01-01T00:00:00.000Z', changedAt: '2026-12-30T00:00:00.000Z' },
      replaced: full[7],
    });
    await drafts.delete('8');
    expect(await drafts.save({ post: { text: 'One more' } })).toEqual({ saved: { id: expect.any(String), post: { text: 'One more' }, createdAt: '2026-12-30T00:00:00.000Z' } });
  });

  it('is kept when it cannot be read, as one from a newer version', async () => {
    for (const content of ['damaged', '{"version":2,"drafts":[]}']) {
      await writeFile(drafts.path, content);
      expect(await drafts.list()).toEqual([]);
      await drafts.save({ post: { text: 'New' } });
      expect(await drafts.list()).toMatchObject([{ post: { text: 'New' } }]);
      const kept = readdirSync(dirname(drafts.path)).find((name) => name.startsWith('drafts.json.unreadable-'))!;
      expect(readFileSync(join(dirname(drafts.path), kept), 'utf8')).toBe(content);
    }
  });

  it('may have entries that are no drafts, which are left out', async () => {
    const good = { id: 'a', post: { text: 'x' }, createdAt: '2026-01-01T00:00:00.000Z' };
    await writeFile(drafts.path, JSON.stringify({ version: 1, drafts: [null, 7, { ...good, id: 1 }, { ...good, post: {} }, { ...good, createdAt: undefined }, { ...good, day: 5 }, good] }));
    expect(await drafts.list()).toEqual([good]);
  });
});
