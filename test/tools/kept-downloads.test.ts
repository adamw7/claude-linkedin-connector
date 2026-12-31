import { describe, expect, it } from 'vitest';
import { ADA, ALL_SCOPES, call, changing, type Harness, harness, localAuth, OTHER_PNG, withWebAndFiles } from '../helpers/connector.js';
import { PNG, serve } from '../helpers/http.js';
import { signedInClient, startRemote } from '../helpers/remote.js';

withWebAndFiles();

/** A site with a page whose title and image change with every request, and how often each was asked for. */
async function site() {
  const asked: string[] = [];
  const { url } = await serve((req, res) => {
    asked.push(req.url!);
    const time = asked.filter((path) => path === req.url).length;
    if (req.url === '/page') res.setHeader('Content-Type', 'text/html').end(`<title>Title ${time}</title><meta property="og:image" content="/image">`);
    else res.end(Buffer.concat([PNG, Buffer.from(`${time}`)]));
  });
  return { url, asked, version: (time: number) => Buffer.concat([PNG, Buffer.from(`${time}`)]) };
}
const uploads = ({ linkedin }: Pick<Harness, 'linkedin'>) => linkedin.find('PUT', '/').map(({ body }) => Buffer.from(body as Uint8Array));

describe('files behind links', () => {
  it.each([['2025', false], ['2026', true]])('are published as they were in the preview, without downloading them again (%s protocol)', async (_era, modern) => {
    const { url, asked, version } = await site();
    const h = await harness({ modern });
    const post = { text: 'Look', article: { url: `${url}/page` } };
    expect((await call(h, 'linkedin_preview_post', post)).data!.linkPreview.title).toBe('Title 1');
    expect((await call(h, 'linkedin_create_post', post)).data!.linkPreview.title).toBe('Title 1');
    expect(asked).toEqual(['/page', '/image']);
    expect(uploads(h)).toEqual([version(1)]);
  });

  it('are published as they were when the user was asked, also without a preview', async () => {
    const linked = await changing(PNG, OTHER_PNG);
    const h = await harness({ askApproval: true, scopes: ALL_SCOPES, auth: localAuth({ scopes: ALL_SCOPES, member: ADA }), capabilities: { elicitation: { form: {} } } });
    const questions: string[] = [];
    h.client.setRequestHandler('elicitation/create', ({ params }) => {
      questions.push(params.message);
      return { action: 'accept', content: { approve: true } };
    });
    expect((await call(h, 'linkedin_create_post', { text: 'Look', images: [{ source: `${linked.url}/a.png` }] })).isError).toBe(false);
    expect(questions).toHaveLength(1);
    expect(uploads(h)).toEqual([PNG]);
  });

  it('are downloaded again for the next preview, as the user may have replaced them, and once they are published', async () => {
    const { url, asked, version } = await site();
    const h = await harness();
    const post = { text: 'Look', images: [{ source: `${url}/image` }] };
    await call(h, 'linkedin_preview_post', post);
    await call(h, 'linkedin_preview_post', post);
    expect(asked).toHaveLength(2);
    await call(h, 'linkedin_create_post', post);
    expect(asked).toHaveLength(2);
    await call(h, 'linkedin_create_post', post);
    expect(asked).toHaveLength(3);
    expect(uploads(h)).toEqual([version(2), version(3)]);
  });

  it('are downloaded again after a no, but not after a failure on the side of LinkedIn', async () => {
    const { url, asked } = await site();
    const h = await harness({ askApproval: true, auth: localAuth({ member: ADA }), capabilities: { elicitation: { form: {} } } });
    let action: 'accept' | 'decline' = 'decline';
    h.client.setRequestHandler('elicitation/create', () => ({ action, ...(action === 'accept' && { content: { approve: true } }) }));
    const post = { text: 'Look', images: [{ source: `${url}/image` }] };
    await call(h, 'linkedin_create_post', post);
    expect(asked).toHaveLength(1);
    action = 'accept';
    h.linkedin.refuse('POST /rest/posts', 422, 'Not now');
    expect((await call(h, 'linkedin_create_post', post)).isError).toBe(true);
    expect(asked).toHaveLength(2);
    h.linkedin.reset();
    expect((await call(h, 'linkedin_create_post', post)).isError).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it('are kept by a remote server too, which has a connector of its own for each call, for each account apart', async () => {
    const { url, asked, version } = await site();
    const remote = await startRemote();
    const post = { text: 'Look', images: [{ source: `${url}/image` }] };
    const ada = await signedInClient(remote);
    remote.linkedin.on('/v2/userinfo', () => Response.json({ sub: 'grace456', name: 'Grace Hopper' }));
    const grace = await signedInClient(remote);
    await ada.callTool({ name: 'linkedin_preview_post', arguments: post });
    await grace.callTool({ name: 'linkedin_create_post', arguments: post });
    expect(asked).toHaveLength(2);
    await ada.callTool({ name: 'linkedin_create_post', arguments: post });
    expect(asked).toHaveLength(2);
    expect(uploads(remote)).toEqual([version(2), version(1)]);
  });
});
