import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PostHistory } from '../../src/auth/post-history.js';
import { commentLink, COMMENTS_CSV } from '../helpers/comments.js';
import { CONNECTIONS_CSV } from '../helpers/connections.js';
import { ALL_SCOPES, ARCHIVE, call, failsWith, files, folderWith, type Harness, harness, newHistory, offeredTools, PAGE_SCOPES, photo, web, withWebAndFiles } from '../helpers/connector.js';
import { tempDir } from '../helpers/files.js';
import { SHARES_CSV } from '../helpers/shares.js';
import { zipArchive } from '../helpers/zip.js';

withWebAndFiles();

describe('post history', () => {
  it('is listed 10 at a time, and 100 at most', async () => {
    const tools = await offeredTools(await harness({ history: await newHistory() }));
    for (const [name, what] of [['linkedin_list_posts', 'posts'], ['linkedin_list_comments', 'comments']] as const) {
      expect(tools[name]!.inputSchema.properties!.limit).toEqual({ type: 'integer', minimum: 1, maximum: 100, default: 10, description: `Maximum ${what} to return.` });
    }
  });

  let historyFile: string;
  let clock: number;
  const at = (iso: string) => {
    clock = Date.parse(iso);
  };
  const withHistory = async (options: { scopes?: string[] } = {}) => harness({ ...options, history: new PostHistory(historyFile, () => clock) });
  /** The texts of the posts it lists, given `args`. */
  const texts = async (h: Harness, args = {}) => (await call(h, 'linkedin_list_posts', args)).data!.posts.map((post: { text: string }) => post.text) as string[];

  beforeEach(async () => {
    historyFile = join(await tempDir('history'), 'posts.json');
    at('2026-01-01T12:00:00Z');
  });

  it('is offered, and mentioned to Claude, only when there is a history', async () => {
    const h = await withHistory();
    expect(await offeredTools(h)).toHaveProperty('linkedin_list_posts');
    expect(h.client.getInstructions()).toContain('find it with linkedin_list_posts');
    expect((await harness()).client.getInstructions()).not.toContain('linkedin_list_posts');
  });

  it('is where Claude checks whether a post that timed out went out, before posting again', async () => {
    const timedOut = 'If linkedin_create_post times out, the post may have been published anyway: ';
    expect((await withHistory()).client.getInstructions()).toContain(
      `${timedOut}check linkedin_list_posts, and if it is among the unconfirmed ones there, ask the user to look on LinkedIn before trying again, so it isn't published twice.`,
    );
    expect((await harness({ mode: 'remote' })).client.getInstructions()).toContain(
      `${timedOut}ask the user to look on LinkedIn before trying again, so it isn't published twice.`,
    );
  });

  it('remembers published posts, follows edits and forgets deleted ones', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    const first = (await call(h, 'linkedin_create_post', { text: 'Launch day (finally)!' })).data!;
    at('2026-10-02T09:00:00Z');
    const second = (await call(h, 'linkedin_create_post', { text: 'Slides', document: { source: `${web.url}/talk.pdf` }, visibility: 'CONNECTIONS' })).data!;

    expect((await call(h, 'linkedin_list_posts')).data).toEqual({
      matched: 2,
      posts: [
        {
          postUrn: second.postUrn,
          url: second.url,
          author: 'urn:li:person:abc123',
          text: 'Slides',
          visibility: 'CONNECTIONS',
          attachment: 'document',
          publishedAt: '2026-10-02T09:00:00.000Z',
        },
        {
          postUrn: first.postUrn,
          url: first.url,
          author: 'urn:li:person:abc123',
          text: 'Launch day (finally)!',
          visibility: 'PUBLIC',
          attachment: 'none',
          publishedAt: '2026-10-01T09:00:00.000Z',
        },
      ],
    });

    at('2026-10-03T09:00:00Z');
    expect((await call(h, 'linkedin_edit_post', { post: first.url, text: 'Launch day!' })).isError).toBe(false);
    expect((await call(h, 'linkedin_delete_post', { post: second.postUrn })).isError).toBe(false);
    expect((await call(h, 'linkedin_list_posts')).data).toEqual({
      matched: 1,
      posts: [expect.objectContaining({ postUrn: first.postUrn, text: 'Launch day!', editedAt: '2026-10-03T09:00:00.000Z' })],
    });
    expect(JSON.parse(await readFile(historyFile, 'utf8'))).toMatchObject({ version: 1, posts: [{ postUrn: first.postUrn }] });
  });

  it('gives back the text of a deleted post it remembers, which nobody could look up any more', async () => {
    const h = await withHistory();
    const { postUrn } = (await call(h, 'linkedin_create_post', { text: 'Launch day' })).data!;
    await call(h, 'linkedin_create_post', { text: 'Slides' });
    expect((await call(h, 'linkedin_delete_post', { post: postUrn })).data).toEqual({ deleted: true, postUrn, text: 'Launch day' });
    expect((await call(h, 'linkedin_delete_post', { post: 'urn:li:share:42' })).data).toEqual({ deleted: true, postUrn: 'urn:li:share:42' });
  });

  it('gives back what an edited post it remembers said before, so that the edit can be undone', async () => {
    const h = await withHistory();
    const { postUrn, url } = (await call(h, 'linkedin_create_post', { text: 'Launch (day)' })).data!;
    const edited = async (post: string, text: string) => (await call(h, 'linkedin_edit_post', { post, text })).data;
    expect(await edited(postUrn, 'Launch week')).toEqual({ updated: true, postUrn, url, previousText: 'Launch (day)' });
    expect(await edited(url, 'Launch month')).toEqual({ updated: true, postUrn, url, previousText: 'Launch week' });
    expect(await edited('urn:li:share:42', 'Hi')).toEqual({ updated: true, postUrn: 'urn:li:share:42', url: 'https://www.linkedin.com/feed/update/urn:li:share:42/' });
  });

  it('finds posts by their text and limits how many it returns', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    for (const text of ['Hiring in Łódź', 'Our Q3 results', 'Hiring in Kraków']) await call(h, 'linkedin_create_post', { text });
    expect(await texts(h, { query: 'HIRING IN LODZ' })).toEqual(['Hiring in Łódź']);
    const limited = (await call(h, 'linkedin_list_posts', { query: 'hiring', limit: 1 })).data;
    expect(limited).toEqual({ matched: 2, posts: [expect.objectContaining({ text: 'Hiring in Kraków' })] });
  });

  it('finds posts by words that are apart or in another order', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    for (const text of ['Announcing the release of version 2.0!', 'Release party on Friday']) await call(h, 'linkedin_create_post', { text });
    expect(await texts(h, { query: '2.0 release' })).toEqual(['Announcing the release of version 2.0!']);
    expect(await texts(h, { query: 'release' })).toHaveLength(2);
    expect(await texts(h, { query: '2.0 party' })).toEqual([]);
  });

  it('finds words from their start only, except in scripts without spaces between them', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    for (const text of ['We said it again: email me about training', '#AI is changing hiring', '我们发布了新产品']) await call(h, 'linkedin_create_post', { text });
    expect(await texts(h, { query: 'AI' })).toEqual(['#AI is changing hiring']);
    expect(await texts(h, { query: 'hir chang' })).toEqual(['#AI is changing hiring']);
    expect(await texts(h, { query: '产品' })).toEqual(['我们发布了新产品']);
  });

  it("finds posts by the day they were published in the user's time zone", async () => {
    const h = await withHistory();
    // Half past midnight on 1 November in Warsaw, the tests' time zone (vitest.config.ts).
    for (const [time, text] of [['2026-10-31T12:00:00Z', 'October'], ['2026-10-31T23:30:00Z', 'First'], ['2026-11-09T12:00:00Z', 'Ninth']] as const) {
      at(time);
      await call(h, 'linkedin_create_post', { text });
    }
    expect(await texts(h, { publishedAfter: '2026-11-01' })).toEqual(['Ninth', 'First']);
    expect(await texts(h, { publishedBefore: '2026-11-01' })).toEqual(['First', 'October']);
    expect(await texts(h, { publishedAfter: '2026-11-02', publishedBefore: '2026-11-09' })).toEqual(['Ninth']);
    expect(await call(h, 'linkedin_list_posts', { publishedAfter: '2026-11-09', publishedBefore: '2026-11-02' })).toEqual(failsWith(
      'publishedAfter (2026-11-09) is later than publishedBefore (2026-11-02), so nothing can match. Swap the dates.',
    ));
  });

  it('refuses a filter it does not have, rather than returning every post', async () => {
    const { isError, text } = await call(await withHistory(), 'linkedin_list_posts', { since: '2026-10-01' });
    expect(isError).toBe(true);
    expect(text).toContain('Unrecognized key: "since"');
  });

  it('remembers who published a post as a Page', async () => {
    const h = await withHistory({ scopes: PAGE_SCOPES });
    await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183' });
    expect((await call(h, 'linkedin_list_posts')).data!.posts[0]).toMatchObject({ author: 'urn:li:organization:2414183' });
  });

  it('never fails a published post because the history cannot be written', async () => {
    const h = await harness({ history: new PostHistory(join(files, 'photo.png', 'posts.json')) });
    const result = await call(h, 'linkedin_create_post', { text: 'Still published' });
    expect(result).toMatchObject({ isError: false, data: { postUrn: expect.stringMatching(/^urn:li:share:/) } });
    expect((await call(h, 'linkedin_edit_post', { post: result.data!.postUrn, text: 'Edited' })).isError).toBe(false);
    expect((await call(h, 'linkedin_delete_post', { post: result.data!.postUrn })).isError).toBe(false);
  });

  it('keeps a post as it was when editing or deleting it fails', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    const { postUrn } = (await call(h, 'linkedin_create_post', { text: 'Original' })).data!;
    h.linkedin.refuse('/rest/posts/', 403, 'Not enough permissions');
    at('2026-10-02T09:00:00Z');
    expect((await call(h, 'linkedin_edit_post', { post: postUrn, text: 'Changed' })).isError).toBe(true);
    expect((await call(h, 'linkedin_delete_post', { post: postUrn })).isError).toBe(true);
    expect((await call(h, 'linkedin_list_posts')).data).toEqual({
      matched: 1,
      posts: [expect.objectContaining({ postUrn, text: 'Original', publishedAt: '2026-10-01T09:00:00.000Z' })],
    });
    expect((await call(h, 'linkedin_list_posts')).data!.posts[0].editedAt).toBeUndefined();
  });

  it('lists a post LinkedIn never confirmed, until it is published after all', async () => {
    const h = await withHistory();
    let answer: (() => Response) | undefined;
    h.linkedin.on('POST /rest/posts', () => answer?.());
    const post = { author: 'urn:li:person:abc123', visibility: 'CONNECTIONS', attachment: 'none' };
    const publish = async (text: string) => (await call(h, 'linkedin_create_post', { text, visibility: 'CONNECTIONS' })).isError;
    const list = async (args = {}) => (await call(h, 'linkedin_list_posts', args)).data;

    at('2026-10-01T09:00:00Z');
    answer = () => Response.json({ message: 'Gateway Timeout' }, { status: 504 });
    expect(await publish('Launch day')).toBe(true);
    at('2026-10-02T09:00:00Z');
    // Accepted, without saying as what.
    answer = () => new Response(null, { status: 201 });
    expect(await publish('Slides')).toBe(true);
    const [launch, slides] = [
      { ...post, text: 'Launch day', attemptedAt: '2026-10-01T09:00:00.000Z' },
      { ...post, text: 'Slides', attemptedAt: '2026-10-02T09:00:00.000Z' },
    ];
    expect(await list()).toEqual({ matched: 0, posts: [], unconfirmed: [slides, launch] });
    expect(await list({ query: 'launch' })).toEqual({ matched: 0, posts: [], unconfirmed: [launch] });
    expect(await list({ publishedAfter: '2026-10-02' })).toEqual({ matched: 0, posts: [], unconfirmed: [slides] });

    // Refusals say that nothing was published, this time.
    for (const status of [422, 503]) {
      answer = () => Response.json({ message: 'No' }, { status });
      expect(await publish('Refused')).toBe(true);
    }
    expect((await list())!.unconfirmed).toEqual([slides, launch]);

    answer = undefined;
    expect(await publish('Launch day')).toBe(false);
    expect(await list()).toEqual({ matched: 1, posts: [expect.objectContaining({ text: 'Launch day' })], unconfirmed: [slides] });
  });

  it('lists a post LinkedIn never confirmed as published once it refuses the same one as a duplicate of it', async () => {
    const h = await withHistory();
    let answer = () => Response.json({ message: 'Gateway Timeout' }, { status: 504 });
    h.linkedin.on('POST /rest/posts', () => answer());
    const publish = async () => (await call(h, 'linkedin_create_post', { text: 'Launch day' })).text;
    const list = async () => (await call(h, 'linkedin_list_posts')).data;
    at('2026-10-01T09:00:00Z');
    await publish();
    at('2026-10-02T09:00:00Z');
    const post = { author: 'urn:li:person:abc123', text: 'Launch day', visibility: 'PUBLIC', attachment: 'none' };
    // Without the post's URN, or with the one of its activity, which can't be used to edit or delete it, the user still has to look for it.
    for (const message of ['Duplicate post', 'Content is a duplicate of urn:li:activity:42']) {
      answer = () => Response.json({ message }, { status: 422 });
      expect(await publish()).toMatch(/^LinkedIn didn't publish the post, because the same one was published before/);
      expect(await list()).toEqual({ matched: 0, posts: [], unconfirmed: [{ ...post, attemptedAt: '2026-10-01T09:00:00.000Z' }] });
    }
    for (const postUrn of ['urn:li:share:42', 'urn:li:ugcPost:43']) {
      answer = () => Response.json({ message: 'Gateway Timeout' }, { status: 504 });
      await publish();
      answer = () => Response.json({ message: `Content is a duplicate of ${postUrn}` }, { status: 422 });
      await publish();
      const { posts, unconfirmed } = (await list())!;
      expect(posts.find((known: { postUrn: string }) => known.postUrn === postUrn)).toEqual({
        ...post,
        postUrn,
        url: `https://www.linkedin.com/feed/update/${postUrn}/`,
        publishedAt: '2026-10-02T09:00:00.000Z',
      });
      expect(unconfirmed).toBeUndefined();
    }
  });

  it('notes a post before sending it, as the connector may be stopped before LinkedIn answers', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    let noted: unknown;
    h.linkedin.on('POST /rest/posts', async () => {
      noted = JSON.parse(await readFile(historyFile, 'utf8'));
      return undefined;
    });
    await call(h, 'linkedin_create_post', { text: 'Launch day' });
    const attempt = { author: 'urn:li:person:abc123', text: 'Launch day', visibility: 'PUBLIC', attachment: 'none', attemptedAt: '2026-10-01T09:00:00.000Z' };
    expect(noted).toEqual({ version: 1, posts: [], unconfirmed: [{ id: expect.any(String), ...attempt }] });
  });

  it('returns the 10 newest posts unless asked for more', async () => {
    const h = await withHistory();
    at('2026-10-01T09:00:00Z');
    for (let n = 1; n <= 12; n++) await call(h, 'linkedin_create_post', { text: `Post ${n}` });
    expect(await texts(h)).toEqual(['Post 12', 'Post 11', 'Post 10', 'Post 9', 'Post 8', 'Post 7', 'Post 6', 'Post 5', 'Post 4', 'Post 3']);
    expect(await texts(h, { limit: 12 })).toHaveLength(12);
    expect((await call(h, 'linkedin_list_posts', { query: '  ' })).data).toMatchObject({ matched: 12 });
    expect((await call(h, 'linkedin_list_posts', { limit: 0 })).isError).toBe(true);
  });

  it('remembers what each post carried', async () => {
    const h = await withHistory();
    await call(h, 'linkedin_create_post', { text: 'Link', article: { url: `${web.url}/article` } });
    await call(h, 'linkedin_create_post', { text: 'Pic', images: [photo()] });
    await call(h, 'linkedin_create_post', { text: 'Album', images: [photo(), photo()] });
    const posts = (await call(h, 'linkedin_list_posts')).data!.posts as Array<{ text: string; attachment: string }>;
    expect(posts.map(({ text, attachment }) => [text, attachment])).toEqual([
      ['Album', 'images'],
      ['Pic', 'image'],
      ['Link', 'article'],
    ]);
  });

  it('points the edit and delete tools at it only when there is one', async () => {
    const withList = await offeredTools(await withHistory());
    const without = await offeredTools(await harness());
    for (const name of ['linkedin_edit_post', 'linkedin_delete_post']) {
      expect(withList[name]!.description).toContain('linkedin_list_posts (which finds posts from earlier conversations)');
      expect(without[name]!.description).toContain('Accepts the post URN returned by linkedin_create_post or the post URL.');
      expect(without[name]!.description).not.toContain('linkedin_list_posts');
    }
  });

  it('does not remember posts that failed', async () => {
    const h = await withHistory();
    h.linkedin.refuse('POST /rest/posts', 422, 'Duplicate');
    expect((await call(h, 'linkedin_create_post', { text: 'Twice' })).isError).toBe(true);
    expect((await call(h, 'linkedin_list_posts')).data).toEqual({ matched: 0, posts: [] });
  });
});

