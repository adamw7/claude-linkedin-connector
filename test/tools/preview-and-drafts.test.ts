import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Drafts } from '../../src/auth/drafts.js';
import { call, COMMENT_SCOPES, failsWith, FakeClock, files, harness, localAuth, offeredTools, PAGE_SCOPES, pageFetches, photo, TAG_FORMAT, web, withWebAndFiles } from '../helpers/connector.js';
import { tempDir } from '../helpers/files.js';
import { dataUri, PDF, PNG } from '../helpers/http.js';
import { HEIC } from '../helpers/images.js';
import { mp4Lasting, oleFile, pdfWithPages } from '../helpers/media.js';

withWebAndFiles();

describe('linkedin_preview_post', () => {
  it('says how to write a link it cannot use', async () => {
    const h = await harness();
    for (const url of ['example.com/blog', 'ftp://example.com/blog']) {
      const { isError, text } = await call(h, 'linkedin_preview_post', { text: 'Read this', article: { url } });
      expect(isError).toBe(true);
      expect(text).toContain(`article.url: "${url}" is not a web address. Pass the whole link, starting with https:// (or http://).`);
    }
  });

  it('refuses a link that looks like one to another site', async () => {
    const h = await harness();
    for (const url of ['https://linkedin.com@example.com/', 'https://linkedin.com:443@example.com/', 'https://:linkedin.com@example.com/']) {
      const { isError, text } = await call(h, 'linkedin_create_post', { text: 'Read this', article: { url, title: 'News' } });
      expect(isError).toBe(true);
      expect(text).toContain(`article.url: "${url}" has a name before the site's, up to the @, which can hide where it leads. Pass the link without that.`);
    }
    expect(h.linkedin.requests).toHaveLength(0);
    // As in the addresses of some blogs.
    expect((await call(h, 'linkedin_preview_post', { text: 'Read this', article: { url: `${web.url}/@ada` } })).data!.linkPreview).toMatchObject({ url: `${web.url}/@ada` });
  });

  it('checks a post without signing in or calling LinkedIn, and flags Markdown', async () => {
    const h = await harness({ auth: localAuth({ signedIn: false }) });
    const result = await call(h, 'linkedin_preview_post', { text: 'Big **news** from @Grace', visibility: 'CONNECTIONS' });
    expect(result.isError).toBe(false);
    expect(result.data).toEqual({
      characters: 24,
      visibility: 'CONNECTIONS',
      attachment: 'none',
      warnings: [
        'The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.',
        `@mentions don't tag anyone: "@Name" shows as plain text and nobody is notified. ${TAG_FORMAT}`,
      ],
    });
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('shows the link preview card the post will get', async () => {
    const h = await harness();
    const url = `${web.url}/article`;
    const { data } = await call(h, 'linkedin_preview_post', { text: 'Read this', article: { url } });
    expect(data).toEqual({
      characters: 9,
      visibility: 'PUBLIC',
      attachment: 'article',
      linkPreview: { url, title: 'Engines & Ideas', description: 'A note.', thumbnail: true, imageUrl: `${web.url}/card.png` },
      warnings: [],
    });
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('warns when the link preview would come out bare', async () => {
    const h = await harness();
    const hostname = new URL(web.url).hostname;
    const bare = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: `${web.url}/bare` } });
    expect(bare.data!.linkPreview).toEqual({ url: `${web.url}/bare`, title: hostname, thumbnail: false });
    expect(bare.data!.warnings).toEqual([
      `The link preview's title is just "${hostname}": the page has none. Pass article.title (and description) to set it.`,
      'The link preview has no image: the page offers none that LinkedIn takes. Pass article.thumbnail to add one.',
    ]);

    const webp = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: `${web.url}/webp-card` } });
    expect(webp.data).toMatchObject({ linkPreview: { url: `${web.url}/webp-card`, title: 'Modern', thumbnail: true, imageUrl: `${web.url}/card.webp` }, warnings: [] });

    const svg = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: `${web.url}/svg-card` } });
    expect(svg.data!.linkPreview).toEqual({ url: `${web.url}/svg-card`, title: 'Newest', thumbnail: false });
    expect(svg.data!.warnings).toEqual(['The link preview has no image: the page offers none that LinkedIn takes. Pass article.thumbnail to add one.']);

    // The page has an image, so the format isn't what's wrong with it.
    const broken = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: `${web.url}/broken-card` } });
    expect(broken.data!.linkPreview).toEqual({ url: `${web.url}/broken-card`, title: 'Broken', thumbnail: false });
    expect(broken.data!.warnings).toEqual([
      `The link preview has no image: the page's own could not be loaded. Fetching ${web.url}/gone.png failed with HTTP 404: there is nothing at that address. Check the link. Pass article.thumbnail to add one.`,
    ]);

    const missing = `${web.url}/missing-page`;
    const unreadable = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: missing } });
    const unread = (url: string, reason: string) =>
      `${url} could not be read. ${reason} Some sites only refuse apps: have the user open the link to check that it works before it is published.`;
    const notFound = unread(missing, `Fetching ${missing} failed with HTTP 404: there is nothing at that address. Check the link.`);
    expect(unreadable.data!.warnings).toEqual([
      notFound,
      `The link preview's title is just "${hostname}": the page could not be read. Pass article.title (and description) to set it.`,
      'The link preview has no image. Pass article.thumbnail to add one.',
    ]);
    const botCheck = `${web.url}/bot-check`;
    const checked = await call(h, 'linkedin_preview_post', { text: 'Look', article: { url: botCheck } });
    expect(checked.data!.linkPreview).toEqual({ url: botCheck, title: hostname, thumbnail: false });
    expect(checked.data!.warnings).toEqual([
      unread(botCheck, 'The site answered with a check for bots instead of the page.'),
      `The link preview's title is just "${hostname}": the page could not be read. Pass article.title (and description) to set it.`,
      'The link preview has no image. Pass article.thumbnail to add one.',
    ]);
    const withThumbnail = await call(h, 'linkedin_preview_post', {
      text: 'Look',
      article: { url: missing, title: 'Mine', thumbnail: join(files, 'photo.png') },
    });
    expect(withThumbnail.data!.linkPreview).toEqual({ url: missing, title: 'Mine', thumbnail: true });
    // The card is as the user wants it, but the link may be mistyped.
    expect(withThumbnail.data!.warnings).toEqual([notFound]);
  });

  it('warns that a link in the text gets no preview card, unless it is also the article', async () => {
    const h = await harness();
    const linked = await call(h, 'linkedin_preview_post', { text: 'Out now: https://example.com/launch' });
    expect(linked.data!.warnings).toEqual([
      'The text has a link, but LinkedIn shows no preview card for links in the text. To show one, also pass the link as article.url.',
    ]);
    expect((await call(h, 'linkedin_preview_post', { text: 'Out now (HTTP://example.com)' })).data!.warnings).toHaveLength(1);
    expect((await call(h, 'linkedin_preview_post', { text: 'Always use https:// for logins' })).data!.warnings).toEqual([]);
    const url = `${web.url}/article`;
    expect((await call(h, 'linkedin_preview_post', { text: `Read ${url}`, article: { url } })).data!.warnings).toEqual([]);
    // A post with images can't have a card as well.
    const images = [{ ...photo(), altText: 'A pixel' }];
    expect((await call(h, 'linkedin_preview_post', { text: 'More on https://example.com', images })).data!.warnings).toEqual([]);
  });

  it('says by how much text is too long, which Claude cannot count', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    const invalid = (name: string, text: string) => ({ isError: true, data: undefined, text: `Input validation error: Invalid arguments for tool ${name}: text: ${text}` });
    const long = 'x'.repeat(3214);
    const tooLong = 'The post text is 3214 characters long; LinkedIn allows 3000. Shorten it by at least 214 characters.';
    expect(await call(h, 'linkedin_preview_post', { text: long })).toEqual(invalid('linkedin_preview_post', tooLong));
    expect(await call(h, 'linkedin_create_post', { text: long })).toEqual(invalid('linkedin_create_post', tooLong));
    expect(await call(h, 'linkedin_edit_post', { post: 'urn:li:share:1', text: long })).toEqual(invalid('linkedin_edit_post', tooLong));
    expect(await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:1', text: 'x'.repeat(1251) })).toEqual(
      invalid('linkedin_comment_on_post', 'The comment is 1251 characters long; LinkedIn allows 1250. Shorten it by at least 1 character.'),
    );
    expect(h.linkedin.requests).toHaveLength(0);
    expect((await call(h, 'linkedin_preview_post', { text: 'x'.repeat(3000) })).data).toMatchObject({ characters: 3000 });
    expect((await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:1', text: 'x'.repeat(1250) })).isError).toBe(false);
  });

  it('counts an emoji as one character, as the limit does', async () => {
    const h = await harness();
    // 3001 characters, but 3011 UTF-16 units: an emoji is two of those.
    const text = `${'x'.repeat(2990)}${'🚀'.repeat(11)}`;
    expect((await call(h, 'linkedin_create_post', { text })).text).toBe(
      'Input validation error: Invalid arguments for tool linkedin_create_post: text: The post text is 3001 characters long; LinkedIn allows 3000. Shorten it by at least 1 character.',
    );
    expect((await call(h, 'linkedin_preview_post', { text: '🚀'.repeat(3000) })).data).toMatchObject({ characters: 3000 });
    expect((await call(h, 'linkedin_preview_post', { text: 'Launch 🚀' })).data).toMatchObject({ characters: 8 });
  });

  it('treats a blank title, description, thumbnail or alt text as not given', async () => {
    const h = await harness();
    const article = await call(h, 'linkedin_preview_post', { text: 'Read', article: { url: `${web.url}/article`, title: '', description: ' ', thumbnail: '' } });
    expect(article.data).toMatchObject({ linkPreview: { title: 'Engines & Ideas', description: 'A note.', thumbnail: true }, warnings: [] });
    await call(h, 'linkedin_create_post', { text: 'Slides', document: { source: `${web.url}/talk.pdf`, title: '' } });
    await call(h, 'linkedin_create_post', { text: 'Pic', images: [{ ...photo(), altText: '  ' }] });
    const [slides, pic] = h.linkedin.find('POST', '/rest/posts').map((r) => r.json as { content: { media: Record<string, unknown> } });
    expect(slides!.content.media.title).toBe('talk');
    expect(pic!.content.media).not.toHaveProperty('altText');
  });

  it('checks images and documents, and reports problems before anything is approved', async () => {
    const h = await harness();
    const images = await call(h, 'linkedin_preview_post', {
      text: 'Album',
      images: [{ ...photo(), altText: 'A pixel' }, { source: dataUri('image/png', PNG), altText: 'Another' }],
    });
    expect(images.data).toMatchObject({ attachment: 'images', images: 2, warnings: [] });
    const document = await call(h, 'linkedin_preview_post', { text: 'Slides', document: { source: `${web.url}/talk.pdf` } });
    expect(document.data).toMatchObject({ attachment: 'document', document: { title: 'talk' } });
    const wrong = await call(h, 'linkedin_preview_post', { text: 'Slides', images: [{ source: `${web.url}/talk.pdf` }] });
    expect(wrong).toMatchObject({ isError: true, text: expect.stringContaining("is a PDF, not a JPEG, PNG or GIF image. Attach it as the post's document instead.") });
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('reports documents and videos that LinkedIn would refuse only after the user has approved the post', async () => {
    const h = await harness();
    const refused = async (attachment: Record<string, unknown>) => {
      const { isError, text } = await call(h, 'linkedin_preview_post', { text: 'Look', ...attachment });
      expect(isError).toBe(true);
      return text.replace(/^"[^"]+"/, 'It');
    };
    const document = (data: Buffer) => ({ document: { source: dataUri('', data) } });
    expect(await refused(document(pdfWithPages(900)))).toBe('It has 900 pages, and LinkedIn takes 300 at most. Save the ones to show as a PDF of their own.');
    expect(await refused(document(oleFile('EncryptedPackage')))).toBe('It is an Office file with a password, not a PDF, DOC, DOCX, PPT or PPTX document. Save it without the password first, or export it as PDF.');
    expect(await refused(document(oleFile('Workbook')))).toBe('It is an Excel spreadsheet, not a PDF, DOC, DOCX, PPT or PPTX document. Export it as PDF first.');
    expect(await refused({ video: { source: dataUri('video/mp4', mp4Lasting(1)) } })).toBe('It lasts less than 3 seconds, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a longer one.');
    expect(await refused({ video: { source: dataUri('video/mp4', mp4Lasting(7200)) } })).toBe('It lasts 120 minutes, and LinkedIn takes videos of 3 seconds to 30 minutes. Use a shorter one.');

    // It may only be protected from being printed or changed, with which LinkedIn may take it.
    const locked = await call(h, 'linkedin_preview_post', { text: 'Look', ...document(pdfWithPages(3, '/Encrypt 5 0 R ')) });
    expect(locked.data!.warnings).toEqual([
      "The PDF is protected. If it asks for a password when it is opened, LinkedIn can't process it: have the user save it without one, or print it to a new PDF.",
    ]);
    expect((await call(h, 'linkedin_preview_post', { text: 'Look', ...document(pdfWithPages(3)) })).data!.warnings).toEqual([]);
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('does not read the page when the whole preview is given, but checks the thumbnail', async () => {
    const h = await harness();
    const url = `${web.url}/counted`;
    pageFetches.count = 0;
    const given = await call(h, 'linkedin_preview_post', {
      text: 'Mine',
      article: { url, title: 'My title', description: 'My description', thumbnail: join(files, 'photo.png') },
    });
    expect(given.data).toMatchObject({
      linkPreview: { url, title: 'My title', description: 'My description', thumbnail: true },
      warnings: [],
    });
    expect(given.data!.linkPreview.imageUrl).toBeUndefined();
    expect(pageFetches.count).toBe(0);

    const unusable = await call(h, 'linkedin_preview_post', {
      text: 'Mine',
      article: { url, title: 'My title', description: 'My description', thumbnail: `${web.url}/talk.pdf` },
    });
    expect(unusable).toMatchObject({ isError: true, text: expect.stringContaining('/talk.pdf" is a PDF, not a JPEG, PNG or GIF image.') });
  });

  it('shows the title a document will get', async () => {
    const h = await harness();
    const untitled = await call(h, 'linkedin_preview_post', { text: 'Deck', document: { source: dataUri('application/pdf', PDF) } });
    expect(untitled.data).toMatchObject({ attachment: 'document', document: { title: 'Document' } });
    const titled = await call(h, 'linkedin_preview_post', { text: 'Deck', document: { source: `${web.url}/talk.pdf`, title: 'Q3 results' } });
    expect(titled.data).toMatchObject({ document: { title: 'Q3 results' } });
  });

  it.each([
    ['notes.doc', 'notes'],
    ['deck.ppt', 'deck'],
    ['Deck.PPTX', 'Deck'],
    ['report.docx', 'report'],
    ['q3.pdf.final.pdf', 'q3.pdf.final'],
    ['slides.key', 'slides.key'],
  ])('titles a document named %s "%s"', async (name, title) => {
    const h = await harness();
    const { data } = await call(h, 'linkedin_preview_post', { text: 'Deck', document: { source: `${web.url}/docs/${name}` } });
    expect(data!.document).toEqual({ title });
  });

  it.each([
    ['/download?id=7', 'Q3 results – final'],
    ['/file', 'Board deck'],
    ['/path-in-name', 'deck'],
  ])('titles a document from %s by the file name its server gives, "%s"', async (path, title) => {
    const h = await harness();
    const { data } = await call(h, 'linkedin_preview_post', { text: 'Deck', document: { source: `${web.url}${path}` } });
    expect(data!.document).toEqual({ title });
  });

  it('warns of images with more pixels than LinkedIn is known to take', async () => {
    const sized = async (name: string, width: number, height: number) => {
      const png = Buffer.from(PNG);
      png.writeUInt32BE(width, 16);
      png.writeUInt32BE(height, 20);
      await writeFile(join(files, name), png);
      return { source: name, altText: 'Noise' };
    };
    const [huge, limit, fine] = [await sized('huge.png', 9000, 6000), await sized('limit.png', 36_152_320, 1), await sized('fine.png', 36_152_319, 1)];
    const h = await harness();
    const warnings = async (args: object) => (await call(h, 'linkedin_preview_post', { text: 'Pic', ...args })).data!.warnings;
    const advice = 'LinkedIn may refuse images of more than 36, and with one the post: a smaller copy is safer.';
    expect(await warnings({ images: [huge] })).toEqual([`The image has 54 megapixels. ${advice}`]);
    expect(await warnings({ images: [fine, huge, limit] })).toEqual([`Image 2 has 54 megapixels. ${advice}`, `Image 3 has 36 megapixels. ${advice}`]);
    expect(await warnings({ images: [fine] })).toEqual([]);
    const article = { url: 'https://example.com/', title: 'T', description: 'D', thumbnail: huge.source };
    expect(await warnings({ article })).toEqual([`The link preview's image has 54 megapixels. ${advice}`]);
  });

  it('shows Claude the images, and asks for what they are described as', async () => {
    const h = await harness();
    const preview = async (images: object[]) => {
      const result = await h.client.callTool({ name: 'linkedin_preview_post', arguments: { text: 'Look', images } });
      const [answer, ...pictures] = result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      return { warnings: JSON.parse(answer!.text!).warnings, pictures };
    };
    const picture = (data: Buffer, mimeType = 'image/png') => ({ type: 'image', data: data.toString('base64'), mimeType });
    const one = await preview([photo()]);
    expect(one.pictures).toEqual([{ type: 'text', text: 'The image:' }, picture(PNG)]);
    expect(one.warnings).toEqual([
      "The image has no altText, which tells people who can't see it what it shows. Write one from the picture, or ask the user what it shows if you can't see it, in the language of the post.",
    ]);
    const described = { ...photo(), altText: 'A pixel' };
    const { warnings, pictures } = await preview([photo(), described, { source: dataUri('image/heic', HEIC), altText: ' ' }, photo()]);
    expect(warnings).toEqual([
      "Images 1, 3 and 4 have no altText, which tells people who can't see them what they show. Write one from the picture, or ask the user what it shows if you can't see it, in the language of the post.",
    ]);
    expect(pictures.filter(({ type }) => type === 'text').map(({ text }) => text)).toEqual(['Image 1:', 'Image 2:', 'Image 3:', 'Image 4:']);
    expect(pictures[5]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect((await preview([described, photo()])).warnings).toEqual([expect.stringMatching(/^Image 2 has no altText, which tells people who can't see them/)]);
    // Clients take only so much in one answer.
    expect((await preview(Array.from({ length: 12 }, () => described))).pictures).toHaveLength(20);
    // A post without images has nothing to show.
    expect((await h.client.callTool({ name: 'linkedin_preview_post', arguments: { text: 'Hi' } })).content).toHaveLength(1);
  });

  it('shows small copies of large images, and leaves out what it cannot make one of', async () => {
    const h = await harness();
    // Large as files, though not in pixels.
    const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc(60_001 - data.length)]);
    const shown = async (...images: Array<[type: string, data: Buffer]>) => {
      const args = { text: 'Look', images: images.map(([type, data]) => ({ source: dataUri(type, data), altText: 'Noise' })) };
      const { content, isError } = await h.client.callTool({ name: 'linkedin_preview_post', arguments: args });
      expect(isError).toBeFalsy();
      return (content as Array<{ type: string; text?: string; mimeType?: string }>).slice(1).map(({ type, text, mimeType }) => (type === 'text' ? text : mimeType));
    };
    const gif = Buffer.from('GIF89a\x01\0\x01\0\0\0\0;', 'latin1');
    const damaged = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(70_000)]);
    expect(await shown(['image/png', padded(PNG)], ['image/gif', gif], ['image/gif', padded(gif)], ['image/jpeg', damaged], ['image/png', PNG])).toEqual([
      'Image 1:', 'image/jpeg', 'Image 2:', 'image/gif', 'Image 5:', 'image/png',
    ]);
  });

  it('says what readers see before they choose to see more', async () => {
    const h = await harness();
    const openingOf = async (text: string) => (await call(h, 'linkedin_preview_post', { text })).data!.opening;
    expect(await openingOf('One\nTwo\nThree')).toBeUndefined();
    expect(await openingOf('One\n\nTwo\n\nThree')).toBe('One\n\nTwo');
    expect(await openingOf(`We build @[Acme](urn:li:organization:12). ${'word '.repeat(100)}`)).toBe(`We build Acme. ${'word '.repeat(37).trim()}`);
  });

  it('is what Claude is told to check posts with', async () => {
    const h = await harness();
    expect(h.client.getInstructions()).toContain('Before asking for approval of a post, check it with linkedin_preview_post');
    const create = (await offeredTools(h)).linkedin_create_post!;
    expect(create.description).toContain('Check it with linkedin_preview_post first');
  });

  it('checks the Page ID', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    const result = await call(h, 'linkedin_preview_post', { text: 'News', organization: 'acme' });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('"acme" is not a LinkedIn organization ID') });
  });
});

