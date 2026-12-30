import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { call, EMBED_HINT, failsWith, FakeClock, files, type Harness, harness, offeredTools, PAGE_SCOPES, photo, StubAuth, StubLocalAuth, withWebAndFiles } from '../helpers/connector.js';
import { dataUri, MP4, PNG, serve, SRT } from '../helpers/http.js';

withWebAndFiles();

describe('video posts', () => {
  const video = () => ({ source: join(files, 'clip.mp4') });

  it('uploads the parts, puts them together in order and publishes', async () => {
    const h = await harness();
    h.linkedin.videoPartSize = 16;
    const result = await call(h, 'linkedin_create_post', { text: 'Watch', video: { ...video(), title: 'Demo' } });
    expect(result.data).toMatchObject({ attachment: 'video', author: 'urn:li:person:abc123' });
    expect(h.linkedin.find('PUT', '/').map((r) => [r.url.pathname, Buffer.from(r.body as Uint8Array).toString('latin1')])).toEqual([
      ['/videos/1/0', MP4.subarray(0, 16).toString('latin1')],
      ['/videos/1/1', MP4.subarray(16, 32).toString('latin1')],
      ['/videos/1/2', MP4.subarray(32).toString('latin1')],
    ]);
    const [initialize, finalize] = h.linkedin.find('POST', '/rest/videos');
    expect(initialize!.json).toMatchObject({ initializeUploadRequest: { owner: 'urn:li:person:abc123', fileSizeBytes: MP4.length } });
    expect(finalize!.json).toEqual({
      finalizeUploadRequest: { video: 'urn:li:video:D1', uploadToken: 'token1', uploadedPartIds: ['etag/videos/1/0', 'etag/videos/1/1', 'etag/videos/1/2'] },
    });
    expect(h.linkedin.posts[0]).toMatchObject({ content: { media: { id: 'urn:li:video:D1', title: 'Demo' } } });
  });

  it('is checked before anything is published', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_preview_post', { text: 'Watch', video: { ...video(), title: ' ' } })).data).toEqual({
      characters: 5,
      visibility: 'PUBLIC',
      attachment: 'video',
      video: { megabytes: 1, captions: false, thumbnail: false },
      warnings: [],
    });
    expect((await call(h, 'linkedin_create_post', { text: 'Watch', video: photo() })).text).toMatch(
      /is a PNG image, not an MP4 video\. Attach it under images instead\.$/,
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('comes with captions and a thumbnail', async () => {
    const h = await harness();
    const args = { text: 'Watch', video: { ...video(), captions: dataUri('text/plain', Buffer.from(`\ufeff${SRT}`, 'utf16le')), thumbnail: photo().source } };
    expect((await call(h, 'linkedin_preview_post', args)).data!.video).toEqual({ megabytes: 1, captions: true, thumbnail: true });
    expect((await call(h, 'linkedin_create_post', args)).data).toMatchObject({ attachment: 'video' });
    expect(h.linkedin.requests.filter(({ method, url }) => method !== 'GET' && url.pathname !== '/rest/posts').map(({ method, url }) => `${method} ${url.pathname}${url.search}`)).toEqual([
      'POST /rest/videos?action=initializeUpload',
      'PUT /videos/1/0',
      'POST /captions/1',
      'PUT /thumbnails/1',
      'POST /rest/videos?action=finalizeUpload',
    ]);
    const [captions] = h.linkedin.find('POST', '/captions/');
    expect(await ((captions!.body as FormData).get('file') as File).text()).toBe(SRT.toString());
    expect(h.linkedin.find('PUT', '/thumbnails/')[0]!.body).toEqual(PNG);
  });

  it('has neither when they are blank, and refuses other files for them', async () => {
    const h = await harness();
    const preview = async (extra: Record<string, unknown>) => call(h, 'linkedin_preview_post', { text: 'Watch', video: { ...video(), ...extra } });
    expect((await preview({ captions: '', thumbnail: ' ' })).data!.video).toEqual({ megabytes: 1, captions: false, thumbnail: false });
    expect((await preview({ captions: photo().source })).text).toMatch(/is a PNG image, not an SRT captions file\. Attach it under images instead\.$/);
    expect((await preview({ thumbnail: dataUri('text/plain', SRT) })).text).toMatch(/is an SRT captions file, not a JPEG, PNG or GIF image\. Attach it as captions, with the video they are for instead\.$/);
  });

  it('publishes nothing when LinkedIn refuses the captions', async () => {
    const h = await harness();
    h.linkedin.refuse('POST /captions/', 403, 'Expired');
    expect((await call(h, 'linkedin_create_post', { text: 'Watch', video: { ...video(), captions: dataUri('text/plain', SRT) } })).text).toBe(
      "LinkedIn refused the video's captions (HTTP 403): Expired. Nothing was published. Try again, which uploads the video anew.",
    );
    expect(h.linkedin.posts).toEqual([]);
  });

  it('warns before publishing that a large one may take too long to upload from the user’s computer', async () => {
    const size = 50 * 1024 * 1024;
    const server = await serve((req, res) => res.end(Buffer.concat([MP4, Buffer.alloc(size - MP4.length + (req.url === '/large.mp4' ? 1 : 0))])));
    const warnings = async (mode: 'local' | 'remote', name: string) =>
      (await call(await harness({ mode }), 'linkedin_preview_post', { text: 'Watch', video: { source: `${server.url}/${name}` } })).data!.warnings;
    expect(await warnings('local', 'large.mp4')).toEqual([
      'The video has 51 MB. On a slow connection, uploading it can take longer than Claude waits for, and the post may then not be published: a smaller file is safer.',
    ]);
    expect(await warnings('local', 'smaller.mp4')).toEqual([]);
    // Uploaded from the server, whose connection is fast.
    expect(await warnings('remote', 'large.mp4')).toEqual([]);
  });

  it.each(['local', 'remote'] as const)('keeps the sign-in when LinkedIn refuses a part of the video, which is sent without it (%s mode)', async (mode) => {
    const auth = mode === 'local' ? new StubLocalAuth() : new StubAuth();
    const rejected = vi.fn(async () => true);
    Object.assign(auth, { rejected, scopes: PAGE_SCOPES });
    const h = await harness({ auth, mode, scopes: auth.scopes });
    let status = 401;
    h.linkedin.on('PUT /', () => Response.json({ message: 'Upload URL expired' }, { status }));
    const source = dataUri('video/mp4', MP4);
    const refusal = () => `LinkedIn refused a part of the video (HTTP ${status}): Upload URL expired. Nothing was published. Try again, which uploads the video anew.`;
    expect(await call(h, 'linkedin_create_post', { text: 'Watch', video: { source } })).toEqual(failsWith(refusal()));
    // Nor is it about the member's role on the Page.
    status = 403;
    expect((await call(h, 'linkedin_create_post', { text: 'Watch', video: { source }, organization: '2414183' })).text).toBe(refusal());
    expect(rejected).not.toHaveBeenCalled();
    expect(auth.logins).toBe(0);
    expect(h.linkedin.posts).toHaveLength(0);
  });

  it('says how large a video may be, less on a remote server', async () => {
    const describedIn = async (h: Harness) => JSON.stringify((await offeredTools(h)).linkedin_create_post!.inputSchema);
    expect(await describedIn(await harness())).toContain('An MP4 file (max 200 MB, 3 seconds to 30 minutes).');
    expect(await describedIn(await harness({ mode: 'remote' }))).toContain('An MP4 file (max 100 MB, 3 seconds to 30 minutes).');
  });

  it('publishes nothing when LinkedIn cannot process it', async () => {
    const h = await harness();
    h.linkedin.assetStatus = 'PROCESSING_FAILED';
    expect(await call(h, 'linkedin_create_post', { text: 'Watch', video: video() })).toEqual(failsWith(
      'LinkedIn could not process the uploaded video, so nothing was published. Check that it plays and lasts between 3 seconds and 30 minutes, or export it again as MP4.',
    ));
    expect(h.linkedin.posts).toHaveLength(0);
  });

  it('says that processing may be why LinkedIn refused the post, only when it was still at it', async () => {
    const refusing = async (assetStatus: string, status: number) => {
      const h = await harness({ clock: new FakeClock() });
      h.linkedin.assetStatus = assetStatus;
      h.linkedin.refuse('/rest/posts', status, 'Media not ready');
      return (await call(h, 'linkedin_create_post', { text: 'Watch', video: video() })).text;
    };
    expect(await refusing('PROCESSING', 400)).toBe(
      "LinkedIn didn't publish the post, perhaps because it was still processing the video: Media not ready. Nothing was published. A shorter or smaller video is processed sooner.",
    );
    expect(await refusing('AVAILABLE', 400)).toBe('LinkedIn rejected the request (HTTP 400): Media not ready.');
    expect(await refusing('PROCESSING', 403)).toMatch(/^LinkedIn denied permission for this action: Media not ready\./);
    expect(await refusing('PROCESSING', 500)).toMatch(/The post may have been published anyway/);
  });
});