describe('linkedin_list_posts with an export', () => {
  const [HIRING, RESULTS, PICTURE] = ['urn:li:share:7300000000000000003', 'urn:li:ugcPost:7300000000000000002', 'urn:li:share:7300000000000000001'] as const;
  /** A connector whose folder has these files, the first the newest. */
  const withExports = async (exports: Record<string, string | Buffer>) => {
    const folder = await folderWith(exports);
    const h = await harness({ history: await newHistory(), localFileDirs: [folder] });
    const list = async (args = {}) => (await call(h, 'linkedin_list_posts', args)).data!;
    return { h, folder, list, urns: async (args = {}) => (await list(args)).posts.map((post: { postUrn: string }) => post.postUrn) as string[] };
  };
  const archive = () => zipArchive({ 'Connections.csv': CONNECTIONS_CSV, 'Shares.csv': SHARES_CSV });

  it('finds posts published elsewhere too, newest first, and says how old the export is', async () => {
    const { h, folder, list } = await withExports({ [ARCHIVE]: archive() });
    const { postUrn } = (await call(h, 'linkedin_create_post', { text: 'From Claude' })).data!;
    expect(await list()).toEqual({
      matched: 4,
      posts: [
        expect.objectContaining({ postUrn, text: 'From Claude' }),
        {
          postUrn: HIRING,
          url: `https://www.linkedin.com/feed/update/${HIRING}/`,
          text: 'Hiring in Łódź!\n\nTwo "senior" roles, one team.\nApply by Friday',
          publishedAt: '2026-03-02T08:30:15.000Z',
          fromExport: true,
        },
        expect.objectContaining({ postUrn: RESULTS, fromExport: true }),
        expect.objectContaining({ postUrn: PICTURE, text: '' }),
      ],
      export: { file: join(folder, ARCHIVE), latestPostAt: '2026-03-02T08:30:15.000Z' },
    });
    expect((await list()).posts[0]).not.toHaveProperty('fromExport');
  });

  it('applies the filters to them', async () => {
    const { urns } = await withExports({ [ARCHIVE]: archive() });
    expect(await urns({ query: 'lodz senior' })).toEqual([HIRING]);
    expect(await urns({ publishedBefore: '2025-12-31' })).toEqual([RESULTS, PICTURE]);
    expect(await urns({ publishedAfter: '2025-01-01', publishedBefore: '2025-12-31' })).toEqual([RESULTS]);
    expect(await urns({ limit: 1 })).toEqual([HIRING]);
  });

  it('has a post without a date last, and in no period', async () => {
    const { urns } = await withExports({ 'Shares.csv': `Date,ShareLink,ShareCommentary\n,urn:li:share:1,Undated\n2026-01-02 10:00:00,urn:li:share:2,Dated` });
    expect(await urns()).toEqual(['urn:li:share:2', 'urn:li:share:1']);
    expect(await urns({ publishedAfter: '2020-01-01' })).toEqual(['urn:li:share:2']);
  });

  it('keeps an edit made here, which the export does not have, for the next one', async () => {
    const { h, list } = await withExports({ [ARCHIVE]: archive() });
    expect((await call(h, 'linkedin_edit_post', { post: RESULTS, text: 'Our Q3 results, corrected' })).data!.previousText).toBeUndefined();
    expect((await list({ query: 'q3' })).posts).toEqual([
      expect.objectContaining({ postUrn: RESULTS, text: 'Our Q3 results, corrected', publishedAt: '2025-10-20T14:00:00.000Z', editedAt: expect.any(String), fromExport: true }),
    ]);
    expect((await list({ query: 'short' })).matched).toBe(0);
    // And it can be undone.
    expect((await call(h, 'linkedin_edit_post', { post: RESULTS, text: 'Again' })).data!.previousText).toBe('Our Q3 results, corrected');
  });

  it('does not list posts deleted here, nor those it remembers twice', async () => {
    const { h, urns } = await withExports({ 'Shares.csv': SHARES_CSV.replaceAll('7300000000000000003', '700000000000000001') });
    const { postUrn } = (await call(h, 'linkedin_create_post', { text: 'From Claude' })).data!;
    expect(postUrn).toBe('urn:li:share:700000000000000001');
    expect(await urns()).toEqual([postUrn, RESULTS, PICTURE]);
    await call(h, 'linkedin_delete_post', { post: PICTURE });
    await call(h, 'linkedin_delete_post', { post: postUrn });
    expect(await urns()).toEqual([RESULTS]);
  });

  it('passes over exports without posts, and names those it cannot read', async () => {
    const { folder, list } = await withExports({
      'Basic_LinkedInDataExport_12-01-2026.zip': zipArchive({ 'Connections.csv': CONNECTIONS_CSV }),
      'Complete_LinkedInDataExport_11-01-2026.zip': archive().subarray(0, 500),
      'Shares.csv': 'Ticker,Shares\nACME,100',
      [ARCHIVE]: archive(),
    });
    expect(await list({ limit: 1 })).toMatchObject({
      matched: 3,
      export: { file: join(folder, ARCHIVE) },
      unreadableExports: [
        { file: join(folder, 'Complete_LinkedInDataExport_11-01-2026.zip'), reason: 'The archive is damaged or incomplete: it has to be downloaded from LinkedIn again.' },
        { file: join(folder, 'Shares.csv'), reason: 'This is not a LinkedIn Shares.csv: it has no header row with ShareLink and ShareCommentary.' },
      ],
    });
  });

  it('says where to get an export, and where it looks for one', async () => {
    const { h, folder, list } = await withExports({ 'Basic_LinkedInDataExport_12-01-2026.zip': zipArchive({ 'Connections.csv': CONNECTIONS_CSV }) });
    expect(await list()).toEqual({ matched: 0, posts: [] });
    // Which those are, the instructions say once for all tools.
    expect(h.client.getInstructions()).toContain(`one of the folders local files may come from (${folder})`);
    const { description } = (await offeredTools(h)).linkedin_list_posts!;
    expect(description).toContain("if they saved LinkedIn's data export in one of the folders local files may come from, all others in it.");
    expect(description).toContain('https://www.linkedin.com/mypreferences/d/download-my-data');
  });
});

