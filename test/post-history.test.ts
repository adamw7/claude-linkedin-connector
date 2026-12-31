import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REMEMBERED_COMPANIES, MAX_REMEMBERED_POSTS, PostHistory } from '../src/auth/post-history.js';
import { tempDir } from './helpers/files.js';

const post = (n: number) => ({
  postUrn: `urn:li:share:${n}`,
  url: `https://www.linkedin.com/feed/update/urn:li:share:${n}/`,
  author: 'urn:li:person:abc123',
  text: `Post ${n}`,
  visibility: 'PUBLIC',
  attachment: 'none',
});

/** `item` of each number from `limit` down to 1: as many as are remembered, the last first. */
const upTo = <T>(limit: number, item: (n: number) => T): T[] => Array.from({ length: limit }, (_, index) => item(limit - index));

describe('PostHistory', () => {
  let path: string;

  beforeEach(async () => {
    path = join(await tempDir('history'), 'nested', 'posts.json');
  });

  /** Has the history remember this already: a thousand posts would take long to add one by one. */
  async function remembered(known: Record<string, unknown[]>): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, posts: [], ...known }));
  }
  const publishedAt = '2026-10-01T09:00:00.000Z';

  it('starts empty and keeps posts newest first in a user-only file', async () => {
    const history = new PostHistory(path, () => Date.parse('2026-10-18T12:00:00Z'));
    expect(await history.list()).toEqual([]);
    await history.add(post(1));
    await history.add(post(2));
    expect(await history.list()).toEqual([
      { ...post(2), publishedAt: '2026-10-18T12:00:00.000Z' },
      { ...post(1), publishedAt: '2026-10-18T12:00:00.000Z' },
    ]);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it(`forgets the oldest posts beyond ${MAX_REMEMBERED_POSTS}`, async () => {
    const history = new PostHistory(path);
    await remembered({ posts: upTo(MAX_REMEMBERED_POSTS, (n) => ({ ...post(n), publishedAt })) });
    for (const n of [1, 2]) await history.add(post(MAX_REMEMBERED_POSTS + n));
    const posts = await history.list();
    expect(posts).toHaveLength(MAX_REMEMBERED_POSTS);
    expect(posts[0]!.postUrn).toBe(`urn:li:share:${MAX_REMEMBERED_POSTS + 2}`);
    expect(posts.at(-1)!.postUrn).toBe('urn:li:share:3');
  });

  it('remembers every post when several are published at once', async () => {
    const history = new PostHistory(path);
    await Promise.all([1, 2, 3, 4, 5].map((n) => history.add(post(n))));
    expect((await history.list()).map((known) => known.postUrn).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `urn:li:share:${n}`));
  });

  it('keeps going after a failed update', async () => {
    const history = new PostHistory(path);
    // A file where the history's folder should be makes the write fail.
    await writeFile(dirname(path), 'in the way');
    await expect(history.add(post(1))).rejects.toThrow();
    await rm(dirname(path));
    await history.add(post(2));
    expect((await history.list()).map((known) => known.postUrn)).toEqual(['urn:li:share:2']);
  });

  it('lists a post once even if it is added again, as the newest', async () => {
    const history = new PostHistory(path);
    await history.add(post(1));
    await history.add(post(2));
    await history.add({ ...post(1), text: 'Again' });
    expect((await history.list()).map((known) => known.text)).toEqual(['Again', 'Post 2']);
  });

  it('changes only the post that was edited or deleted', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    for (const n of [1, 2, 3]) await history.add(post(n));
    clock = Date.parse('2026-10-02T09:00:00Z');
    await history.edited('urn:li:share:2', 'Post 2, fixed');
    await history.deleted('urn:li:share:3');
    expect(await history.list()).toEqual([
      { ...post(2), text: 'Post 2, fixed', publishedAt: '2026-10-01T09:00:00.000Z', editedAt: '2026-10-02T09:00:00.000Z' },
      { ...post(1), publishedAt: '2026-10-01T09:00:00.000Z' },
    ]);
  });

  it('remembers comments, the last made, changed or deleted first', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    const comment = (n: number) => ({ id: `${n}`, postUrn: 'urn:li:share:1', url: `https://www.linkedin.com/${n}`, actor: 'urn:li:person:abc123' });
    expect(await history.comments()).toEqual([]);
    await history.commented({ ...comment(1), text: 'One' });
    await history.commented({ ...comment(2), text: 'Two' });
    clock = Date.parse('2026-10-02T09:00:00Z');
    // What is known of a comment stays, however it is named now.
    await history.commentEdited({ ...comment(1), url: 'https://www.linkedin.com/other', text: 'One, fixed' });
    await history.commentEdited({ ...comment(3), text: 'Elsewhere' });
    await history.commentDeleted(comment(2));
    const [first, second] = ['2026-10-01T09:00:00.000Z', '2026-10-02T09:00:00.000Z'];
    const remembered = [comment(2), { ...comment(3), text: 'Elsewhere', editedAt: second }, { ...comment(1), text: 'One, fixed', commentedAt: first, editedAt: second }];
    expect(await history.comments()).toEqual(remembered);
    // Posts leave them alone, and they leave posts alone.
    await history.add(post(1));
    expect(await history.comments()).toEqual(remembered);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 1, posts: await history.list(), comments: remembered });
  });

  it(`forgets the oldest comments beyond ${MAX_REMEMBERED_POSTS}, and no posts for them`, async () => {
    const history = new PostHistory(path);
    const comment = (n: number) => ({ id: `${n}`, postUrn: 'urn:li:share:1', url: `https://www.linkedin.com/${n}`, actor: 'urn:li:person:abc123', text: `${n}` });
    await remembered({ posts: [{ ...post(1), publishedAt }], comments: upTo(MAX_REMEMBERED_POSTS, comment) });
    for (const n of [1, 2]) await history.commented(comment(MAX_REMEMBERED_POSTS + n));
    const ids = (await history.comments()).map(({ id }) => id);
    expect(ids).toHaveLength(MAX_REMEMBERED_POSTS);
    expect([ids[0], ids.at(-1)]).toEqual([`${MAX_REMEMBERED_POSTS + 2}`, '3']);
    expect(await history.list()).toHaveLength(1);
  });

  it(`forgets the companies tagged longest ago beyond ${MAX_REMEMBERED_COMPANIES}`, async () => {
    const history = new PostHistory(path);
    const company = (n: number) => ({ name: `Company ${n}`, organization: `urn:li:organization:${n}` });
    await remembered({ companies: upTo(MAX_REMEMBERED_COMPANIES, (n) => ({ ...company(n), taggedAt: new Date(Date.parse(publishedAt) + n).toISOString() })) });
    await history.add({ ...post(1), text: 'With @[Company 0](urn:li:organization:0)' });
    const organizations = (await history.companies()).map(({ organization }) => organization);
    expect(organizations).toHaveLength(MAX_REMEMBERED_COMPANIES);
    expect([organizations[0], organizations.at(-1)]).toEqual(['urn:li:organization:0', 'urn:li:organization:2']);
  });

  it('knows until when the comments on a post are gone, by the last thing that was done to it', async () => {
    let now = '2026-10-01T09:00:00.000Z';
    const history = new PostHistory(path, () => Date.parse(now));
    expect(await history.commentsGone()).toEqual(new Map());
    const comment = (n: number) => ({ id: `${n}`, postUrn: `urn:li:share:${n}`, url: `https://www.linkedin.com/${n}`, actor: 'urn:li:person:abc123' });
    for (const n of [1, 2, 3]) await history.commented({ ...comment(n), text: 'Hi' });
    await history.commentsDeleted('urn:li:share:1');
    await history.commentsDeleted('urn:li:share:2');
    await history.edited('urn:li:share:3', 'Still there');
    now = '2026-10-02T09:00:00.000Z';
    await history.commentsDeleted('urn:li:share:1');
    await history.deleted('urn:li:share:2');
    expect(await history.commentsGone()).toEqual(new Map([['urn:li:share:1', now], ['urn:li:share:2', now]]));
    expect((await history.comments()).map(({ id, text }) => [id, text])).toEqual([['3', 'Hi'], ['2', undefined], ['1', undefined]]);
    expect(JSON.parse(await readFile(path, 'utf8')).cleared).toEqual([
      { postUrn: 'urn:li:share:1', clearedAt: now },
      { postUrn: 'urn:li:share:2', clearedAt: '2026-10-01T09:00:00.000Z' },
    ]);
  });

  it(`remembers when comments were turned off for ${MAX_REMEMBERED_POSTS} posts, and ignores what it cannot read of that`, async () => {
    const clearedAt = '2026-10-01T09:00:00.000Z';
    const cleared = (n: number) => ({ postUrn: `urn:li:share:${n}`, clearedAt });
    await remembered({ cleared: upTo(MAX_REMEMBERED_POSTS, cleared) });
    const history = new PostHistory(path);
    await history.commentsDeleted(`urn:li:share:${MAX_REMEMBERED_POSTS + 1}`);
    const gone = await history.commentsGone();
    expect(gone.size).toBe(MAX_REMEMBERED_POSTS);
    expect([gone.has('urn:li:share:1'), gone.has('urn:li:share:2'), gone.has(`urn:li:share:${MAX_REMEMBERED_POSTS + 1}`)]).toEqual([false, true, true]);
    await remembered({ cleared: [null, { postUrn: 'urn:li:share:1' }, { clearedAt }, cleared(2)] });
    expect(await history.commentsGone()).toEqual(new Map([['urn:li:share:2', clearedAt]]));
  });

  it('leaves out comments it cannot make sense of', async () => {
    const history = new PostHistory(path);
    await history.add(post(1));
    const good = { id: '1', postUrn: 'urn:li:share:1', url: 'https://www.linkedin.com/1', actor: 'urn:li:person:abc123' };
    const without = (key: keyof typeof good) => ({ ...good, [key]: undefined });
    await writeFile(path, JSON.stringify({ version: 1, posts: [], comments: [null, 1, without('id'), without('postUrn'), without('url'), without('actor'), { ...good, text: 1 }, good, { ...good, text: 'Hi' }] }));
    expect(await history.comments()).toEqual([good, { ...good, text: 'Hi' }]);
    await writeFile(path, JSON.stringify({ version: 1, posts: [], comments: 'none' }));
    expect(await history.comments()).toEqual([]);
  });

  it('keeps a post LinkedIn never confirmed apart, until it is published or refused after all', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    const { postUrn: _urn, url: _url, ...first } = post(1);
    const { postUrn: _urn2, url: _url2, ...second } = post(2);
    const id = await history.attempt(first);
    clock += 1000;
    const other = await history.attempt(second);
    expect(other).not.toBe(id);
    expect(await history.list()).toEqual([]);
    expect(await history.unconfirmed()).toEqual([
      { id: other, ...second, attemptedAt: '2026-10-01T09:00:01.000Z' },
      { id, ...first, attemptedAt: '2026-10-01T09:00:00.000Z' },
    ]);
    // Changes to other posts leave them alone.
    await history.add(post(3));
    await history.edited('urn:li:share:3', 'Edited');
    await history.deleted('urn:li:share:3');
    expect((await new PostHistory(path, () => clock).unconfirmed()).map(({ text }) => text)).toEqual(['Post 2', 'Post 1']);

    await history.refused(other);
    expect((await history.unconfirmed()).map(({ text }) => text)).toEqual(['Post 1']);
    // The same text by someone else says nothing about it.
    await history.add({ ...post(4), text: 'Post 1', author: 'urn:li:organization:7' });
    expect(await history.unconfirmed()).toHaveLength(1);
    await history.add(post(1));
    expect(await history.unconfirmed()).toEqual([]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 1, posts: await history.list(), changes: await history.changes() });
  });

  it('learns from the refusal of a duplicate that an earlier attempt published the post', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    const later = (ms: number) => (clock += ms);
    const { postUrn, url, ...details } = post(1);
    await history.add(post(2));
    later(1000);
    await history.attempt(details);
    later(1000);
    // Neither is the same post: other text, and another author.
    await history.attempt({ ...details, text: 'Post 9' });
    await history.attempt({ ...details, author: 'urn:li:organization:7' });
    await history.add(post(3));
    later(1000);
    await history.duplicate(await history.attempt(details), { postUrn, url });
    const known = [
      { ...post(3), publishedAt: '2026-10-01T09:00:02.000Z' },
      { ...post(1), publishedAt: '2026-10-01T09:00:01.000Z' },
      { ...post(2), publishedAt: '2026-10-01T09:00:00.000Z' },
    ];
    expect(await history.list()).toEqual(known);
    const others = (await history.unconfirmed()).map(({ author, text }) => [author, text]);
    expect(others).toEqual([['urn:li:organization:7', 'Post 1'], ['urn:li:person:abc123', 'Post 9']]);

    // It is known now, as is when it was published. A post nobody attempted from here wasn't published from here either.
    await history.attempt(details);
    await history.duplicate(await history.attempt(details), { postUrn, url });
    await history.duplicate(await history.attempt({ ...details, text: 'By hand' }), post(5));
    expect(await history.list()).toEqual(known);
    expect(await history.unconfirmed()).toHaveLength(2);
  });

  it('remembers no more posts than usual when it learns of one', async () => {
    const history = new PostHistory(path);
    const { postUrn, url, ...details } = post(0);
    const second = (n: number) => new Date(Date.parse(publishedAt) + n * 1000).toISOString();
    await remembered({
      posts: upTo(MAX_REMEMBERED_POSTS, (n) => ({ ...post(n), publishedAt: second(2 * n) })),
      // After the first post and before the second.
      unconfirmed: [{ id: 'a', ...details, attemptedAt: second(3) }],
    });
    await history.duplicate(await history.attempt(details), { postUrn, url });
    const urns = (await history.list()).map((known) => known.postUrn);
    expect(urns).toHaveLength(MAX_REMEMBERED_POSTS);
    expect(urns.slice(-2)).toEqual(['urn:li:share:2', 'urn:li:share:0']);
  });

  it('forgets unconfirmed posts after 30 days, and beyond 20', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    const { postUrn: _urn, url: _url, ...details } = post(1);
    for (let n = 1; n <= 21; n++) await history.attempt({ ...details, text: `Post ${n}` });
    const texts = async () => (await history.unconfirmed()).map(({ text }) => text);
    expect(await texts()).toEqual(Array.from({ length: 20 }, (_, index) => `Post ${21 - index}`));
    clock += 30 * 24 * 60 * 60 * 1000;
    expect(await texts()).toHaveLength(20);
    clock += 1;
    expect(await texts()).toEqual([]);
  });

  it('ignores unconfirmed posts it cannot read', async () => {
    const dir = await tempDir('history');
    const history = new PostHistory(join(dir, 'posts.json'));
    const valid = { id: 'a', author: 'urn:li:person:1', text: 'Hi', visibility: 'PUBLIC', attachment: 'none', attemptedAt: new Date().toISOString() };
    const unconfirmed = [valid, null, { ...valid, id: 7 }, { ...valid, text: undefined }, { ...valid, attemptedAt: 1 }, { ...valid, attemptedAt: 'soon' }];
    await writeFile(history.path, JSON.stringify({ version: 1, posts: [], unconfirmed }));
    expect(await history.unconfirmed()).toEqual([valid]);
    await writeFile(history.path, JSON.stringify({ version: 1, posts: [], unconfirmed: 'none' }));
    expect(await history.unconfirmed()).toEqual([]);
  });

  it('remembers what was done to posts it does not know, and to those deleted, which an export may still have', async () => {
    let clock = Date.parse('2026-10-01T09:00:00Z');
    const history = new PostHistory(path, () => clock);
    expect(await history.changes()).toEqual([]);
    await history.add(post(1));
    await history.edited('urn:li:share:8', 'First');
    await history.edited('urn:li:share:9', 'Other');
    clock += 1000;
    await history.edited('urn:li:share:8', 'Second');
    await history.deleted('urn:li:share:1');
    const changes = [
      { postUrn: 'urn:li:share:1', changedAt: '2026-10-01T09:00:01.000Z' },
      { postUrn: 'urn:li:share:8', text: 'Second', changedAt: '2026-10-01T09:00:01.000Z' },
      { postUrn: 'urn:li:share:9', text: 'Other', changedAt: '2026-10-01T09:00:00.000Z' },
    ];
    expect(await new PostHistory(path).changes()).toEqual(changes);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ version: 1, posts: [], changes });
    await history.deleted('urn:li:share:8');
    expect((await history.changes()).map(({ postUrn, text }) => [postUrn, text])).toEqual([['urn:li:share:8', undefined], ['urn:li:share:1', undefined], ['urn:li:share:9', 'Other']]);
  });

  it('knows what a post says, whether it was published or only edited here', async () => {
    const history = new PostHistory(path);
    expect(await history.textOf('urn:li:share:1')).toBeUndefined();
    await history.add(post(1));
    await history.edited('urn:li:share:9', 'New text');
    expect([await history.textOf('urn:li:share:1'), await history.textOf('urn:li:share:9'), await history.textOf('urn:li:share:7')]).toEqual(['Post 1', 'New text', undefined]);
    await history.deleted('urn:li:share:1');
    expect(await history.textOf('urn:li:share:1')).toBeUndefined();
  });

  it(`keeps what an edited post says once there are ${MAX_REMEMBERED_POSTS} newer ones, and as many changes`, async () => {
    const history = new PostHistory(path, () => Date.parse(publishedAt));
    await remembered({ posts: upTo(MAX_REMEMBERED_POSTS, (n) => ({ ...post(n), publishedAt })) });
    await history.edited('urn:li:share:2', 'Post 2, fixed');
    // This makes it forget the first, which nobody edited. The second is still among the posts, so not a change to another.
    await history.add(post(MAX_REMEMBERED_POSTS + 1));
    expect(JSON.parse(await readFile(path, 'utf8'))).not.toHaveProperty('changes');
    await history.add(post(MAX_REMEMBERED_POSTS + 2));
    expect(await history.changes()).toEqual([{ postUrn: 'urn:li:share:2', text: 'Post 2, fixed', changedAt: publishedAt }]);
    await remembered({ changes: upTo(MAX_REMEMBERED_POSTS, (n) => ({ postUrn: `urn:li:ugcPost:${n}`, text: 'x', changedAt: publishedAt })) });
    await history.edited('urn:li:ugcPost:0', 'x');
    const urns = (await history.changes()).map(({ postUrn }) => postUrn);
    expect(urns).toHaveLength(MAX_REMEMBERED_POSTS);
    expect([urns[0], urns.at(-1)]).toEqual(['urn:li:ugcPost:0', 'urn:li:ugcPost:2']);
  });

  it('ignores changes it cannot read', async () => {
    const history = new PostHistory(join(await tempDir('history'), 'posts.json'));
    const valid = [{ postUrn: 'urn:li:share:1', changedAt: 'x' }, { postUrn: 'urn:li:share:2', text: 'Hi', changedAt: 'x' }];
    await writeFile(history.path, JSON.stringify({ version: 1, posts: [], changes: [...valid, null, { postUrn: 7, changedAt: 'x' }, { postUrn: 'urn:li:share:3' }, { ...valid[0], text: 7 }] }));
    expect(await history.changes()).toEqual(valid);
    await writeFile(history.path, JSON.stringify({ version: 1, posts: [], changes: 'none' }));
    expect(await history.changes()).toEqual([]);
  });

  it('ignores corrupt and unknown files and entries', async () => {
    const dir = await tempDir('history');
    const file = join(dir, 'posts.json');
    const history = new PostHistory(file);
    await writeFile(file, '{not json');
    expect(await history.list()).toEqual([]);
    await writeFile(file, JSON.stringify({ version: 2, posts: [post(1)] }));
    expect(await history.list()).toEqual([]);
    const valid = { ...post(1), publishedAt: '2026-10-18T12:00:00.000Z' };
    const { text: _text, ...withoutText } = { ...post(2), publishedAt: '2026-10-18T12:00:00.000Z' };
    await writeFile(file, JSON.stringify({ version: 1, posts: [valid, { ...valid, postUrn: 7 }, withoutText, post(3), null, 'urn:li:share:4'] }));
    expect((await history.list()).map((known) => known.postUrn)).toEqual(['urn:li:share:1']);
    await writeFile(file, JSON.stringify({ version: 1, posts: 'not a list' }));
    expect(await history.list()).toEqual([]);
  });

  it('remembers posts published at once by separate connectors', async () => {
    const histories = [1, 2, 3, 4].map(() => new PostHistory(path));
    await Promise.all(histories.map((history, index) => history.add(post(index + 1))));
    expect((await histories[0]!.list()).map((known) => known.postUrn).sort()).toEqual([1, 2, 3, 4].map((n) => `urn:li:share:${n}`));
  });

  it('sets a file it cannot read aside instead of overwriting it, once there is something to write', async () => {
    const history = new PostHistory(path, () => 1234);
    await history.add(post(1));
    await writeFile(path, '{"version": 1, "posts": [{');
    expect(await history.list()).toEqual([]);
    expect(await readdir(dirname(path))).toEqual(['posts.json']);
    await history.add(post(2));
    expect((await history.list()).map((known) => known.postUrn)).toEqual(['urn:li:share:2']);
    expect((await readdir(dirname(path))).sort()).toEqual(['posts.json', 'posts.json.unreadable-1234']);
    expect(await readFile(`${path}.unreadable-1234`, 'utf8')).toBe('{"version": 1, "posts": [{');
  });
});