describe('polls', () => {
  it.each([
    [1, 'ONE_DAY'],
    [3, 'THREE_DAYS'],
    [7, 'SEVEN_DAYS'],
    [14, 'FOURTEEN_DAYS'],
  ])('publishes a poll open for %i days', async (days, duration) => {
    const h = await harness();
    const poll = { question: 'Tabs (or) spaces?', options: ['Tabs ', 'Spaces'], days };
    expect((await call(h, 'linkedin_create_post', { text: 'Vote!', poll })).data).toMatchObject({ attachment: 'poll' });
    expect(h.linkedin.posts[0]).toMatchObject({
      commentary: 'Vote!',
      content: { poll: { question: 'Tabs (or) spaces?', options: [{ text: 'Tabs' }, { text: 'Spaces' }], settings: { duration } } },
    });
  });

  it('is open for a week unless told otherwise, and shown before publishing', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_preview_post', { text: 'Vote!', poll: { question: 'Which?', options: ['A', 'B'] } })).data).toEqual({
      characters: 5,
      visibility: 'PUBLIC',
      attachment: 'poll',
      poll: { question: 'Which?', options: ['A', 'B'], days: 7 },
      warnings: [],
    });
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it("refuses what LinkedIn doesn't take", async () => {
    const h = await harness();
    const refusal = async (poll: Record<string, unknown>) => (await call(h, 'linkedin_create_post', { text: 'Vote!', poll: { question: 'Which?', options: ['A', 'B'], ...poll } })).text;
    expect(await refusal({ question: 'x'.repeat(141) })).toContain('poll.question: The poll question is 141 characters long; LinkedIn allows 140. Shorten it by at least 1 character.');
    expect(await refusal({ options: ['A', 'x'.repeat(32)] })).toContain('poll.options.1: The poll option is 32 characters long; LinkedIn allows 30. Shorten it by at least 2 characters.');
    expect(await refusal({ options: ['A', ' '] })).toContain('poll.options.1: The poll option is empty.');
    expect(await refusal({ options: ['A'] })).toContain('poll.options: ');
    expect(await refusal({ options: ['A', 'B', 'C', 'D', 'E'] })).toContain('poll.options: ');
    expect(await refusal({ days: 2 })).toContain('poll.days: ');
    expect(await refusal({ duration: 'ONE_DAY' })).toContain('poll: Unrecognized key: "duration"');
    expect(await refusal({ options: ['A', 'A '] })).toBe('Two of the poll options are the same.');
    expect(h.linkedin.requests).toHaveLength(0);
  });
});