describe('comments in the history', () => {
  const HI = 'https://www.linkedin.com/feed/update/urn:li:activity:1/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A1%2C1%29';
  const actor = 'urn:li:person:abc123';
  const postUrn = 'urn:li:share:9';
  let clock: number;
  const at = (iso: string) => {
    clock = Date.parse(iso);
  };
  /** A connector that remembers comments, whose folder has these files, the first the newest. */
  const remembering = async (exports: Record<string, string | Buffer> = {}) => {
    const folder = await folderWith(exports);
    const h = await harness({ scopes: ALL_SCOPES, history: new PostHistory(join(await tempDir('history'), 'posts.json'), () => clock), localFileDirs: [folder] });
    const list = async (args = {}) => (await call(h, 'linkedin_list_comments', args)).data!;
    return { h, folder, list, texts: async (args = {}) => (await list(args)).comments.map((comment: { text: string }) => comment.text) as string[] };
  };

  beforeEach(() => at('2026-10-01T09:00:00Z'));

  it('are listed, and give back what they said before when they are edited or deleted', async () => {
    const { h, list } = await remembering();
    const { commentId } = (await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'Hi (all)' })).data!;
    const listed = { commentId: '1', postUrn, url: HI, actor, text: 'Hi (all)', commentedAt: '2026-10-01T09:00:00.000Z' };
    expect(await list()).toEqual({ matched: 1, comments: [listed] });
    at('2026-10-02T09:00:00Z');
    expect((await call(h, 'linkedin_edit_comment', { post: postUrn, comment: commentId, text: 'Hello (all)' })).data!.previousText).toBe('Hi (all)');
    expect(await list()).toEqual({ matched: 1, comments: [{ ...listed, text: 'Hello (all)', editedAt: '2026-10-02T09:00:00.000Z' }] });
    expect((await call(h, 'linkedin_edit_comment', { comment: HI, text: 'Hey' })).data!.previousText).toBe('Hello (all)');
    expect((await call(h, 'linkedin_delete_comment', { post: postUrn, comment: '1' })).data).toEqual({
      deleted: true,
      postUrn,
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      commentId: '1',
      actor,
      text: 'Hey',
    });
    expect(await list()).toEqual({ matched: 0, comments: [] });
    expect((await call(h, 'linkedin_delete_comment', { post: postUrn, comment: '1' })).data!.text).toBeUndefined();
  });

  it('are gone once comments on the post are turned off, but not those on others', async () => {
    const { h, list, texts } = await remembering();
    for (const [post, text] of [[postUrn, 'First'], ['urn:li:share:10', 'Elsewhere'], [postUrn, 'Second']]) await call(h, 'linkedin_comment_on_post', { post, text });
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'on' });
    expect(await texts()).toEqual(['Second', 'Elsewhere', 'First']);
    h.linkedin.refuse('/rest/socialMetadata/', 403, 'Forbidden');
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'off' });
    expect(await texts()).toEqual(['Second', 'Elsewhere', 'First']);
    h.linkedin.reset();
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'off' });
    expect(await texts()).toEqual(['Elsewhere']);
    expect((await list()).matched).toBe(1);
  });

  it('of an export are gone too once comments on the post are turned off, but not those made since', async () => {
    const rows = [
      `2026-09-30 10:00:00,${commentLink('share:9', '71')},Before`,
      `2026-10-01 09:00:00,${commentLink('share:9', '72')},Just then`,
      `2026-10-01 09:00:01,${commentLink('share:9', '73')},Since`,
      `2026-09-30 10:00:00,${commentLink('share:10', '74')},Elsewhere`,
      `,${commentLink('share:9', '75')},Undated`,
      '2026-09-29 10:00:00,https://www.linkedin.com/pulse/on-engines,On an article',
    ];
    const { h, list, texts } = await remembering({ 'Comments.csv': ['Date,Link,Message', ...rows].join('\n') });
    await call(h, 'linkedin_edit_comment', { comment: commentLink('share:9', '71'), text: 'Before, edited' });
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'on' });
    expect(await texts()).toEqual(['Since', 'Just then', 'Before, edited', 'Elsewhere', 'On an article', 'Undated']);
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'off' });
    expect(await texts()).toEqual(['Since', 'Elsewhere', 'On an article']);
    // When the newest comment in the export was made, whatever became of it.
    expect((await list()).export.latestCommentAt).toBe('2026-10-01T09:00:01.000Z');
    at('2026-10-02T09:00:00Z');
    await call(h, 'linkedin_set_commenting', { post: postUrn, comments: 'off' });
    expect(await texts()).toEqual(['Elsewhere', 'On an article']);
  });

  it('are gone with the post they are on, those of an export too', async () => {
    const { h, texts } = await remembering({ 'Comments.csv': `Date,Link,Message\n2026-09-30 10:00:00,${commentLink('share:9', '71')},Exported\n2026-09-30 10:00:00,${commentLink('share:10', '72')},Elsewhere` });
    await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'Made here' });
    await call(h, 'linkedin_edit_post', { post: postUrn, text: 'New text' });
    expect(await texts()).toEqual(['Made here', 'Exported', 'Elsewhere']);
    h.linkedin.refuse('DELETE /rest/posts/', 403, 'Forbidden');
    await call(h, 'linkedin_delete_post', { post: postUrn });
    expect(await texts()).toEqual(['Made here', 'Exported', 'Elsewhere']);
    h.linkedin.reset();
    await call(h, 'linkedin_delete_post', { post: postUrn });
    expect(await texts()).toEqual(['Elsewhere']);
  });

  it('have the address of a reply, which names the comment it answers too, so that another goes under that one', async () => {
    const { h, list } = await remembering();
    const reply = async (args: object) => (await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'Reply', ...args })).data!;
    const { commentId: first } = await reply({ text: 'Hi' });
    const { commentId: second } = await reply({ replyTo: first });
    const [listed] = (await list()).comments;
    expect(listed).toEqual({ commentId: '2', postUrn, url: `${HI}&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A1%2C2%29`, actor, text: 'Reply', commentedAt: '2026-10-01T09:00:00.000Z' });
    // By its ID, which doesn't say what it answers, or by the address that was listed.
    for (const replyTo of [second, listed.url]) expect((await reply({ replyTo })).repliedTo).toBe(first);
    // Under a comment that was made elsewhere, too.
    const { commentId: other } = await reply({ replyTo: commentLink('activity:1', '42') });
    expect((await reply({ replyTo: other })).repliedTo).toBe('urn:li:comment:(urn:li:activity:1,42)');
    const under = (id: string) => `/rest/socialActions/urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A1%2C${id}%29/comments`;
    expect(h.linkedin.find('POST', '/rest/').map(({ url }) => url.pathname)).toEqual([
      '/rest/socialActions/urn%3Ali%3Ashare%3A9/comments', under('1'), under('1'), under('1'), under('42'), under('42'),
    ]);
  });

  it('include those made elsewhere once they were edited here, so that this can be undone', async () => {
    const { h, list } = await remembering();
    const link = commentLink('activity:7123', '42');
    expect((await call(h, 'linkedin_edit_comment', { comment: ` ${link} `, text: 'First' })).data!.previousText).toBeUndefined();
    expect((await call(h, 'linkedin_edit_comment', { post: postUrn, comment: '43', text: 'Other', organization: '7' })).data!.previousText).toBeUndefined();
    expect((await list()).comments).toEqual([
      { commentId: '43', postUrn, url: 'https://www.linkedin.com/feed/update/urn:li:share:9/', actor: 'urn:li:organization:7', text: 'Other', editedAt: '2026-10-01T09:00:00.000Z' },
      { commentId: '42', postUrn: 'urn:li:activity:7123', url: link, actor, text: 'First', editedAt: '2026-10-01T09:00:00.000Z' },
    ]);
    expect((await call(h, 'linkedin_edit_comment', { comment: link, text: 'Second' })).data!.previousText).toBe('First');
  });

  it('are found by their words and the day they were made', async () => {
    const { h, list, texts } = await remembering();
    for (const [time, text] of [['2026-10-31T12:00:00Z', 'We said so'], ['2026-10-31T23:30:00Z', 'AI in Łódź']] as const) {
      at(time);
      await call(h, 'linkedin_comment_on_post', { post: postUrn, text });
    }
    expect(await texts()).toEqual(['AI in Łódź', 'We said so']);
    expect(await texts({ query: 'LODZ ai' })).toEqual(['AI in Łódź']);
    expect(await texts({ commentedAfter: '2026-11-01' })).toEqual(['AI in Łódź']);
    expect(await texts({ commentedBefore: '2026-10-31' })).toEqual(['We said so']);
    expect(await list({ limit: 1 })).toMatchObject({ matched: 2, comments: [{ text: 'AI in Łódź' }] });
    expect((await call(h, 'linkedin_list_comments', { commentedAfter: '2026-11-02', commentedBefore: '2026-11-01' })).text).toBe(
      'commentedAfter (2026-11-02) is later than commentedBefore (2026-11-01), so nothing can match. Swap the dates.',
    );
    expect((await call(h, 'linkedin_list_comments', { since: '2026-10-01' })).text).toContain('Unrecognized key: "since"');
  });

  it('are listed with those of an export, as they are now', async () => {
    const { h, folder, list, texts } = await remembering({ 'Comments.csv': 'Ticker,Comments', [ARCHIVE]: zipArchive({ 'Comments.csv': COMMENTS_CSV }) });
    const link = commentLink('activity:7123', '42');
    const congrats = { commentId: '42', postUrn: 'urn:li:activity:7123', url: link, text: 'Congrats, Łukasz!\nWell "deserved"', commentedAt: '2026-03-02T08:30:15.000Z', fromExport: true };
    await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'From Claude' });
    expect(await list()).toEqual({
      matched: 4,
      comments: [
        expect.objectContaining({ commentId: '1', text: 'From Claude' }),
        congrats,
        {
          postUrn: 'urn:li:ugcPost:7300000000000000002',
          url: 'https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A7300000000000000002',
          text: 'See you there',
          commentedAt: '2025-10-20T14:00:00.000Z',
          fromExport: true,
        },
        { url: 'https://www.linkedin.com/pulse/on-engines-ada-lovelace', text: 'Good read', commentedAt: '2024-01-05T10:00:00.000Z', fromExport: true },
      ],
      export: { file: join(folder, ARCHIVE), latestCommentAt: '2026-03-02T08:30:15.000Z' },
      unreadableExports: [{ file: join(folder, 'Comments.csv'), reason: 'This is not a LinkedIn Comments.csv: it has no header row with Link and Message.' }],
    });
    // An edit made here is newer than the export, and a comment deleted here is gone.
    await call(h, 'linkedin_edit_comment', { comment: link, text: 'Well done' });
    expect((await list({ limit: 2 })).comments[1]).toEqual({ ...congrats, text: 'Well done', editedAt: '2026-10-01T09:00:00.000Z' });
    expect((await list()).matched).toBe(4);
    await call(h, 'linkedin_delete_comment', { comment: link });
    expect(await texts()).toEqual(['From Claude', 'See you there', 'Good read']);
  });

  it('are listed newest first wherever they come from, and those without a date last', async () => {
    const rows = [',https://www.linkedin.com/x,Undated', '2026-01-02 10:00:00,https://www.linkedin.com/y,Newer', ',https://www.linkedin.com/z,Undated too'];
    const { h, folder, list, texts } = await remembering({
      // Newer than the file with the comments, but without any, which is nothing to tell the user about.
      'Basic_LinkedInDataExport_12-01-2026.zip': zipArchive({ 'Connections.csv': CONNECTIONS_CSV }),
      'Comments.csv': ['Date,Link,Message', ...rows].join('\n'),
    });
    at('2025-10-01T09:00:00Z');
    await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'Older' });
    expect(await texts()).toEqual(['Newer', 'Older', 'Undated', 'Undated too']);
    const { export: found, unreadableExports } = await list();
    expect(found).toEqual({ file: join(folder, 'Comments.csv'), latestCommentAt: '2026-01-02T10:00:00.000Z' });
    expect(unreadableExports).toBeUndefined();
  });

  it('are listed once when the export has one made here', async () => {
    const { h, texts } = await remembering({ 'Comments.csv': `Date,Link,Message\n,${commentLink('activity:1', '1')},Old\n,https://www.linkedin.com/x,Undated` });
    await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'New' });
    expect(await texts()).toEqual(['New', 'Undated']);
  });

  it('never fail to be posted because they cannot be remembered', async () => {
    const h = await harness({ scopes: ALL_SCOPES, history: new PostHistory(join(files, 'photo.png', 'posts.json')) });
    expect(await call(h, 'linkedin_comment_on_post', { post: postUrn, text: 'Hi' })).toMatchObject({ isError: false, data: { commentId: 'urn:li:comment:(urn:li:activity:1,1)' } });
    const odd = await remembering();
    for (const headers of [{ 'x-restli-id': 'odd' }, undefined]) {
      odd.h.linkedin.on('POST /rest/socialActions/', () => new Response(null, { status: 201, headers }));
      expect((await call(odd.h, 'linkedin_comment_on_post', { post: postUrn, text: 'Hi' })).isError).toBe(false);
      odd.h.linkedin.reset();
    }
    expect(await odd.texts()).toEqual([]);
    // Just the number, which doesn't tell the comment's address.
    odd.h.linkedin.on('POST /rest/socialActions/', () => new Response(null, { status: 201, headers: { 'x-restli-id': '77' } }));
    await call(odd.h, 'linkedin_comment_on_post', { post: postUrn, text: 'Hi' });
    expect((await odd.list()).comments).toMatchObject([{ commentId: '77', url: 'https://www.linkedin.com/feed/update/urn:li:share:9/' }]);
  });

  it('are named where one is asked for, only when there is a history', async () => {
    const described = async (h: Harness) => {
      const tools = await offeredTools(h);
      return ['linkedin_edit_comment', 'linkedin_delete_comment'].map((name) => (tools[name]!.inputSchema.properties as Record<string, { description: string }>).comment!.description);
    };
    const { h } = await remembering();
    expect(await described(h)).toEqual(Array(2).fill('The commentId linkedin_comment_on_post returned, or linkedin_list_comments, which finds those from earlier conversations, or a link to the comment.'));
    expect((await offeredTools(h)).linkedin_list_comments!.description).toContain("if they saved LinkedIn's data export in one of the folders local files may come from, all others in it.");
    const without = await harness({ scopes: ALL_SCOPES });
    expect(await described(without)).toEqual(Array(2).fill('The commentId linkedin_comment_on_post returned, or a link to the comment.'));
    expect(await offeredTools(without)).not.toHaveProperty('linkedin_list_comments');
  });
});
