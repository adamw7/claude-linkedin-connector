import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LinkedInApiError, UserInputError } from '../src/errors.js';
import { LinkedInClient, type LinkedInClientOptions } from '../src/linkedin/client.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { API_BASE, FakeLinkedIn, fetchFailed, MEMBER } from './helpers/fake-linkedin.js';
import { PNG, SRT } from './helpers/http.js';

describe('LinkedInClient', () => {
  let linkedin: FakeLinkedIn;
  let client: LinkedInClient;
  /** Without the waits before a request is sent again, which the tests of those check with a `sleep` of their own. */
  const clientWith = (options: Partial<LinkedInClientOptions> = {}) =>
    new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion('202609'), apiBaseUrl: API_BASE, fetch: linkedin.fetch, sleep: async () => {}, ...options });

  beforeEach(() => {
    linkedin = new FakeLinkedIn();
    client = clientWith();
  });

  it('reads userinfo without a version header', async () => {
    expect(await client.getUserInfo()).toEqual(MEMBER);
    const [request] = linkedin.requests;
    expect(request!.headers.get('authorization')).toBe('Bearer li-token');
    expect(request!.headers.get('linkedin-version')).toBeNull();
    // Nothing is sent, so nothing is described.
    expect(request!.headers.get('content-type')).toBeNull();
    expect(request!.headers.get('x-restli-method')).toBeNull();
  });

  it('calls the real LinkedIn API unless told otherwise, without doubling slashes', async () => {
    const urls: string[] = [];
    const record: typeof globalThis.fetch = async (input) => {
      urls.push(String(input));
      return Response.json(MEMBER);
    };
    await new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion(), fetch: record }).getUserInfo();
    await new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion(), fetch: record, apiBaseUrl: `${API_BASE}//` }).getUserInfo();
    expect(urls).toEqual(['https://api.linkedin.com/v2/userinfo', `${API_BASE}/v2/userinfo`]);
  });

  it('creates a post with versioned Rest.li headers and returns its URN', async () => {
    const urn = await client.createPost({ author: 'urn:li:person:abc123', commentary: 'Hello', visibility: 'PUBLIC' });
    expect(urn).toMatch(/^urn:li:share:\d+$/);
    const [request] = linkedin.find('POST', '/rest/posts');
    expect(request!.headers.get('linkedin-version')).toBe('202609');
    expect(request!.headers.get('x-restli-protocol-version')).toBe('2.0.0');
    expect(request!.headers.get('content-type')).toBe('application/json');
    expect(request!.json).toEqual({
      author: 'urn:li:person:abc123',
      commentary: 'Hello',
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    });
  });

  it('URL-encodes URNs in paths when deleting', async () => {
    await client.deletePost('urn:li:share:123');
    const [request] = linkedin.find('DELETE', '/rest/posts/');
    expect(request!.url.pathname).toBe('/rest/posts/urn%3Ali%3Ashare%3A123');
    expect(request!.headers.get('x-restli-method')).toBe('DELETE');
  });

  it('edits post text with a Rest.li partial update', async () => {
    await client.updatePostText('urn:li:share:123', 'Fixed typo');
    const [request] = linkedin.find('POST', '/rest/posts/');
    expect(request!.url.pathname).toBe('/rest/posts/urn%3Ali%3Ashare%3A123');
    expect(request!.headers.get('x-restli-method')).toBe('PARTIAL_UPDATE');
    expect(request!.json).toEqual({ patch: { $set: { commentary: 'Fixed typo' } } });
  });

  it('initializes and performs uploads', async () => {
    const { uploadUrl, urn } = await client.initializeUpload('images', 'urn:li:person:abc123');
    expect(urn).toMatch(/^urn:li:image:/);
    expect(linkedin.find('POST', '/rest/images')[0]!.json).toEqual({ initializeUploadRequest: { owner: 'urn:li:person:abc123' } });
    await client.upload(uploadUrl, Buffer.from('bytes'));
    const put = linkedin.requests.at(-1)!;
    expect(put.method).toBe('PUT');
    expect(put.headers.get('authorization')).toBe('Bearer li-token');
    expect(put.headers.get('content-type')).toBe('application/octet-stream');
    expect(await client.getAssetStatus('images', urn)).toBe('AVAILABLE');
  });

  it('uploads a video in the parts LinkedIn asks for', async () => {
    linkedin.videoPartSize = 4;
    const upload = await client.initializeVideoUpload('urn:li:person:abc123', 6);
    expect(linkedin.find('POST', '/rest/videos')[0]!.json).toEqual({
      initializeUploadRequest: { owner: 'urn:li:person:abc123', fileSizeBytes: 6, uploadCaptions: false, uploadThumbnail: false },
    });
    expect(upload).toEqual({
      urn: 'urn:li:video:D1',
      uploadToken: 'token1',
      parts: [
        { uploadUrl: 'https://upload.linkedin.test/videos/1/0', firstByte: 0, lastByte: 3 },
        { uploadUrl: 'https://upload.linkedin.test/videos/1/1', firstByte: 4, lastByte: 5 },
      ],
    });
    expect(await client.uploadVideoPart(upload.parts[1]!.uploadUrl, Buffer.from('yz'))).toBe('etag/videos/1/1');
    const put = linkedin.requests.at(-1)!;
    expect(put.method).toBe('PUT');
    expect(put.headers.get('authorization')).toBeNull();
    expect(put.headers.get('user-agent')).toMatch(/^claude-linkedin-connector\//);
    expect(put.headers.get('content-type')).toBe('application/octet-stream');
    await client.finalizeVideoUpload(upload, ['a', 'b']);
    const finalize = linkedin.requests.at(-1)!;
    expect(finalize.url.search).toBe('?action=finalizeUpload');
    expect(finalize.json).toEqual({ finalizeUploadRequest: { video: 'urn:li:video:D1', uploadToken: 'token1', uploadedPartIds: ['a', 'b'] } });
    expect(await client.getAssetStatus('videos', upload.urn)).toBe('AVAILABLE');
  });

  it('uploads the captions and the thumbnail of a video to URLs that are signed, so without the token', async () => {
    const upload = await client.initializeVideoUpload('urn:li:person:abc123', 6, { captions: true, thumbnail: true });
    expect(linkedin.requests.at(-1)!.json).toEqual({
      initializeUploadRequest: { owner: 'urn:li:person:abc123', fileSizeBytes: 6, uploadCaptions: true, uploadThumbnail: true },
    });
    expect(upload).toMatchObject({ captionsUrl: 'https://upload.linkedin.test/captions/1', thumbnailUrl: 'https://upload.linkedin.test/thumbnails/1' });

    await client.uploadVideoCaptions(upload.captionsUrl!, SRT);
    const captions = linkedin.requests.at(-1)!;
    expect([captions.method, captions.url.href, [...captions.headers.keys()]]).toEqual(['POST', upload.captionsUrl, ['user-agent']]);
    const form = captions.body as FormData;
    expect([...form.keys()]).toEqual(['metadata', 'file']);
    expect(JSON.parse(form.get('metadata') as string)).toEqual({
      format: 'SRT',
      formattedForEasyReader: true,
      largeText: true,
      source: 'USER_PROVIDED',
      locale: { variant: 'AMERICAN', country: 'US', language: 'EN' },
      transcriptType: 'CLOSED_CAPTION',
    });
    const file = form.get('file') as File;
    expect([file.name, file.type, await file.text()]).toEqual(['captions.srt', 'text/plain', SRT.toString()]);

    await client.uploadVideoThumbnail(upload.thumbnailUrl!, PNG);
    const thumbnail = linkedin.requests.at(-1)!;
    expect([thumbnail.method, thumbnail.url.href, thumbnail.body]).toEqual(['PUT', upload.thumbnailUrl, PNG]);
    expect(Object.fromEntries(thumbnail.headers)).toEqual({
      'content-type': 'application/octet-stream',
      'media-type-family': 'STILLIMAGE',
      'user-agent': expect.stringMatching(/^claude-linkedin-connector\//),
    });
  });

  it('says which part of a video upload LinkedIn refused', async () => {
    linkedin.refuse('/', 401, 'Expired');
    const refusal = (what: string) => `LinkedIn refused ${what} (HTTP 401): Expired. Nothing was published. Try again, which uploads the video anew.`;
    await expect(client.uploadVideoCaptions('https://upload.linkedin.test/captions/1', SRT)).rejects.toThrow(refusal("the video's captions"));
    await expect(client.uploadVideoThumbnail('https://upload.linkedin.test/thumbnails/1', PNG)).rejects.toThrow(refusal("the video's thumbnail"));
  });

  it('refuses a video upload without the URLs for what was announced', async () => {
    const value = { video: 'urn:li:video:1', uploadInstructions: [{ uploadUrl: 'https://upload.linkedin.test/videos/1/0', firstByte: 0, lastByte: 3 }] };
    linkedin.on('/rest/videos', () => Response.json({ value }));
    for (const extras of [{ captions: true }, { thumbnail: true }]) {
      await expect(client.initializeVideoUpload('urn:li:person:abc123', 4, extras)).rejects.toThrow('LinkedIn returned an unexpected videos upload response.');
    }
  });

  it('refuses a video upload LinkedIn did not describe, and a part it gave no ID', async () => {
    let value: unknown;
    linkedin.on('/rest/videos', () => Response.json({ value }));
    const parts = [{ uploadUrl: 'https://upload.linkedin.test/videos/1/0', firstByte: 0, lastByte: 3 }];
    for (value of [undefined, { uploadInstructions: parts }, { video: 'urn:li:video:1' }, { video: 'urn:li:video:1', uploadInstructions: [] }]) {
      await expect(client.initializeVideoUpload('urn:li:person:abc123', 4)).rejects.toThrow('LinkedIn returned an unexpected videos upload response.');
    }
    value = { video: 'urn:li:video:1', uploadInstructions: parts };
    expect(await client.initializeVideoUpload('urn:li:person:abc123', 4)).toEqual({ urn: 'urn:li:video:1', uploadToken: '', parts });
    linkedin.on('PUT /', () => new Response(null, { status: 200 }));
    await expect(client.uploadVideoPart(parts[0]!.uploadUrl, Buffer.from('abcd'))).rejects.toThrow(
      'LinkedIn accepted a part of the video but did not return its ID.',
    );
  });

  it.each([401, 403])('blames the upload, not the sign-in, when LinkedIn refuses a part of a video with HTTP %i', async (status) => {
    linkedin.refuse('PUT /', status, 'Upload URL expired');
    const uploading = client.uploadVideoPart('https://upload.linkedin.test/videos/1/0', Buffer.from('abcd'));
    await expect(uploading).rejects.toThrow(UserInputError);
    await expect(uploading).rejects.toThrow(
      `LinkedIn refused a part of the video (HTTP ${status}): Upload URL expired. Nothing was published. Try again, which uploads the video anew.`,
    );
    await expect(uploading).rejects.toMatchObject({ cause: expect.objectContaining({ status }) });
  });

  it('sends comments and reactions in the documented shapes', async () => {
    const id = await client.createComment('urn:li:share:1', 'urn:li:person:abc123', 'Nice');
    expect(id).toBe('urn:li:comment:(urn:li:activity:1,1)');
    expect(linkedin.find('POST', '/rest/socialActions/urn%3Ali%3Ashare%3A1/comments')[0]!.json).toEqual({
      actor: 'urn:li:person:abc123',
      object: 'urn:li:share:1',
      message: { text: 'Nice' },
    });
    await client.createReaction('urn:li:share:1', 'urn:li:person:abc123', 'PRAISE');
    const reaction = linkedin.find('POST', '/rest/reactions')[0]!;
    expect(reaction.url.searchParams.get('actor')).toBe('urn:li:person:abc123');
    expect(reaction.json).toEqual({ root: 'urn:li:share:1', reactionType: 'PRAISE' });
    // As it is in the body, and in the path with its parentheses encoded too, which would end the key there.
    const comment = 'urn:li:comment:(urn:li:activity:1,2)';
    await client.createReaction(comment, 'urn:li:person:abc123', 'LIKE');
    expect(linkedin.find('POST', '/rest/reactions')[1]!.json).toEqual({ root: comment, reactionType: 'LIKE' });
    await client.deleteReaction(comment, 'urn:li:person:abc123');
    expect(linkedin.find('DELETE', '/rest/reactions/')[0]!.url.pathname).toBe(
      '/rest/reactions/(actor:urn%3Ali%3Aperson%3Aabc123,entity:urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A1%2C2%29)',
    );
  });

  describe('how long a request may take, and whether it stops when the caller gives up', () => {
    /** Answers any request, noting its signal and the time it was given. */
    function recorder(options: { timeoutMs?: number } = {}) {
      const signals: AbortSignal[] = [];
      const timeouts = vi.spyOn(AbortSignal, 'timeout');
      const controller = new AbortController();
      const value = { uploadUrl: 'https://upload.example/', image: 'urn:li:image:1', video: 'urn:li:video:1', uploadInstructions: [{}] };
      const recording = clientWith({
        signal: controller.signal,
        fetch: async (_input, init) => {
          signals.push(init!.signal!);
          return Response.json({ value, status: 'AVAILABLE' }, { headers: { 'x-restli-id': 'urn:li:share:1', etag: '1' } });
        },
        ...options,
      });
      return { recording, signals, timeouts, controller };
    }
    afterEach(() => void vi.restoreAllMocks());

    type Operation = [string, (client: LinkedInClient) => Promise<unknown>];
    const video = { urn: 'urn:li:video:1', uploadToken: '', parts: [] };
    const reads: Operation[] = [
      ['looking up the member', (c) => c.getUserInfo()],
      ['asking for the status of an upload', (c) => c.getAssetStatus('images', 'urn:li:image:1')],
      ['registering an upload', (c) => c.initializeUpload('images', 'urn:li:person:1')],
      ['registering a video', (c) => c.initializeVideoUpload('urn:li:person:1', 10)],
      ['putting a video together', (c) => c.finalizeVideoUpload(video, ['1'])],
    ];
    const uploads: Operation[] = [
      ['uploading a file', (c) => c.upload('https://upload.example/', PNG)],
      ['uploading a part of a video', (c) => c.uploadVideoPart('https://upload.example/', PNG)],
      ['uploading captions', (c) => c.uploadVideoCaptions('https://upload.example/', SRT)],
      ['uploading a thumbnail', (c) => c.uploadVideoThumbnail('https://upload.example/', PNG)],
    ];
    const writes: Operation[] = [
      ['publishing a post', (c) => c.createPost({ author: 'urn:li:person:1', commentary: 'Hi', visibility: 'PUBLIC' })],
      ['editing a post', (c) => c.updatePostText('urn:li:share:1', 'Hi')],
      ['deleting a post', (c) => c.deletePost('urn:li:share:1')],
      ['commenting', (c) => c.createComment('urn:li:share:1', 'urn:li:person:1', 'Hi')],
      ['editing a comment', (c) => c.updateCommentText('urn:li:share:1', '1', 'Hi')],
      ['deleting a comment', (c) => c.deleteComment('urn:li:share:1', '1')],
      ['reacting', (c) => c.createReaction('urn:li:share:1', 'urn:li:person:1', 'LIKE')],
      ['taking back a reaction', (c) => c.deleteReaction('urn:li:share:1', 'urn:li:person:1')],
    ];

    it.each([...reads, ...uploads])('%s stops at once, as nobody would see it', async (_label, run) => {
      const { recording, signals, controller } = recorder();
      await run(recording);
      expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
      controller.abort();
      expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    });

    it.each(writes)('%s goes on once sent, as stopping would leave open whether it happened, but is not begun', async (_label, run) => {
      const { recording, signals, controller } = recorder();
      await run(recording);
      controller.abort(new Error('Given up'));
      expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
      await expect(run(recording)).rejects.toThrow('Given up');
      expect(signals).toHaveLength(1);
    });

    it('gives requests 30 seconds, and uploads, which can be large, at least 5 minutes', async () => {
      const { recording, timeouts } = recorder();
      for (const [, run] of [...reads, ...writes]) await run(recording);
      expect(timeouts.mock.calls).toEqual(Array(reads.length + writes.length).fill([30_000]));
      timeouts.mockClear();
      for (const [, run] of uploads) await run(recording);
      const { recording: patient } = recorder({ timeoutMs: 600_000 });
      await uploads[0]![1](patient);
      expect(timeouts.mock.calls).toEqual([...uploads.map(() => [300_000]), [600_000]]);
    });
  });

  describe('a request that fails for the moment', () => {
    const video = { urn: 'urn:li:video:1', uploadToken: '', parts: [] };
    const broken = (code: string) => () => {
      throw fetchFailed(code);
    };
    /** What undici gives when the connection breaks after the headers and half the body. */
    const brokenOff = () =>
      new Response(
        new ReadableStream({
          pull(stream) {
            stream.enqueue(new TextEncoder().encode('{"sub":'));
            stream.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }));
          },
        }),
      );
    const unavailable = (headers: Record<string, string> = {}) => () => Response.json({ message: 'Unavailable' }, { status: 503, headers });

    /** A client whose requests are answered by `answers` in turn, and then well; notes how often it asked and how long it waited. */
    function flaky(...answers: Array<() => Response>) {
      const waits: number[] = [];
      const bodies: unknown[] = [];
      const controller = new AbortController();
      const flakyClient = clientWith({
        signal: controller.signal,
        sleep: async (ms) => void waits.push(ms),
        fetch: async (_input, init) => {
          bodies.push(init?.body);
          return answers.shift()?.() ?? Response.json({ ...MEMBER, status: 'AVAILABLE' }, { headers: { etag: '1' } });
        },
      });
      return { flakyClient, waits, bodies, controller };
    }

    it('is sent again up to twice when it changes nothing the user would see', async () => {
      const { flakyClient, waits, bodies } = flaky(unavailable(), broken('ECONNRESET'));
      expect(await flakyClient.uploadVideoPart('https://upload.example/', PNG)).toBe('1');
      expect(waits).toEqual([500, 2000]);
      expect(bodies).toEqual([PNG, PNG, PNG]);

      const failing = flaky(unavailable(), unavailable(), unavailable(), unavailable());
      await expect(failing.flakyClient.upload('https://upload.example/', PNG)).rejects.toThrow(new LinkedInApiError(503, 'Unavailable'));
      expect(failing.waits).toEqual([500, 2000]);
      expect(failing.bodies).toHaveLength(3);
    });

    it.each<[string, (client: LinkedInClient) => Promise<unknown>]>([
      ['the member', (c) => c.getUserInfo()],
      ['the status of an upload', (c) => c.getAssetStatus('images', 'urn:li:image:1')],
      ['a video being put together', (c) => c.finalizeVideoUpload(video, ['1'])],
    ])('is sent again for %s', async (_label, run) => {
      const { flakyClient, bodies } = flaky(unavailable());
      await run(flakyClient);
      expect(bodies).toHaveLength(2);
    });

    it.each([500, 502, 503, 504])('is sent again after HTTP %i', async (status) => {
      const { flakyClient, bodies } = flaky(() => Response.json({ message: 'Failed: Unsupported state' }, { status }));
      await flakyClient.getUserInfo();
      expect(bodies).toHaveLength(2);
    });

    it.each(['EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])('is sent again after %s', async (code) => {
      const { flakyClient, bodies } = flaky(broken(code));
      await flakyClient.getUserInfo();
      expect(bodies).toHaveLength(2);
    });

    it.each<[string, () => Response]>([
      ['LinkedIn refuses it', () => Response.json({ message: 'Bad' }, { status: 400 })],
      ['the rate limit is reached', () => Response.json({ message: 'Slow down' }, { status: 429 })],
      ['LinkedIn will never take it, although it answers with a 500', () => Response.json({ message: 'Unsupported video metric type: VIDEO_PLAY for non-video post' }, { status: 500 })],
      ['LinkedIn asks for a long wait', unavailable({ 'Retry-After': '6' })],
      ['there is no such server', broken('ENOTFOUND')],
      ['the server refuses the connection', broken('ECONNREFUSED')],
      ['the connector has a bug', () => { throw new TypeError('x is undefined'); }],
      ['it took too long', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
    ])('is not sent again when %s', async (_label, answer) => {
      const { flakyClient, waits, bodies } = flaky(answer);
      await expect(flakyClient.getUserInfo()).rejects.toThrow();
      expect(bodies).toHaveLength(1);
      expect(waits).toEqual([]);
    });

    it('waits as long as LinkedIn asks, up to 5 seconds', async () => {
      const { flakyClient, waits } = flaky(unavailable({ 'Retry-After': '5' }), unavailable({ 'Retry-After': '1' }));
      await flakyClient.getUserInfo();
      expect(waits).toEqual([5000, 2000]);
    });

    it('waits until the time LinkedIn names, when it gives one instead of seconds', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-18T12:00:00Z') });
      onTestFinished(() => void vi.useRealTimers());
      const { flakyClient, waits } = flaky(unavailable({ 'Retry-After': 'Sun, 18 Oct 2026 12:00:05 GMT' }), unavailable({ 'Retry-After': 'Sun, 18 Oct 2026 11:59:00 GMT' }));
      await flakyClient.getUserInfo();
      expect(waits).toEqual([5000, 2000]);
      const late = flaky(unavailable({ 'Retry-After': 'Sun, 18 Oct 2026 12:00:06 GMT' }));
      await expect(late.flakyClient.getUserInfo()).rejects.toThrow('Unavailable');
      expect(late.waits).toEqual([]);
    });

    it('waits as usual when it can make nothing of what LinkedIn asks', async () => {
      const { flakyClient, waits } = flaky(unavailable({ 'Retry-After': 'soon' }));
      await flakyClient.getUserInfo();
      expect(waits).toEqual([500]);
    });

    it.each<[string, (client: LinkedInClient) => Promise<unknown>, unknown]>([
      ['the member', (c) => c.getUserInfo(), { ...MEMBER, status: 'AVAILABLE' }],
      ['the status of an upload', (c) => c.getAssetStatus('images', 'urn:li:image:1'), 'AVAILABLE'],
    ])('is sent again when the answer about %s breaks off', async (_label, run, expected) => {
      const { flakyClient, waits } = flaky(brokenOff);
      expect(await run(flakyClient)).toEqual(expected);
      expect(waits).toEqual([500]);
    });

    it.each<[string, (client: LinkedInClient) => Promise<unknown>]>([
      ['an image', (c) => c.initializeUpload('images', 'urn:li:person:1')],
      ['a video', (c) => c.initializeVideoUpload('urn:li:person:1', 1)],
    ])('is sent again when the answer to registering %s breaks off, up to twice', async (_label, run) => {
      const { flakyClient, waits, bodies } = flaky(brokenOff, brokenOff, brokenOff, brokenOff);
      await expect(run(flakyClient)).rejects.toThrow('terminated');
      expect(waits).toEqual([500, 2000]);
      expect(bodies).toHaveLength(3);
    });

    it('is not sent again once the caller gave up', async () => {
      const { flakyClient, bodies, controller } = flaky(() => {
        controller.abort(new Error('Given up'));
        return Response.json({}, { status: 503 });
      });
      await expect(flakyClient.upload('https://upload.example/', PNG)).rejects.toThrow('Given up');
      expect(bodies).toHaveLength(1);
    });

    describe('when the user could see it twice', () => {
      const post = { author: 'urn:li:person:1', commentary: 'Hi', visibility: 'PUBLIC' } as const;
      const visible = [
        (c: LinkedInClient) => c.createPost(post),
        (c: LinkedInClient) => c.createComment('urn:li:share:1', 'urn:li:person:1', 'Hi'),
        (c: LinkedInClient) => c.deletePost('urn:li:share:1'),
      ];

      it.each<[string, () => Response]>([
        ['HTTP 503', unavailable()],
        ['ECONNRESET', broken('ECONNRESET')],
        ['EPIPE', broken('EPIPE')],
        ['ETIMEDOUT', broken('ETIMEDOUT')],
        ['UND_ERR_SOCKET', broken('UND_ERR_SOCKET')],
      ])('is never sent again after %s, as LinkedIn may have had it', async (_label, answer) => {
        for (const run of visible) {
          const { flakyClient, bodies } = flaky(answer);
          await expect(run(flakyClient)).rejects.toThrow();
          expect(bodies).toHaveLength(1);
        }
      });

      it.each(['EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])('is sent again up to twice after %s, as LinkedIn never had it', async (code) => {
        for (const run of visible) {
          const { flakyClient, waits, bodies } = flaky(broken(code), broken(code), () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:1' } }));
          await run(flakyClient);
          expect(waits).toEqual([500, 2000]);
          expect(bodies).toHaveLength(3);
        }
        const { flakyClient, bodies } = flaky(broken(code), broken(code), broken(code), broken(code));
        await expect(flakyClient.createPost(post)).rejects.toThrow('fetch failed');
        expect(bodies).toHaveLength(3);
      });

      it.each<[string, Error]>([
        ['connecting to all its addresses took too long', Object.assign(new AggregateError([Object.assign(new Error('connect'), { syscall: 'connect' })]), { code: 'ETIMEDOUT' })],
        ['it hung up before the connection was secure', Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' })],
      ])('is sent again when %s, although the code alone would not tell', async (_label, cause) => {
        for (const run of visible) {
          const { flakyClient, bodies } = flaky(() => { throw new TypeError('fetch failed', { cause }); }, () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:1' } }));
          await run(flakyClient);
          expect(bodies).toHaveLength(2);
        }
      });

      it('is not sent again once the caller gave up', async () => {
        const { flakyClient, bodies, controller } = flaky(() => {
          controller.abort(new Error('Given up'));
          return broken('EAI_AGAIN')();
        });
        await expect(flakyClient.createPost(post)).rejects.toThrow('Given up');
        expect(bodies).toHaveLength(1);
      });
    });
  });

  describe('an access token LinkedIn rejects', () => {
    /** A client with a rejected token, and what `renewToken` gives in its place. */
    function rejected(renewToken?: () => Promise<string | undefined>) {
      linkedin.validTokens.clear();
      linkedin.validTokens.add('new-token');
      const renew = vi.fn(renewToken);
      return { renew, client: clientWith(renewToken && { renewToken: renew }) };
    }
    const sent = () => linkedin.requests.map(({ method, url, headers }) => `${method} ${url.pathname} ${headers.get('authorization')}`);
    const revoked = { name: 'LinkedInApiError', status: 401 };

    it('is replaced once, for the request and the ones after it', async () => {
      const { client, renew } = rejected(async () => 'new-token');
      expect(await client.getUserInfo()).toEqual(MEMBER);
      await client.deletePost('urn:li:share:1');
      expect(sent()).toEqual(['GET /v2/userinfo Bearer li-token', 'GET /v2/userinfo Bearer new-token', 'DELETE /rest/posts/urn%3Ali%3Ashare%3A1 Bearer new-token']);
      expect(renew).toHaveBeenCalledTimes(1);
    });

    it('is replaced once for requests sent at once, also for uploads', async () => {
      const { client, renew } = rejected(async () => 'new-token');
      linkedin.on('PUT /', ({ headers }) =>
        headers.get('authorization') !== 'Bearer new-token' ? Response.json({ message: 'Unauthorized' }, { status: 401 }) : undefined,
      );
      await Promise.all([client.upload('https://upload.linkedin.test/images/1', PNG), client.upload('https://upload.linkedin.test/images/2', PNG)]);
      expect(sent()).toEqual([1, 2, 1, 2].map((n, index) => `PUT /images/${n} Bearer ${index < 2 ? 'li-token' : 'new-token'}`));
      expect(linkedin.requests[2]!.body).toEqual(PNG);
      expect(renew).toHaveBeenCalledTimes(1);
    });

    it('fails the request when there is no other, or that is rejected too', async () => {
      await expect(rejected().client.getUserInfo()).rejects.toMatchObject(revoked);
      const none = rejected(async () => undefined);
      await expect(none.client.getUserInfo()).rejects.toMatchObject(revoked);
      await expect(none.client.getUserInfo()).rejects.toMatchObject(revoked);
      expect(none.renew).toHaveBeenCalledTimes(1);
      linkedin.requests.length = 0;
      const again = rejected(async () => 'newer-token');
      await expect(again.client.getUserInfo()).rejects.toMatchObject(revoked);
      await expect(again.client.getUserInfo()).rejects.toMatchObject(revoked);
      expect(again.renew).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual(['li-token', 'newer-token', 'newer-token'].map((token) => `GET /v2/userinfo Bearer ${token}`));
    });

    it('fails the request, and the ones after it, with why it could not be replaced', async () => {
      const { client, renew } = rejected(async () => {
        throw new UserInputError('Not signed in yet.');
      });
      await expect(client.getUserInfo()).rejects.toThrow('Not signed in yet.');
      await expect(client.getUserInfo()).rejects.toThrow('Not signed in yet.');
      expect(sent()).toEqual(['GET /v2/userinfo Bearer li-token']);
      expect(renew).toHaveBeenCalledTimes(1);
    });

    it.each([403, 500])('is not what HTTP %i is about', async (status) => {
      const { client, renew } = rejected(async () => 'new-token');
      linkedin.refuse('/', status, 'No');
      await expect(client.deletePost('urn:li:share:1')).rejects.toMatchObject({ status });
      expect(renew).not.toHaveBeenCalled();
    });
  });

  it('turns error responses into LinkedInApiError', async () => {
    const revoked = new LinkedInClient({ accessToken: 'nope', version: new ApiVersion(), apiBaseUrl: API_BASE, fetch: linkedin.fetch });
    const error = await revoked.getUserInfo().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedInApiError);
    expect(error).toMatchObject({ status: 401, details: { code: 'REVOKED_ACCESS_TOKEN', serviceErrorCode: 65601 } });
    expect((error as Error).message).toContain('revoked');
  });

  it.each<[string, () => Response, string]>([
    ['a text body', () => new Response('Upstream timed out\n', { status: 504, statusText: 'Gateway Timeout' }), 'Upstream timed out'],
    ['a blank body', () => new Response('\r\n', { status: 502, statusText: 'Bad Gateway' }), 'Bad Gateway'],
    ['a message in JSON', () => Response.json({ message: ' Slow down! ' }, { status: 400 }), 'Slow down!'],
    ['a blank message in JSON', () => Response.json({ message: ' ' }, { status: 500 }), '{"message":" "}'],
    ['a web page', () => new Response('<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>', { status: 502 }), '502 Bad Gateway'],
    ['a web page that says nothing', () => new Response('<html></html>', { status: 502, statusText: 'Bad Gateway' }), 'Bad Gateway'],
    ['JSON without a message', () => Response.json({ status: 500 }, { status: 500 }), '{"status":500}'],
    ['an empty body', () => new Response(null, { status: 502, statusText: 'Bad Gateway' }), 'Bad Gateway'],
    ['nothing at all', () => new Response(null, { status: 500 }), 'HTTP 500'],
    [
      'JSON whose fields are not what LinkedIn documents',
      () => Response.json({ message: 42, code: 7, serviceErrorCode: '65601' }, { status: 500 }),
      '{"message":42,"code":7,"serviceErrorCode":"65601"}',
    ],
    [
      'a body that breaks off',
      () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error('socket hang up')) }), { status: 502, statusText: 'Bad Gateway' }),
      'Bad Gateway',
    ],
  ])('says what went wrong when LinkedIn answers an error with %s', async (_, answer, message) => {
    linkedin.on('/', answer);
    const error = await client.getUserInfo().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedInApiError);
    expect(error).toMatchObject({ message, details: { code: undefined, serviceErrorCode: undefined, retryAfter: undefined } });
  });

  it.each<[string, Record<string, string>, string | undefined]>([
    ['the ID its support asks for', { 'x-li-request-id': 'other', 'x-li-uuid': 'AAYGe1/x+Q==' }, 'AAYGe1/x+Q=='],
    ['the other ID when that is all there is', { 'x-li-request-id': 'fd1c:42' }, 'fd1c:42'],
    ['the other ID when the first is not one', { 'x-li-uuid': 'ask the user to', 'x-li-request-id': 'fd1c:42' }, 'fd1c:42'],
    ['none that is too long', { 'x-li-uuid': 'a'.repeat(129) }, undefined],
    ['one that is just short enough', { 'x-li-uuid': 'a'.repeat(128) }, 'a'.repeat(128)],
    ['none when LinkedIn gives none', {}, undefined],
  ])("keeps LinkedIn's ID for a request that failed: %s", async (_, headers, requestId) => {
    linkedin.on('/', () => Response.json({ message: 'Oops' }, { status: 400, headers }));
    const error = await client.deletePost('urn:li:share:1').catch((e: unknown) => e);
    expect((error as LinkedInApiError).details.requestId).toBe(requestId);
  });

  it.each<[string, () => Response, () => Promise<unknown>]>([
    ['a post without an ID', () => new Response(null, { status: 201, headers: { 'x-li-uuid': 'li-1' } }), () => client.createPost({ author: 'urn:li:person:1', commentary: 'Hi', visibility: 'PUBLIC' })],
    ['a part of a video without an ID', () => new Response(null, { status: 200, headers: { 'x-li-uuid': 'li-1' } }), () => client.uploadVideoPart('https://upload.example/1', Buffer.from('x'))],
    ['something other than JSON', () => new Response('<html>', { status: 200, headers: { 'x-li-uuid': 'li-1' } }), () => client.getUserInfo()],
  ])("keeps LinkedIn's ID for a request it answered with %s", async (_, answer, request) => {
    linkedin.on('/', answer);
    const error = await request().catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'LinkedInApiError', details: { requestId: 'li-1' } });
  });

  it('quotes at most 500 characters of an error body, and passes on Retry-After', async () => {
    const body = `${'x'.repeat(499)}${'😀'.repeat(100)}`;
    linkedin.on('/', () => new Response(body, { status: 429, headers: { 'Retry-After': '30' } }));
    const error = await client.deletePost('urn:li:share:1').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429, message: `${'x'.repeat(499)}😀`, details: { retryAfter: '30' } });
  });

  it('refuses an upload LinkedIn registered without saying where to send it', async () => {
    let value: unknown;
    for (const path of ['/rest/images', '/rest/documents']) linkedin.on(path, () => Response.json({ value }));
    for (value of [{ image: 'urn:li:image:1' }, { uploadUrl: 'https://upload.linkedin.test/1' }, undefined]) {
      const error = await client.initializeUpload('images', 'urn:li:person:abc123').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LinkedInApiError);
      expect(error).toMatchObject({ status: 200, message: 'LinkedIn returned an unexpected images upload response.' });
    }
    // A document's URN is under `document`, not `image`.
    value = { uploadUrl: 'https://upload.linkedin.test/2', image: 'urn:li:image:2' };
    await expect(client.initializeUpload('documents', 'urn:li:person:abc123')).rejects.toThrow('LinkedIn returned an unexpected documents upload response.');
    expect(linkedin.find('POST', '/rest/')).toHaveLength(4);
  });

  it.each([['a web page', '<html>Sign in to the Wi-Fi</html>'], ['nothing', ''], ['no object', 'null'], ['text', '"ok"']])(
    'says so, without asking again, when the answer is %s instead of data',
    async (_label, body) => {
      linkedin.on('/', () => new Response(body));
      for (const run of [
        () => client.getUserInfo(),
        () => client.getAssetStatus('images', 'urn:li:image:1'),
        () => client.initializeUpload('images', 'urn:li:person:abc123'),
        () => client.initializeVideoUpload('urn:li:person:abc123', 1),
      ]) {
        const before = linkedin.requests.length;
        const error = await run().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LinkedInApiError);
        expect(error).toMatchObject({
          status: 200,
          message: "LinkedIn's answer could not be read. Something between the connector and LinkedIn, such as a proxy or a Wi-Fi sign-in page, may have answered instead: check the internet connection and try again.",
        });
        expect(linkedin.requests).toHaveLength(before + 1);
      }
    },
  );

  it('asks for the statistics of a post, or of all, in the documented shapes', async () => {
    const asked = async (...args: Parameters<LinkedInClient['getPostStatistic']>) => {
      expect(await client.getPostStatistic(...args)).toBe(args[0].length);
      const { url } = linkedin.requests.at(-1)!;
      return url.pathname + url.search;
    };
    const path = '/rest/memberCreatorPostAnalytics?';
    expect(await asked('REACTION', 'urn:li:share:7', {})).toBe(`${path}q=entity&entity=(share:urn%3Ali%3Ashare%3A7)&queryType=REACTION&aggregation=TOTAL`);
    expect(await asked('COMMENT', 'urn:li:ugcPost:7', { from: '2024-05-04', until: '2024-12-31' })).toBe(
      `${path}q=entity&entity=(ugc:urn%3Ali%3AugcPost%3A7)&queryType=COMMENT&aggregation=TOTAL&dateRange=(start:(day:4,month:5,year:2024),end:(day:31,month:12,year:2024))`,
    );
    expect(await asked('IMPRESSION', undefined, { from: '2024-05-04' })).toBe(`${path}q=me&queryType=IMPRESSION&aggregation=TOTAL&dateRange=(start:(day:4,month:5,year:2024))`);
    expect(await asked('IMPRESSION', undefined, { until: '2024-05-04' })).toBe(`${path}q=me&queryType=IMPRESSION&aggregation=TOTAL&dateRange=(end:(day:4,month:5,year:2024))`);
  });

  it('adds up what LinkedIn counts, and says nothing when it does not', async () => {
    let elements: unknown;
    linkedin.on('/rest/memberCreatorPostAnalytics', () => Response.json({ elements }));
    for (const [answer, count] of [[[{ count: 0 }], 0], [[{ count: 3 }, { count: 4 }, {}], 7], [[], undefined], [[{ count: '3' }], undefined], [undefined, undefined]] as const) {
      elements = answer;
      expect(await client.getPostStatistic('REACTION', undefined, {})).toBe(count);
    }
  });

  it('asks for the statistics of each day, and reads on when LinkedIn gives them in parts', async () => {
    const period = { from: '2024-05-04', until: '2024-05-06' };
    expect(await client.getDailyPostStatistic('REACTION', 'urn:li:share:7', period)).toEqual([{ day: '2024-05-04', count: 8 }, { day: '2024-05-05', count: 8 }]);
    const path = '/rest/memberCreatorPostAnalytics?q=entity&entity=(share:urn%3Ali%3Ashare%3A7)&queryType=REACTION&aggregation=DAILY&dateRange=(start:(day:4,month:5,year:2024),end:(day:6,month:5,year:2024))';
    const asked = () => linkedin.requests.splice(0).map(({ url }) => url.pathname + url.search);
    expect(asked()).toEqual([path]);

    const day = (day: number, count: unknown = day) => ({ count, dateRange: { start: { day, month: 12, year: 987 } } });
    const next = [{ rel: 'prev' }, { rel: 'next' }];
    const answers: unknown[] = [
      { elements: [day(1), day(2)], paging: { links: next } },
      // What LinkedIn doesn't say is left out.
      { elements: [day(3), day(4, null), { count: 5 }, { count: 6, dateRange: { start: { day: 6, month: 1 } } }], paging: { links: [{ rel: 'prev' }] } },
    ];
    linkedin.on('/rest/memberCreatorPostAnalytics', () => Response.json(answers.shift()));
    expect(await client.getDailyPostStatistic('REACTION', 'urn:li:share:7', period)).toEqual([1, 2, 3].map((n) => ({ day: `0987-12-0${n}`, count: n })));
    expect(asked()).toEqual([path, `${path}&start=2`]);
    answers.push({ paging: { links: next } });
    expect(await client.getDailyPostStatistic('REACTION', undefined, period)).toEqual([]);
    expect(asked()).toHaveLength(1);
  });

  it('gives up on days that never end', async () => {
    linkedin.on('/rest/memberCreatorPostAnalytics', () => Response.json({ elements: [{ count: 1, dateRange: { start: { day: 1, month: 2, year: 2026 } } }], paging: { links: [{ rel: 'next' }] } }));
    expect(await client.getDailyPostStatistic('REACTION', undefined, {})).toHaveLength(10);
    expect(linkedin.requests.map(({ url }) => url.searchParams.get('start'))).toEqual([null, '1', '2', '3', '4', '5', '6', '7', '8', '9']);
  });

  it("asks for the statistics of a Page's posts in the documented shapes", async () => {
    linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    const page = 'urn:li:organization:5';
    const asked = () => {
      const { url } = linkedin.requests.at(-1)!;
      return url.pathname + url.search;
    };
    const path = '/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=urn%3Ali%3Aorganization%3A5';
    const counts = { impressionCount: 80, likeCount: 5, commentCount: 2, shareCount: 1, clickCount: 9 };
    expect(await client.getPageStatistics(page)).toEqual([{ counts: { ...counts, uniqueImpressionsCount: 60 } }]);
    expect(asked()).toBe(path);
    expect(await client.getPageStatistics(page, { postUrns: ['urn:li:share:7', 'urn:li:share:8'] })).toEqual([{ postUrn: 'urn:li:share:7', counts }, { postUrn: 'urn:li:share:8', counts }]);
    expect(asked()).toBe(`${path}&shares=List(urn%3Ali%3Ashare%3A7,urn%3Ali%3Ashare%3A8)`);
    expect(await client.getPageStatistics(page, { postUrns: ['urn:li:ugcPost:7'] })).toEqual([{ postUrn: 'urn:li:ugcPost:7', counts }]);
    expect(asked()).toBe(`${path}&ugcPosts=List(urn%3Ali%3AugcPost%3A7)`);
    expect(await client.getPageStatistics(page, { period: { from: '2019-03-01', until: '2019-03-03' } })).toEqual(
      ['2019-03-01', '2019-03-02'].map((day) => ({ day, counts: { ...counts, uniqueImpressionsCount: 60 } })),
    );
    expect(asked()).toBe(`${path}&timeIntervals=(timeRange:(start:1551398400000,end:1551571200000),timeGranularityType:DAY)`);

    linkedin.on('/rest/organizationalEntityShareStatistics', () => Response.json({ elements: [{ totalShareStatistics: { likeCount: -1, clickCount: '3' } }, {}] }));
    expect(await client.getPageStatistics(page, { period: { from: '2019-03-01' } })).toEqual([{ counts: { likeCount: -1 } }, { counts: {} }]);
    expect(asked()).toBe(`${path}&timeIntervals=(timeRange:(start:1551398400000),timeGranularityType:DAY)`);
    linkedin.reset();
    linkedin.on('/rest/organizationalEntityShareStatistics', () => Response.json({}));
    expect(await client.getPageStatistics(page, { period: { until: '2019-03-03' } })).toEqual([]);
    expect(asked()).toBe(`${path}&timeIntervals=(timeRange:(end:1551571200000),timeGranularityType:DAY)`);
  });

  it('lets others repost a post unless told otherwise', async () => {
    const post = { author: 'urn:li:person:1', commentary: 'Hi', visibility: 'PUBLIC' } as const;
    await client.createPost(post);
    await client.createPost({ ...post, isReshareDisabledByAuthor: true });
    expect(linkedin.posts.map(({ isReshareDisabledByAuthor }) => isReshareDisabledByAuthor)).toEqual([false, true]);
  });

  it('reads all roles on Pages, ten at a time, by either name of the Page', async () => {
    linkedin.pageRoles = Array.from({ length: 21 }, (_, index) => [`${index}`, 'ANALYST']);
    expect(await client.getPageRoles()).toEqual(linkedin.pageRoles.map(([id, role]) => ({ organization: `urn:li:organization:${id}`, role })));
    expect(linkedin.find('GET', '/rest/organizationAcls').map(({ url }) => url.search)).toEqual([0, 10, 20].map((start) => `?q=roleAssignee&state=APPROVED&count=10&start=${start}`));
    linkedin.on('/rest/organizationAcls', () => Response.json({ elements: [{ role: 'ANALYST', organizationTarget: 'urn:li:organization:5' }, { role: 'ANALYST' }, { organization: 'urn:li:organization:6' }] }));
    expect(await client.getPageRoles()).toEqual([{ organization: 'urn:li:organization:5', role: 'ANALYST' }]);
  });

  it('stops reading roles on Pages after 100', async () => {
    linkedin.on('/rest/organizationAcls', () => Response.json({ elements: [{ role: 'ANALYST', organization: 'urn:li:organization:5' }], paging: { links: [{ rel: 'prev' }, { rel: 'next' }] } }));
    expect(await client.getPageRoles()).toHaveLength(10);
  });

  it('looks up the names of Pages', async () => {
    linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    linkedin.pageNames = { 5: 'Acme', 6: 'Globex' };
    expect(await client.getPageName('5')).toBe('Acme');
    expect(await client.getPageNames(['5', '6', '7'])).toEqual({ 5: 'Acme', 6: 'Globex' });
    expect(linkedin.requests.at(-1)!.url.search).toBe('?ids=List(5,6,7)');
    linkedin.on('/rest/organizationsLookup', () => Response.json({}));
    expect(await client.getPageNames(['5'])).toEqual({});
  });

  it('returns the number of a comment when LinkedIn says no more, or its answer breaks off', async () => {
    const broken = () => new ReadableStream({ pull: (controller) => controller.error(new TypeError('terminated')) });
    for (const body of [null, 'OK', '[]', '{"commentUrn":7}', broken()]) {
      linkedin.on('POST /', () => new Response(body, { status: 201, headers: { 'x-restli-id': '42' } }));
      expect(await client.createComment('urn:li:share:1', 'urn:li:person:abc123', 'Nice')).toBe('42');
      linkedin.reset();
    }
  });

  it('returns no comment ID when LinkedIn sends none', async () => {
    linkedin.on('/', ({ url }) => (url.pathname.endsWith('/comments') ? new Response(null, { status: 201 }) : undefined));
    expect(await client.createComment('urn:li:share:1', 'urn:li:person:abc123', 'Nice')).toBeUndefined();
  });

  it('reports the rejected version when LinkedIn accepts none of the recent ones', async () => {
    linkedin.activeVersions = new Set();
    const version = new ApiVersion('202409', () => new Date('2026-10-17T00:00:00Z'));
    const stale = new LinkedInClient({ accessToken: 'li-token', version, apiBaseUrl: API_BASE, fetch: linkedin.fetch });
    const error = await stale.deletePost('urn:li:share:1').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 426, message: 'Requested version 20240901 is not active', details: { code: 'NONEXISTENT_VERSION' } });
    // The configured version, then the 13 months back from now.
    expect(linkedin.find('DELETE', '/rest/posts/')).toHaveLength(14);
    expect(version.value).toBe('202409');
  });

  it('recovers from a sunset API version and remembers the live one', async () => {
    const version = new ApiVersion('202409', () => new Date('2026-10-17T00:00:00Z'));
    linkedin.activeVersions = new Set(['202511', '202609']);
    const stale = new LinkedInClient({ accessToken: 'li-token', version, apiBaseUrl: API_BASE, fetch: linkedin.fetch });
    await stale.createPost({ author: 'urn:li:person:abc123', commentary: 'Hi', visibility: 'PUBLIC' });
    expect(version.value).toBe('202511');
    const posts = linkedin.find('POST', '/rest/posts');
    expect(posts.map((r) => r.headers.get('linkedin-version'))).toEqual(['202409', '202510', '202511']);
    // Subsequent calls use the discovered version directly.
    await stale.deletePost('urn:li:share:1');
    expect(linkedin.find('DELETE', '/rest/posts/')[0]!.headers.get('linkedin-version')).toBe('202511');
  });
});