describe('reposts', () => {
  const refuse = (h: Harness, status: number) =>
    h.linkedin.refuse('/rest/posts', status, 'Cannot reshare');

  it("reposts a post with the user's comment", async () => {
    const h = await harness();
    const repost = 'https://www.linkedin.com/feed/update/urn:li:ugcPost:7123456789/';
    expect((await call(h, 'linkedin_preview_post', { text: 'So true', repost })).data).toEqual({
      characters: 7,
      visibility: 'PUBLIC',
      attachment: 'repost',
      repostOf: { postUrn: 'urn:li:ugcPost:7123456789', url: repost },
      warnings: [],
    });
    expect((await call(h, 'linkedin_create_post', { text: 'So true', repost })).data).toMatchObject({ attachment: 'repost' });
    const body = h.linkedin.posts[0];
    expect(body).toMatchObject({ commentary: 'So true', reshareContext: { parent: 'urn:li:ugcPost:7123456789' } });
    expect(body).not.toHaveProperty('content');
    await call(h, 'linkedin_create_post', { text: 'My own' });
    expect(h.linkedin.posts[1]).not.toHaveProperty('reshareContext');
  });

  it('refuses something that names no post', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_create_post', { text: 'So true', repost: 'that post' })).text).toMatch(/^Could not find a LinkedIn post in "that post"/);
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('are none when the post is blank, as Claude may leave it out', async () => {
    const h = await harness();
    for (const repost of ['', ' ']) {
      expect((await call(h, 'linkedin_create_post', { text: 'My own', repost })).data).toMatchObject({ attachment: 'none' });
      expect((await call(h, 'linkedin_create_post', { text: 'My own', images: [photo()], repost })).data).toMatchObject({ attachment: 'image' });
    }
    expect(h.linkedin.posts).toHaveLength(4);
    for (const post of h.linkedin.posts) expect(post).not.toHaveProperty('reshareContext');
  });

  it('explains activity URNs, before publishing and when LinkedIn refuses one', async () => {
    const h = await harness();
    refuse(h, 400);
    const args = { text: 'So true', repost: 'urn:li:activity:7' };
    expect((await call(h, 'linkedin_preview_post', args)).data!.warnings).toEqual([
      `LinkedIn may refuse to repost urn:li:activity:7, as it needs the post's share or ugcPost URN. ${EMBED_HINT}`,
    ]);
    expect((await call(h, 'linkedin_create_post', args)).text).toBe(
      "LinkedIn could not repost urn:li:activity:7. This needs the post's share or ugcPost URN, not the activity URN that links copied from linkedin.com often contain. " +
        `${EMBED_HINT} LinkedIn said: Cannot reshare`,
    );
    expect((await call(h, 'linkedin_create_post', { ...args, repost: 'urn:li:share:7' })).text).toBe('LinkedIn rejected the request (HTTP 400): Cannot reshare.');
  });

  it("says why LinkedIn may not let someone repost, as signing in again won't help", async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    refuse(h, 403);
    const args = { text: 'So true', repost: 'urn:li:share:7' };
    const reason =
      "LinkedIn didn't let you repost urn:li:share:7: Cannot reshare. Its author may have turned off reposts, or not everyone can see it: check on linkedin.com that you can repost it.";
    expect((await call(h, 'linkedin_create_post', args)).text).toBe(`${reason} Signing in again won't help with that.`);
    expect((await call(h, 'linkedin_create_post', { ...args, organization: '2414183' })).text).toBe(
      `${reason} Posting as a Page also needs you to be one of the Page's super admins or content admins. Signing in again won't help with that.`,
    );
    // Without the scope to post, the sign-in is the problem after all.
    const unscoped = await harness({ scopes: ['openid', 'profile'] });
    refuse(unscoped, 403);
    expect((await call(unscoped, 'linkedin_create_post', args)).text).toMatch(/^LinkedIn denied permission for this action: Cannot reshare\./);
  });
});