describe('drafts', () => {
  const NOON = Date.parse('2026-12-30T12:00:00Z');
  const drafting = async (options: Parameters<typeof harness>[0] = {}) => {
    const clock = new FakeClock();
    clock.time = NOON;
    const drafts = new Drafts(join(await tempDir('drafts'), 'drafts.json'), clock.now);
    return { ...(await harness({ drafts, clock, ...options })), drafts, clock };
  };
  /** What a draft has of a post besides what the test gives it. */
  const DEFAULTS = { visibility: 'PUBLIC', allowReposts: true };

  it('are kept with everything a post has, by the day they are for', async () => {
    const h = await drafting();
    const images = [{ source: 'photo.png', altText: 'A pixel' }];
    const later = (await call(h, 'linkedin_save_draft', { text: 'Later', day: '2027-01-05', visibility: 'CONNECTIONS', images })).data!;
    expect(later).toEqual({ draft: expect.stringMatching(/^[0-9a-f]{6}$/), day: '2027-01-05' });
    h.clock.time += 1000;
    const some = (await call(h, 'linkedin_save_draft', { text: 'Some day, with **bold**' })).data!;
    expect(some.warnings).toEqual(['The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.']);
    h.clock.time += 1000;
    const today = (await call(h, 'linkedin_save_draft', { text: 'Today', day: '2026-12-30' })).data!;
    h.clock.time += 1000;
    const missed = (await call(h, 'linkedin_save_draft', { text: 'Missed', day: '2026-12-01' })).data!;
    expect((await call(h, 'linkedin_list_drafts')).data).toEqual({
      today: '2026-12-30',
      drafts: [
        { draft: missed.draft, day: '2026-12-01', due: true, post: { ...DEFAULTS, text: 'Missed' }, createdAt: '2026-12-30T12:00:03.000Z' },
        { draft: today.draft, day: '2026-12-30', due: true, post: { ...DEFAULTS, text: 'Today' }, createdAt: '2026-12-30T12:00:02.000Z' },
        { draft: later.draft, day: '2027-01-05', post: { ...DEFAULTS, text: 'Later', visibility: 'CONNECTIONS', images }, createdAt: '2026-12-30T12:00:00.000Z' },
        { draft: some.draft, post: { ...DEFAULTS, text: 'Some day, with **bold**' }, createdAt: '2026-12-30T12:00:01.000Z' },
      ],
    });
    expect(namesOf(await call(h, 'linkedin_list_drafts', { due: true }))).toEqual({ texts: ['Missed', 'Today'], others: 2 });
    expect(namesOf(await call(h, 'linkedin_list_drafts', { query: 'day some' }))).toEqual({ texts: ['Some day, with **bold**'], others: 3 });
    expect(namesOf(await call(h, 'linkedin_list_drafts', { query: 'nothing' }))).toEqual({ texts: [], others: 4 });
    // Nothing of this is LinkedIn's business.
    expect(h.linkedin.requests).toEqual([]);
  });

  const namesOf = ({ data }: { data?: Record<string, any> }) => ({ texts: data!.drafts.map(({ post }: { post: { text: string } }) => post.text), others: data!.others });

  it("are due by the user's day, not UTC's", async () => {
    const h = await drafting();
    await call(h, 'linkedin_save_draft', { text: 'New year', day: '2027-01-01' });
    // Tests run in Warsaw, an hour ahead.
    h.clock.time = Date.parse('2026-12-31T22:59:59Z');
    expect(namesOf(await call(h, 'linkedin_list_drafts', { due: true })).texts).toEqual([]);
    h.clock.time += 1000;
    expect((await call(h, 'linkedin_list_drafts', { due: true })).data).toMatchObject({ today: '2027-01-01', drafts: [{ due: true, post: { text: 'New year' } }] });
  });

  it('are replaced and deleted by their ID', async () => {
    const h = await drafting();
    const { draft } = (await call(h, 'linkedin_save_draft', { text: 'First', day: '2027-01-05' })).data!;
    h.clock.time += 60_000;
    // What was replaced may have had something the new one lacks by mistake.
    expect((await call(h, 'linkedin_save_draft', { draft, text: 'Second' })).data).toEqual({ draft, previous: { day: '2027-01-05', post: { ...DEFAULTS, text: 'First' } } });
    expect(await h.drafts.list()).toEqual([{ id: draft, post: { ...DEFAULTS, text: 'Second' }, createdAt: '2026-12-30T12:00:00.000Z', changedAt: '2026-12-30T12:01:00.000Z' }]);
    expect((await call(h, 'linkedin_delete_draft', { draft })).data).toEqual({ deleted: true, post: { ...DEFAULTS, text: 'Second' } });
    expect((await call(h, 'linkedin_list_drafts')).data).toEqual({ today: '2026-12-30', drafts: [] });
    const gone = `There is no draft "${draft}": it may have been published or deleted. linkedin_list_drafts has those there are.`;
    expect(await call(h, 'linkedin_delete_draft', { draft })).toEqual(failsWith(gone));
    expect(await call(h, 'linkedin_save_draft', { draft, text: 'Third' })).toEqual(failsWith(gone));
  });

  it('are new ones when the ID is blank, as Claude may leave it out', async () => {
    const h = await drafting();
    for (const draft of ['', ' ']) expect((await call(h, 'linkedin_save_draft', { draft, text: 'New' })).data).toEqual({ draft: expect.stringMatching(/^[0-9a-f]{6}$/) });
    expect(await h.drafts.list()).toHaveLength(2);
  });

  it('go once they are published, and stay when that fails', async () => {
    const h = await drafting();
    const { draft } = (await call(h, 'linkedin_save_draft', { text: 'Out now', day: '2026-12-30' })).data!;
    const { post } = (await call(h, 'linkedin_list_drafts')).data!.drafts[0];
    expect((await call(h, 'linkedin_preview_post', { ...post, draft })).isError).toBe(false);
    h.linkedin.refuse('/rest/posts', 422, 'Not now');
    expect((await call(h, 'linkedin_create_post', { ...post, draft })).isError).toBe(true);
    expect(await h.drafts.list()).toHaveLength(1);
    h.linkedin.reset();
    expect((await call(h, 'linkedin_create_post', { ...post, draft })).data).toEqual({
      postUrn: expect.any(String), url: expect.any(String), author: 'urn:li:person:abc123', visibility: 'PUBLIC', attachment: 'none', draft: { deleted: true },
    });
    expect(h.linkedin.posts.at(-1)).toMatchObject({ commentary: 'Out now' });
    expect(await h.drafts.list()).toEqual([]);
    // One deleted meanwhile doesn't keep a post from being published.
    expect(await call(h, 'linkedin_create_post', { text: 'Again', draft })).toMatchObject({
      isError: false,
      data: { draft: { deleted: false, problem: `There is no draft "${draft}": it may have been published or deleted. linkedin_list_drafts has those there are.` } },
    });
    // Claude may leave the ID blank.
    for (const none of ['', ' ']) expect((await call(h, 'linkedin_create_post', { text: 'Once more', draft: none })).data).not.toHaveProperty('draft');
  });

  it('are returned when what was published in their place is not the same, as with the ID of another', async () => {
    const h = await drafting();
    const { draft: other } = (await call(h, 'linkedin_save_draft', { text: 'Mine to keep', day: '2026-12-30', images: [photo()] })).data!;
    expect((await call(h, 'linkedin_create_post', { text: 'Out now', draft: other })).data!.draft).toEqual({ deleted: true, day: '2026-12-30', post: { ...DEFAULTS, text: 'Mine to keep', images: [photo()] } });
    // Also when only the images got lost.
    const { draft } = (await call(h, 'linkedin_save_draft', { text: 'Look', images: [photo()] })).data!;
    expect((await call(h, 'linkedin_create_post', { text: 'Look', draft })).data!.draft).toEqual({ deleted: true, post: { ...DEFAULTS, text: 'Look', images: [photo()] } });
    const { draft: whole } = (await call(h, 'linkedin_save_draft', { text: 'Look', images: [photo()] })).data!;
    expect((await call(h, 'linkedin_create_post', { images: [photo()], text: 'Look', draft: whole })).data!.draft).toEqual({ deleted: true });
  });

  it('are said to be still there when they cannot be deleted, as the post is out', async () => {
    const h = await drafting();
    const { draft } = (await call(h, 'linkedin_save_draft', { text: 'Out now' })).data!;
    vi.spyOn(h.drafts, 'delete').mockRejectedValueOnce(new Error('disk full'));
    expect(await call(h, 'linkedin_create_post', { text: 'Out now', draft })).toMatchObject({ isError: false, data: { postUrn: expect.any(String), draft: { deleted: false, problem: 'Unexpected error: disk full' } } });
    expect(h.linkedin.posts).toHaveLength(1);
    expect(await h.drafts.list()).toHaveLength(1);
  });

  it('take only what a post can have', async () => {
    const h = await drafting();
    expect((await call(h, 'linkedin_save_draft', { text: 'Hi', images: [photo()], document: { source: 'a.pdf' } })).text).toBe('A post can have only one of: article, images, document, video, poll or repost.');
    expect((await call(h, 'linkedin_save_draft', { text: 'Hi', date: '2026-12-31' })).text).toContain('Unrecognized key: "date"');
    expect((await call(h, 'linkedin_save_draft', { text: 'Hi', day: 'tomorrow' })).text).toContain('"tomorrow" is not a date. Write it as YYYY-MM-DD');
    expect(await h.drafts.list()).toEqual([]);
  });

  it('are offered in local mode, where Claude knows of them when a post is to go out later', async () => {
    const h = await drafting();
    expect(h.client.getInstructions()).toContain(
      'tell them so before they approve it, and offer to keep it on this computer with linkedin_save_draft, for them to publish when they come back for it, or ' +
        "the final text to paste into LinkedIn's own post editor, where the clock icon schedules it.",
    );
    const tools = await offeredTools(h);
    expect(tools.linkedin_create_post!.description).toContain("as the signed-in member. It can't be scheduled: linkedin_save_draft keeps it for later. Optionally attach ONE of:");
    expect(tools.linkedin_create_post!.inputSchema.properties).toHaveProperty('draft');
    const without = await offeredTools(await harness());
    expect(without).not.toHaveProperty('linkedin_save_draft');
    expect(without.linkedin_create_post!.inputSchema.properties).not.toHaveProperty('draft');
    // Claude's app refuses a result with a field that isn't declared.
    expect((tools.linkedin_create_post!.outputSchema!.properties as Record<string, object>).draft).toEqual({
      type: 'object',
      properties: {
        deleted: { type: 'boolean' },
        problem: { type: 'string', description: 'Why not: tell the user, or it may go out twice.' },
        day: { type: 'string' },
        post: { type: 'object', description: 'What it was, if not the same: save it again if it was the wrong one.' },
      },
      required: ['deleted'],
    });
    expect((tools.linkedin_save_draft!.outputSchema!.properties as Record<string, object>).previous).toEqual({
      type: 'object',
      description: 'What it was before, in case its day or images got lost.',
      properties: { day: { type: 'string' }, post: { type: 'object' } },
      required: ['post'],
    });
    expect(without.linkedin_create_post!.outputSchema!.properties).not.toHaveProperty('draft');
  });
});
