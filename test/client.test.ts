import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkedInApiError } from '../src/errors.js';
import { LinkedInClient } from '../src/linkedin/client.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { describeError, errorKind } from '../src/mcp/errors.js';
import { API_BASE, FakeLinkedIn, MEMBER } from './helpers/fake-linkedin.js';
import { PNG, startServer } from './helpers/http.js';

describe('LinkedInClient', () => {
  let linkedin: FakeLinkedIn;
  let client: LinkedInClient;

  beforeEach(() => {
    linkedin = new FakeLinkedIn();
    client = new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion('202609'), apiBaseUrl: API_BASE, fetch: linkedin.fetch });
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

  it('refuses a video upload LinkedIn did not describe, and a part it gave no ID', async () => {
    let value: unknown;
    linkedin.override(({ url }) => (url.pathname === '/rest/videos' ? Response.json({ value }) : undefined));
    const parts = [{ uploadUrl: 'https://upload.linkedin.test/videos/1/0', firstByte: 0, lastByte: 3 }];
    for (value of [undefined, { uploadInstructions: parts }, { video: 'urn:li:video:1' }, { video: 'urn:li:video:1', uploadInstructions: [] }]) {
      await expect(client.initializeVideoUpload('urn:li:person:abc123', 4)).rejects.toThrow('LinkedIn returned an unexpected videos upload response.');
    }
    value = { video: 'urn:li:video:1', uploadInstructions: parts };
    expect(await client.initializeVideoUpload('urn:li:person:abc123', 4)).toEqual({ urn: 'urn:li:video:1', uploadToken: '', parts });
    linkedin.override(({ method }) => (method === 'PUT' ? new Response(null, { status: 200 }) : undefined));
    await expect(client.uploadVideoPart(parts[0]!.uploadUrl, Buffer.from('abcd'))).rejects.toThrow(
      'LinkedIn accepted a part of the video but did not return its ID.',
    );
  });

  it('sends comments and reactions in the documented shapes', async () => {
    const id = await client.createComment('urn:li:share:1', 'urn:li:person:abc123', 'Nice');
    expect(id).toMatch(/^urn:li:comment:/);
    expect(linkedin.find('POST', '/rest/socialActions/urn%3Ali%3Ashare%3A1/comments')[0]!.json).toEqual({
      actor: 'urn:li:person:abc123',
      object: 'urn:li:share:1',
      message: { text: 'Nice' },
    });
    await client.createReaction('urn:li:share:1', 'urn:li:person:abc123', 'PRAISE');
    const reaction = linkedin.find('POST', '/rest/reactions')[0]!;
    expect(reaction.url.searchParams.get('actor')).toBe('urn:li:person:abc123');
    expect(reaction.json).toEqual({ root: 'urn:li:share:1', reactionType: 'PRAISE' });
  });

  describe('how long a request may take, and whether it stops when the caller gives up', () => {
    /** Answers any request, noting its signal and the time it was given. */
    function recorder(options: { timeoutMs?: number } = {}) {
      const signals: AbortSignal[] = [];
      const timeouts = vi.spyOn(AbortSignal, 'timeout');
      const controller = new AbortController();
      const value = { uploadUrl: 'https://upload.example/', image: 'urn:li:image:1', video: 'urn:li:video:1', uploadInstructions: [{}] };
      const recording = new LinkedInClient({
        accessToken: 'li-token',
        version: new ApiVersion('202609'),
        apiBaseUrl: API_BASE,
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
    ];
    const writes: Operation[] = [
      ['publishing a post', (c) => c.createPost({ author: 'urn:li:person:1', commentary: 'Hi', visibility: 'PUBLIC' })],
      ['editing a post', (c) => c.updatePostText('urn:li:share:1', 'Hi')],
      ['deleting a post', (c) => c.deletePost('urn:li:share:1')],
      ['commenting', (c) => c.createComment('urn:li:share:1', 'urn:li:person:1', 'Hi')],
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
      expect(timeouts.mock.calls).toEqual([[300_000], [300_000], [600_000]]);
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
    ['a text body', () => new Response('Upstream timed out', { status: 504, statusText: 'Gateway Timeout' }), 'Upstream timed out'],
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
    linkedin.override(answer);
    const error = await client.getUserInfo().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkedInApiError);
    expect(error).toMatchObject({ message, details: { code: undefined, serviceErrorCode: undefined, retryAfter: undefined } });
  });

  it('quotes at most 500 characters of an error body, and passes on Retry-After', async () => {
    const body = 'x'.repeat(2000);
    linkedin.override(() => new Response(body, { status: 429, headers: { 'Retry-After': '30' } }));
    const error = await client.deletePost('urn:li:share:1').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429, message: body.slice(0, 500), details: { retryAfter: '30' } });
  });

  it('refuses an upload LinkedIn registered without saying where to send it', async () => {
    let value: unknown;
    linkedin.override(({ url }) => (url.pathname === '/rest/images' || url.pathname === '/rest/documents' ? Response.json({ value }) : undefined));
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

  it('says that something else may have answered when an answer is not what LinkedIn sends', async () => {
    let body = '';
    linkedin.override(({ url }) => (url.hostname === new URL(API_BASE).hostname ? new Response(body) : undefined));
    for (body of ['<!DOCTYPE html><title>Hotel Wi-Fi: sign in</title>', '', 'null', '"text"']) {
      for (const request of [
        () => client.getUserInfo(),
        () => client.initializeUpload('images', 'urn:li:person:abc123'),
        () => client.initializeVideoUpload('urn:li:person:abc123', 1),
        () => client.getAssetStatus('images', 'urn:li:image:1'),
      ]) {
        const error = await request().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LinkedInApiError);
        expect(error).toMatchObject({ status: 200 });
        expect(describeError(error, 'local')).toBe(
          "LinkedIn's answer could not be read. Something on the network may have answered instead, such as the sign-in page of a Wi-Fi network or a company's filter: " +
            'open linkedin.com in a browser to check, then try again.',
        );
      }
    }
  });

  it('says that the connection broke when it does in the middle of an answer', async () => {
    const site = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
      res.write('{"sub":', () => res.destroy());
    });
    try {
      const cut = new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion('202609'), apiBaseUrl: site.url });
      const error = await cut.getUserInfo().catch((e: unknown) => e);
      expect(describeError(error, 'local')).toBe('Could not reach LinkedIn (UND_ERR_SOCKET). Check the internet connection and try again.');
      expect(errorKind(error)).toBe('TypeError: fetch failed (UND_ERR_SOCKET)');
    } finally {
      await site.close();
    }
  });

  it('returns no comment ID when LinkedIn sends none', async () => {
    linkedin.override(({ url }) => (url.pathname.endsWith('/comments') ? new Response(null, { status: 201 }) : undefined));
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
    const stale = new LinkedInClient({ accessToken: 'li-token', version, apiBaseUrl: API_BASE, fetch: linkedin.fetch });
    await stale.createPost({ author: 'urn:li:person:abc123', commentary: 'Hi', visibility: 'PUBLIC' });
    expect(version.value).toBe('202610');
    const posts = linkedin.find('POST', '/rest/posts');
    expect(posts.map((r) => r.headers.get('linkedin-version'))).toEqual(['202409', '202610']);
    // Subsequent calls use the discovered version directly.
    await stale.deletePost('urn:li:share:1');
    expect(linkedin.find('DELETE', '/rest/posts/')[0]!.headers.get('linkedin-version')).toBe('202610');
  });
});
