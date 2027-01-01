import { gzipSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_SCOPES } from '../../src/linkedin/scopes.js';
import { MediaBudget } from '../../src/mcp/media-budget.js';
import { WORDINGS } from '../../src/mcp/wording/index.js';
import { Sealer } from '../../src/remote/crypto.js';
import { MEMBER } from '../helpers/fake-linkedin.js';
import { dataUri, MP4, PDF, PNG, postSlowly } from '../helpers/http.js';
import { HEIC } from '../helpers/images.js';
import { mp4Lasting } from '../helpers/media.js';
import { Browser, connect } from '../helpers/oauth-client.js';
import { accessToken, logged, mcp, type Remote, SECRET, signedInClient, startRemote } from '../helpers/remote.js';
import { openUploadPage } from '../helpers/upload-page.js';

describe('the upload page', () => {
  /** A connected client that calls tools. */
  async function connected(remote: Remote) {
    const client = await signedInClient(remote);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const { structuredContent, content, isError } = await client.callTool({ name, arguments: args });
      return { data: structuredContent as Record<string, any> | undefined, text: isError ? (content as Array<{ text: string }>)[0]!.text : undefined };
    };
  }
  /** Sends a file as the page's script does. */
  const upload = async (link: string, data: Buffer, name = 'photo.png', headers: Record<string, string> = {}) => {
    const { origin, hash } = new URL(link);
    const response = await fetch(`${origin}/upload`, { method: 'POST', headers: { 'X-Upload-Ticket': hash.slice(1), 'X-File-Name': encodeURIComponent(name), ...headers }, body: data });
    return { status: response.status, ...((await response.json()) as { receipt?: string; error?: string; reason?: string; detail?: number }) };
  };
  const PAGE_POSTS = { scopes: [...DEFAULT_SCOPES, 'w_organization_social', 'w_organization_social_feed'] };
  const expired = { status: 403, error: 'This link no longer works. Ask Claude for a new one.', reason: 'ended' };

  it('gets the user’s own files into a post, without the server keeping anything', async () => {
    const remote = await startRemote({ askApproval: true });
    const call = await connected(remote);
    const { url, expiresInMinutes } = (await call('linkedin_get_upload_link', { count: 2 })).data!;
    expect(url).toMatch(new RegExp(`^${remote.base}/upload\\?kind=image&count=2#[\\w-]+$`));
    expect(expiresInMinutes).toBe(30);
    // Copied, as the server frees the memory of what it has passed on.
    const uploads: Buffer[] = [];
    remote.linkedin.on('/images/', ({ body }) => void uploads.push(Buffer.from(body as Uint8Array)));
    const first = await upload(url, PNG, 'Ferien/ä "1".png');
    // Another replica, or this one after a restart, takes the next as well.
    await remote.restart({ askApproval: true });
    const second = await upload(url, HEIC, 'IMG_1.HEIC');
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.receipt).toMatch(/^urn:li:image:D1\/urn:li:person:abc123\/\d+\/image%2Fpng\/Ferien%2F%C3%A4%20%221%22\.png\/[\w-]{43}$/);
    expect(uploads[0]!.equals(PNG)).toBe(true);
    // LinkedIn doesn't take a HEIC image.
    expect(uploads[1]!.subarray(0, 3).toString('hex')).toBe('ffd8ff');

    const args = { text: 'Holidays', images: [{ source: ` ${first.receipt}\n`, altText: 'A beach' }, { source: second.receipt }] };
    const { data: preview } = await call('linkedin_preview_post', args);
    expect(preview).toMatchObject({ images: 2, warnings: [expect.stringMatching(/^Image 2 has no altText/)] });
    const asked = await call('linkedin_create_post', args);
    expect(asked.text).toMatch(/With 2 images from the connector's upload page: "Ferien\/ä "1"\.png" \(PNG, 1 KB\), "IMG_1\.HEIC" \(JPEG, 1 KB\)\./);
    const sent = remote.linkedin.requests.length;
    expect((await call('linkedin_create_post', { ...args, confirmation: preview!.confirmation })).data).toMatchObject({ attachment: 'images' });
    expect(remote.linkedin.posts[0]!.content).toEqual({ multiImage: { images: [{ id: 'urn:li:image:D1', altText: 'A beach' }, { id: 'urn:li:image:D2' }] } });
    // Only the post, and whether LinkedIn is done with the images.
    expect(remote.linkedin.requests.slice(sent).map(({ method, url }) => `${method} ${decodeURIComponent(url.pathname)}`).sort()).toEqual([
      'GET /rest/images/urn:li:image:D1', 'GET /rest/images/urn:li:image:D2', 'POST /rest/posts',
    ]);
    expect(logged(remote, 'file_uploaded')).toEqual([
      { level: 'info', event: 'file_uploaded', kind: 'image', member: 'abc123', bytes: PNG.length, requestId: expect.any(String) },
      { level: 'info', event: 'file_uploaded', kind: 'image', member: 'abc123', bytes: HEIC.length, requestId: expect.any(String) },
    ]);
    expect(JSON.stringify(remote.logs)).not.toContain(new URL(url).hash.slice(1));
  });

  it('takes documents and videos too, as large as links may lead to', async () => {
    const remote = await startRemote();
    const call = await connected(remote);
    const linkFor = async (kind: string) => (await call('linkedin_get_upload_link', { kind })).data!.url as string;
    const document = await upload(await linkFor('document'), PDF, 'Q3 results.pdf');
    expect((await call('linkedin_create_post', { text: 'Results', document: { source: document.receipt } })).data).toMatchObject({ attachment: 'document' });
    const video = await upload(await linkFor('video'), MP4, 'demo.mp4');
    expect((await call('linkedin_preview_post', { text: 'Demo', video: { source: video.receipt } })).data).toMatchObject({ video: { megabytes: 1, captions: false, thumbnail: false } });
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: video.receipt } })).data).toMatchObject({ attachment: 'video' });
    expect(remote.linkedin.posts.map(({ content }) => content)).toEqual([{ media: { id: 'urn:li:document:D1', title: 'Q3 results' } }, { media: { id: video.receipt!.split('/')[0] } }]);
    const card = await upload(await linkFor('image'), PNG);
    const captions = 'Captions and a thumbnail have to go to LinkedIn together with the video, which has been uploaded already. Leave them out, or pass a link to the video.';
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: video.receipt, thumbnail: dataUri('image/png', PNG) } })).text).toBe(captions);
    expect((await call('linkedin_create_post', { text: 'Demo', video: { source: dataUri('video/mp4', MP4), thumbnail: card.receipt } })).text).toBe("A video's thumbnail can't come from the upload page. Pass a link to it.");
    expect((await call('linkedin_create_post', { text: 'Demo', document: { source: card.receipt } })).text).toBe('That is the code of an image ("photo.png"), not of a document.');
    expect((await call('linkedin_get_upload_link', { kind: 'video', count: 2 })).text).toBe('A post can have only one video. Only images can be several.');
  });

  it('says why it refuses a file, and lets the user choose another', async () => {
    const remote = await startRemote();
    const { url } = (await (await connected(remote))('linkedin_get_upload_link')).data!;
    expect(await upload(url, PDF, 'slides.pdf')).toEqual({ status: 400, error: expect.stringMatching(/^"slides\.pdf" is a PDF, not a JPEG, PNG or GIF image\./) });
    expect(await upload(url, Buffer.alloc(0))).toEqual({ status: 400, error: 'This file is empty. Choose another one.', reason: 'empty' });
    const large = Buffer.from(PNG);
    large.writeUInt32BE(9000, 16);
    large.writeUInt32BE(6000, 20);
    expect(await upload(url, large)).toEqual({ status: 400, error: 'This image has more than 36 megapixels, which LinkedIn may refuse. Choose a smaller copy.', reason: 'tooManyPixels' });
    expect(await upload(url, Buffer.alloc(20 * 1024 * 1024 + 1))).toEqual({ status: 400, error: 'This image is larger than 20 MB. Choose a smaller one.', reason: 'tooLarge', detail: 20 });
    const videos = (await (await connected(remote))('linkedin_get_upload_link', { kind: 'video' })).data!.url;
    expect(await upload(videos, mp4Lasting(1), 'IMG_2.MP4')).toEqual({ status: 400, error: '"IMG_2.MP4" lasts less than 3 seconds, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a longer one.' });
    remote.linkedin.refuse('/rest/images', 429, 'Slow down');
    expect(await upload(url, PNG)).toEqual({ status: 400, error: expect.stringContaining("LinkedIn's rate limit was reached") });
    expect(logged(remote, 'upload_failed').map(({ level, error }) => [level, error])).toEqual([
      ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'UserInputError'], ['warn', 'LinkedInApiError: HTTP 429'],
    ]);
    remote.linkedin.reset();
    expect((await upload(url, PNG)).status).toBe(200);
  });

  it('has another file take the place of the first where there can be only one, and says nothing more of those refused before', async () => {
    const remote = await startRemote();
    const call = await connected(remote);
    const open = async (args: object) => openUploadPage((await call('linkedin_get_upload_link', args as Record<string, unknown>)).data!.url);
    const refused = '"slides.pdf" is a PDF, not a JPEG, PNG or GIF image. Attach it as the post\'s document instead.';
    const one = await open({});
    expect(one.shown()).toEqual({ lines: [], codes: undefined, note: '' });
    await one.choose(['slides.pdf', PDF]);
    expect(one.shown()).toEqual({ lines: [refused], codes: undefined, note: '' });
    await one.choose(['wrong.png', PNG]);
    await one.copy();
    expect(one.shown()).toEqual({ lines: ['wrong.png: uploaded'], codes: ['wrong.png'], note: 'Copied. Now go back to Claude and paste it.' });
    // One that is refused doesn't.
    await one.choose(['slides.pdf', PDF]);
    expect(one.shown()).toEqual({ lines: ['wrong.png: uploaded', refused], codes: ['wrong.png'], note: 'Copied. Now go back to Claude and paste it.' });
    // What was copied is no longer what is there.
    await one.choose(['right.png', PNG]);
    expect(one.shown()).toEqual({ lines: ['right.png: uploaded'], codes: ['right.png'], note: '' });
    await one.copy();
    expect(one.clipboard.map((text) => text.split('/')[4])).toEqual(['wrong.png', 'right.png']);
    expect((await call('linkedin_preview_post', { text: 'Hi', images: [{ source: one.clipboard[1] }] })).data).toMatchObject({ attachment: 'image' });

    const document = await open({ kind: 'document' });
    await document.choose(['old.pdf', PDF]);
    await document.choose(['new.pdf', PDF]);
    expect(document.shown()).toEqual({ lines: ['new.pdf: uploaded'], codes: ['new.pdf'], note: '' });

    const several = await open({ count: 2 });
    await several.choose(['1.png', PNG], ['slides.pdf', PDF], ['2.png', PNG]);
    expect(several.shown()).toEqual({ lines: ['1.png: uploaded', refused, '2.png: uploaded'], codes: ['1.png', '2.png'], note: '' });
    await several.choose(['3.png', PNG]);
    expect(several.shown()).toEqual({ lines: ['1.png: uploaded', '2.png: uploaded', '3.png: uploaded'], codes: ['1.png', '2.png', '3.png'], note: '' });
  });

  it('takes files only with a link that was made for this, for half an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const remote = await startRemote();
    const call = await connected(remote);
    const { url } = (await call('linkedin_get_upload_link')).data!;
    for (const ticket of ['', 'made-up', url.split('#')[1]!.slice(0, -4)]) expect(await upload(`${remote.base}/upload#${ticket}`, PNG)).toEqual(expired);
    // Nor with what else the server has sealed, such as an access token.
    expect(await upload(`${remote.base}/upload#${await accessToken(remote)}`, PNG)).toEqual(expired);
    const size = await fetch(`${remote.base}/upload`, { method: 'POST', headers: { 'X-Upload-Ticket': new URL(url).hash.slice(1), 'Content-Encoding': 'gzip' }, body: gzipSync(PNG) });
    expect(size.status).toBe(411);
    expect(await size.json()).toEqual({ error: 'Your browser did not say how large the file is. Try another one.', reason: 'noSize' });
    expect(remote.linkedin.find('PUT', '/')).toEqual([]);
    vi.setSystemTime(Date.now() + 30 * 60 * 1000 - 1);
    expect((await upload(url, PNG)).status).toBe(200);
    vi.setSystemTime(Date.now() + 1);
    expect(await upload(url, PNG)).toEqual(expired);
  });

  /** The link linkedin_get_upload_link gives a client with this access token. */
  const linkWith = async (remote: Remote, bearer: string, kind = 'image'): Promise<string> => {
    const answer = await mcp(remote, bearer, 'tools/call', { name: 'linkedin_get_upload_link', arguments: { kind } });
    return /"url":"([^"]+)"/.exec((await answer.text()).replaceAll('\\"', '"'))![1]!;
  };

  it('takes no files any more once the client has ended the connection, but does for others', async () => {
    const remote = await startRemote();
    const [{ clientId, bearer }, other] = [await connect(remote), await connect(remote)];
    // Earlier versions gave tokens no ID of their connection.
    const sealer = new Sealer(SECRET);
    const { jti: _jti, ...older } = sealer.unseal<Record<string, unknown>>('access', bearer)!;
    const otherLink = await linkWith(remote, other.bearer);
    for (const token of [sealer.seal('access', older), bearer]) {
      const link = await linkWith(remote, token);
      expect((await upload(link, PNG)).status).toBe(200);
      await fetch(`${remote.base}/revoke`, { method: 'POST', body: new URLSearchParams({ client_id: clientId, token }) });
      const sent = remote.linkedin.requests.length;
      expect(await upload(link, PNG)).toEqual(expired);
      expect(remote.linkedin.requests).toHaveLength(sent);
      expect((await upload(otherLink, PNG)).status).toBe(200);
    }
  });

  const MB = 1024 * 1024;
  /** Sends a file as {@link upload} does, but only as much of it as is written. */
  const uploadSlowly = (link: string, size: number, name: string) => {
    const { origin, hash } = new URL(link);
    return postSlowly(`${origin}/upload`, size, { 'X-Upload-Ticket': hash.slice(1), 'X-File-Name': name });
  };
  const underWay = 'Other files of yours are still on their way. Choose this one again once they are done, or in a minute if the connection was lost.';
  /** Access tokens of two people. */
  async function adaAndGrace(remote: Remote) {
    const ada = await accessToken(remote);
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'grace' }));
    return { ada, grace: await accessToken(remote) };
  }

  it('keeps nobody waiting for the largest file of someone whose connection is slow', async () => {
    const remote = await startRemote({ mediaMemoryBytes: 100 * MB });
    const { ada, grace } = await adaAndGrace(remote);
    const slow = await uploadSlowly(await linkWith(remote, ada, 'video'), 100 * MB, 'long.mp4');
    slow.write(MP4);
    // One account can't take the room of the others with several at once either.
    const photo = await linkWith(remote, ada);
    expect(await upload(photo, PNG)).toEqual({ status: 400, error: underWay });
    for (const [kind, file] of [['image', PNG], ['document', PDF], ['video', MP4]] as const) {
      expect([kind, (await upload(await linkWith(remote, grace, kind), file)).status]).toEqual([kind, 200]);
    }
    // Nor do those who post from Claude.
    const preview = await mcp(remote, grace, 'tools/call', { name: 'linkedin_preview_post', arguments: { text: 'Hi', images: [{ source: dataUri('image/png', PNG) }] } });
    expect(await preview.text()).toContain('"images":1');
    slow.leave();
    await vi.waitFor(async () => expect((await upload(photo, PNG)).status).toBe(200));
    // Nobody is there to be told what became of the one that was broken off.
    expect(new Set(logged(remote, 'upload_failed').map(({ bytes }) => bytes))).toEqual(new Set([PNG.length]));
  });

  it('takes a file however slowly it comes, unless nothing comes any more', async () => {
    const remote = await startRemote();
    const link = await linkWith(remote, await accessToken(remote));
    const uploads: Buffer[] = [];
    remote.linkedin.on('/images/', ({ body }) => void uploads.push(Buffer.from(body as Uint8Array)));
    const timers = vi.spyOn(globalThis, 'setTimeout');
    onTestFinished(() => timers.mockRestore());
    /** Starts to send a file, and waits until the server has its first bytes; `timer` is what ends it when no more come. */
    const started = async () => {
      timers.mockClear();
      const slow = await uploadSlowly(link, PNG.length, 'photo.png');
      const index = timers.mock.calls.findIndex(([, ms]) => ms === 30_000);
      const timer = timers.mock.results[index]!.value as NodeJS.Timeout;
      const refreshed = vi.spyOn(timer, 'refresh');
      slow.write(PNG.subarray(0, 20));
      await vi.waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
      return { slow, timer, timeIsUp: timers.mock.calls[index]![0] };
    };
    const { slow, timer } = await started();
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    onTestFinished(() => cleared.mockRestore());
    slow.write(PNG.subarray(20));
    expect(await slow.answer).toMatchObject({ status: 200 });
    expect(uploads).toEqual([PNG]);
    expect(cleared).toHaveBeenCalledWith(timer);

    const lost = await started();
    lost.timeIsUp();
    expect(await lost.slow.answer).toBe('hung up');
    // There is nobody to tell, so it is only noted as a request that was broken off.
    await vi.waitFor(() => expect(logged(remote, 'http_request').at(-1)).toMatchObject({ path: '/upload', aborted: true }));
    expect(logged(remote, 'upload_failed')).toEqual([]);
    expect(uploads).toHaveLength(1);
  });

  it('counts the copy made to send a photo or document on with the media of posts, and has none of a video', async () => {
    const remote = await startRemote();
    const bearer = await accessToken(remote);
    const reserve = vi.spyOn(MediaBudget.prototype, 'reserve');
    onTestFinished(() => reserve.mockRestore());
    for (const [kind, file, taken] of [['image', PNG, [PNG.length, PNG.length]], ['document', PDF, [PDF.length, PDF.length]], ['video', MP4, [MP4.length]]] as const) {
      reserve.mockClear();
      expect((await upload(await linkWith(remote, bearer, kind), file)).status).toBe(200);
      expect([kind, reserve.mock.calls.map(([bytes]) => bytes)]).toEqual([kind, taken]);
    }
  });

  it('frees the memory of a file once it is on LinkedIn or was refused, also of what it was converted to', async () => {
    const remote = await startRemote();
    const link = await linkWith(remote, await accessToken(remote));
    const sent: Uint8Array[] = [];
    remote.linkedin.on('/images/', ({ body }) => {
      sent.push(body as Uint8Array);
      expect(sent.at(-1)!.length).toBeGreaterThan(0);
      return undefined;
    });
    for (const photo of [PNG, HEIC]) expect((await upload(link, photo)).status).toBe(200);
    await vi.waitFor(() => expect(sent.map(({ length }) => length)).toEqual([0, 0]));
    const made = vi.spyOn(Buffer, 'allocUnsafeSlow');
    onTestFinished(() => made.mockRestore());
    expect((await upload(link, PDF, 'slides.pdf')).status).toBe(400);
    expect(made.mock.results.map(({ value }) => (value as Buffer).length)).toEqual([0]);
  });

  it('does not send on a file whose browser has left while it waited for its turn', async () => {
    // One photo at a time.
    const remote = await startRemote({ mediaMemoryBytes: PNG.length });
    const { ada, grace } = await adaAndGrace(remote);
    const [asked, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    remote.linkedin.on('/images/', async () => {
      asked.resolve();
      await go.promise;
      return undefined;
    });
    const first = upload(await linkWith(remote, ada), PNG);
    await asked.promise;
    const reserve = vi.spyOn(MediaBudget.prototype, 'reserve');
    onTestFinished(() => reserve.mockRestore());
    const link = await linkWith(remote, grace);
    const leaving = await uploadSlowly(link, PNG.length, 'photo.png');
    leaving.write(PNG);
    // All of it has come in.
    await vi.waitFor(() => expect(reserve).toHaveBeenCalledTimes(2));
    leaving.leave();
    await vi.waitFor(() => expect(logged(remote, 'http_request').at(-1)).toMatchObject({ path: '/upload', aborted: true }));
    go.resolve();
    expect((await first).status).toBe(200);
    expect((await upload(link, PNG)).status).toBe(200);
    expect(remote.linkedin.find('PUT', '/images/')).toHaveLength(2);
  });

  it('takes no files from someone who is no longer allowed, by member ID or email', async () => {
    const remote = await startRemote();
    const link = await linkWith(remote, await accessToken(remote));
    for (const [allowed, status] of [['abc123', 200], ['ada@example.com', 200], ['someone-else', 403]] as const) {
      await remote.restart({ allowedMembers: [allowed] });
      expect([allowed, (await upload(link, PNG)).status]).toEqual([allowed, status]);
    }
    const sent = remote.linkedin.requests.length;
    expect(await upload(link, PNG)).toEqual(expired);
    expect(remote.linkedin.requests).toHaveLength(sent);
  });

  it('gives receipts that only the same account can use, and nobody can change', async () => {
    const remote = await startRemote(PAGE_POSTS);
    remote.linkedin.grantedScope = PAGE_POSTS.scopes.join(',');
    const call = await connected(remote);
    const receipt = (await upload((await call('linkedin_get_upload_link')).data!.url, PNG)).receipt!;
    const publish = (source: string, args: object = {}) => call('linkedin_create_post', { text: 'Hi', images: [{ source }], ...args });
    const refused = (source: string) =>
      `"${source}" is not a code the connector's upload page gave this account, or not all of one. Have the user copy it again there, or get them a new link with linkedin_get_upload_link.`;
    for (const changed of [receipt.replace('photo', 'other'), receipt.slice(0, -1), 'urn:li:image:D1']) expect((await publish(changed)).text).toBe(refused(changed));
    remote.linkedin.on('/v2/userinfo', () => Response.json({ ...MEMBER, sub: 'grace', name: 'Grace Hopper' }));
    expect((await (await connected(remote))('linkedin_create_post', { text: 'Hi', images: [{ source: receipt }] })).text).toBe(refused(receipt));
    remote.linkedin.reset();
    const again = 'Have the user upload it again, with a link for the right one from linkedin_get_upload_link.';
    expect((await publish(receipt, { organization: '77' })).text).toBe(
      `"photo.png" was uploaded for the user themselves to publish, and LinkedIn doesn't take it from the Page https://www.linkedin.com/company/77/. ${again}`,
    );
    const ofPage = (await upload((await call('linkedin_get_upload_link', { organization: '77' })).data!.url, PNG)).receipt!;
    expect((remote.linkedin.requests.findLast(({ url }) => url.pathname === '/rest/images')!.json as Record<string, any>).initializeUploadRequest).toEqual({ owner: 'urn:li:organization:77' });
    expect((await publish(ofPage)).text).toBe(`"photo.png" was uploaded for the Page https://www.linkedin.com/company/77/ to publish, and LinkedIn doesn't take it from the user themselves. ${again}`);
    expect(remote.linkedin.posts).toEqual([]);
    expect((await publish(ofPage, { organization: '77' })).data).toMatchObject({ author: 'urn:li:organization:77' });
    // The same goes for the image of a comment.
    const comment = (organization?: string) => call('linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Look', image: ofPage, organization });
    expect((await comment('78')).text).toBe(
      `"photo.png" was uploaded for the Page https://www.linkedin.com/company/77/ to publish, and LinkedIn doesn't take it from the Page https://www.linkedin.com/company/78/. ${again}`,
    );
    expect((await comment('77')).data).toMatchObject({ actor: 'urn:li:organization:77' });
    expect(remote.linkedin.find('POST', '/rest/socialActions/').map(({ json }) => (json as Record<string, unknown>).content)).toEqual([[{ entity: { image: ofPage.split('/')[0] } }]]);
  });

  it('is a page anyone can open, which runs only its own script', async () => {
    const remote = await startRemote();
    const open = async (query: string) => {
      const response = await fetch(`${remote.base}/upload${query}`);
      return { response, html: await response.text() };
    };
    const { response, html } = await open('?kind=image&count=3');
    const nonce = /<script nonce="([^"]+)">/.exec(html)![1]!;
    expect(response.headers.get('content-security-policy')).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'`,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('<h1>Upload images for your LinkedIn post</h1>');
    expect(html).toContain('accept="image/jpeg,image/png,image/gif,image/webp,image/avif" aria-label="Choose images" multiple>');
    expect((await open('?kind=image&count=3')).html).not.toContain(nonce);
    const one = (await open('?kind=document&count=3')).html;
    expect(one).toContain('<h1>Upload a document for your LinkedIn post</h1>');
    expect(one).not.toContain(' multiple>');
    // A link that was damaged still leads somewhere.
    expect((await open('?kind=%22%3E%3Cscript%3E&count=x')).html).toContain('<h1>Upload an image for your LinkedIn post</h1>');
  });

  it('is in the language of the browser, unless the settings name another', async () => {
    const open = async (remote: Remote, languages: string) => (await new Browser(languages).get(`${remote.base}/upload?kind=image&count=2`)).text();
    const remote = await startRemote();
    const polish = await open(remote, 'pl-PL,pl;q=0.9,en;q=0.8');
    const { upload } = WORDINGS.pl.pages;
    expect(polish).toContain('<html lang="pl">');
    for (const text of [`<title>${upload.title}</title>`, `<h1>${upload.heading.images}</h1>`, `<p>${upload.goesTo[1]} <strong>${upload.notPublished}</strong></p>`, `aria-label="${upload.choose.images}" multiple>`, `<p>${upload.copyThis}</p>`, `id="copy">${upload.copy}</button>`, `aria-label="${upload.toPaste}"`, upload.noScript]) {
      expect(polish).toContain(text);
    }
    // What the script says, in which it fills in the details.
    const { title: _title, heading: _heading, goesTo: _goesTo, notPublished: _notPublished, noScript: _noScript, choose: _choose, copyThis: _copyThis, toPaste: _toPaste, copy: _copy, ...said } = upload;
    expect(JSON.parse(/^const texts = (.*?);$/m.exec(polish)![1]!)).toEqual({ ...said, refused: upload.refused('{}'), tooLarge: upload.tooLarge('{}') });
    expect(await open(remote, 'ja, de;q=0.5')).toContain('<html lang="de">');
    for (const none of ['ja', '*']) expect(await open(remote, none)).toContain('<html lang="en">');
    expect(await open(await startRemote({ language: 'fr' }), 'pl')).toContain('<html lang="fr">');
  });

  it('is limited per address like the sign-in', async () => {
    const remote = await startRemote({ oauthRateLimit: 1 });
    expect((await fetch(`${remote.base}/upload`)).status).toBe(200);
    expect((await fetch(`${remote.base}/upload`)).status).toBe(429);
  });

  it('is what Claude is told to use for files attached to the chat', async () => {
    const client = await signedInClient(await startRemote());
    expect(client.getInstructions()).toContain('Give the user a page to upload it on with linkedin_get_upload_link, or ask for a link to the file itself.');
    const { tools } = await client.listTools();
    const { description } = tools.find(({ name }) => name === 'linkedin_create_post')!;
    expect(description).toContain('Give each file (source, thumbnail or captions) as an http(s) URL, a code from the page linkedin_get_upload_link leads to or a base64 data: URI (data: URIs up to about 20 MB; use a URL for larger files).');
    const link = async (scopes?: string[]) => (await (await signedInClient(await startRemote(scopes && { scopes }))).listTools()).tools.find(({ name }) => name === 'linkedin_get_upload_link')!.description;
    expect(await link()).toContain('to linkedin_preview_post and linkedin_create_post, in the order the user wants. The files can');
    // Posting as a Page takes another scope than commenting as one.
    expect(await link([...DEFAULT_SCOPES, 'w_organization_social'])).toContain('in the order the user wants. The files can be published only as the one the link was made for: the user, or the Page given as organization.');
    for (const scope of ['w_member_social_feed', 'w_organization_social_feed']) {
      expect(await link([...DEFAULT_SCOPES, scope])).toContain('in the order the user wants, or that of an image as the image of linkedin_comment_on_post. The files can');
    }
    const connections = tools.find(({ name }) => name === 'linkedin_read_connections')!;
    expect(JSON.stringify(connections.inputSchema)).not.toContain('upload_link');
  });
});