describe('posts nobody can repost', () => {
  it('are published when asked for, and checked before', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_preview_post', { text: 'Hi', allowReposts: false })).data).toMatchObject({ visibility: 'PUBLIC', allowReposts: false });
    expect((await call(h, 'linkedin_preview_post', { text: 'Hi' })).data!.allowReposts).toBeUndefined();
    await call(h, 'linkedin_create_post', { text: 'Hi', allowReposts: false });
    await call(h, 'linkedin_create_post', { text: 'Hi' });
    expect(h.linkedin.posts.map(({ isReshareDisabledByAuthor }) => isReshareDisabledByAuthor)).toEqual([true, false]);
  });
});

describe('the size of a post’s images', () => {
  const big = async () => {
    const image = Buffer.alloc(19 * 1024 * 1024);
    PNG.copy(image);
    const { url } = await serve((_req, res) => res.end(image));
    return Array.from({ length: 6 }, () => ({ source: `${url}/big.png` }));
  };

  it('is limited on a remote server, but not on the user’s own computer', async () => {
    const images = await big();
    const remote = await call(await harness({ mode: 'remote' }), 'linkedin_preview_post', { text: 'Hi', images });
    expect(remote).toEqual(failsWith('The images are larger than 100 MB together. Use fewer or smaller ones.'));
    expect((await call(await harness(), 'linkedin_preview_post', { text: 'Hi', images })).data).toMatchObject({ images: 6 });
  });
});
