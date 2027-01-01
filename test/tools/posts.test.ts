import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMUNITY_SCOPES } from '../../src/linkedin/scopes.js';
import { ADA, call, COMMENT_SCOPES, DEFAULT_SCOPES, failsWith, FakeClock, files, type Harness, harness, newHistory, offeredTools, PAGE_SCOPES, pageFetches, PAGES_OFF, photo, SIGN_IN_OPEN, StubLocalAuth, TAG_FORMAT, web, withWebAndFiles } from '../helpers/connector.js';
import { fetchFailed } from '../helpers/fake-linkedin.js';
import { dataUri, PDF, PNG } from '../helpers/http.js';

withWebAndFiles();

describe('linkedin_create_post', () => {
  it('publishes escaped text as the signed-in member', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', { text: 'Big news (really)! #launch' });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ author: 'urn:li:person:abc123', visibility: 'PUBLIC', attachment: 'none' });
    expect(result.data!.url).toBe(`https://www.linkedin.com/feed/update/${result.data!.postUrn}/`);
    const post = h.linkedin.find('POST', '/rest/posts')[0]!;
    expect(post.json).toMatchObject({ author: 'urn:li:person:abc123', commentary: 'Big news \\(really\\)! #launch', visibility: 'PUBLIC' });
    expect(post.json).not.toHaveProperty('content');
  });

  it('skips the userinfo lookup once the member is known', async () => {
    const h = await harness();
    await call(h, 'linkedin_create_post', { text: 'One' });
    await call(h, 'linkedin_create_post', { text: 'Two', visibility: 'CONNECTIONS' });
    expect(h.linkedin.find('GET', '/v2/userinfo')).toHaveLength(1);
    expect(h.linkedin.posts[1]).toMatchObject({ visibility: 'CONNECTIONS' });
  });

  it('explains a missing openid/profile scope and publishes nothing', async () => {
    const h = await harness();
    h.linkedin.refuse('/v2/userinfo', 403, 'Not enough permissions');
    const result = await call(h, 'linkedin_create_post', { text: 'Hello' });
    expect(result).toMatchObject({
      isError: true,
      text: expect.stringContaining(
        'the token has neither the "openid" and "profile" scopes nor "r_basicprofile". Add the "Sign In with LinkedIn using OpenID Connect" product to your LinkedIn app and sign in again. ' +
          "If LinkedIn doesn't let you add it, as the app has the Community Management API, make sure that LINKEDIN_SCOPES, if it is set, has r_basicprofile, and sign in again.",
      ),
    });
    expect(h.linkedin.posts).toHaveLength(0);
  });

  it('works as the member with an app that has only the Community Management API', async () => {
    const h = await harness({ scopes: [...COMMUNITY_SCOPES, 'w_member_social_feed'] });
    h.linkedin.community = true;
    expect((await call(h, 'linkedin_create_post', { text: 'Hello' })).data).toMatchObject({ author: 'urn:li:person:abc123' });
    expect(h.auth.member).toEqual({ ...ADA, language: 'en' });
    expect((await call(h, 'linkedin_get_profile')).data).toEqual({
      memberUrn: 'urn:li:person:abc123',
      name: 'Ada Lovelace',
      givenName: 'Ada',
      familyName: 'Lovelace',
      headline: 'Analyst of engines',
      profileUrl: 'https://www.linkedin.com/in/ada-lovelace',
      locale: 'en_GB',
    });
    const described = async (of: Harness) => (await offeredTools(of)).linkedin_get_profile!.description;
    expect(await described(h)).toContain("basic profile: name, headline, profile address, locale and member URN.");
    expect(await described(await harness())).toContain('basic profile: name, email, profile photo URL, locale and member URN.');
  });

  it("reports why the member couldn't be looked up, and publishes nothing", async () => {
    const h = await harness();
    h.linkedin.refuse('/v2/userinfo', 503, 'Service unavailable');
    const result = await call(h, 'linkedin_create_post', { text: 'Hello' });
    expect(result).toEqual(failsWith('LinkedIn had an internal problem (HTTP 503): Service unavailable. Try again in a moment.'));
    expect(h.linkedin.posts).toHaveLength(0);
    expect(h.auth.member).toBeUndefined();
  });

  it('uploads several images as a multi-image post', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', {
      text: 'Album',
      images: [{ source: dataUri('image/png', PNG), altText: 'A pixel' }, photo()],
    });
    expect(result.data).toMatchObject({ attachment: 'images' });
    expect(h.linkedin.find('POST', '/rest/images')).toHaveLength(2);
    expect(h.linkedin.find('PUT', '/')).toHaveLength(2);
    const post = h.linkedin.find('POST', '/rest/posts')[0]!;
    expect(post.json).toMatchObject({
      content: { multiImage: { images: [{ id: expect.stringMatching(/^urn:li:image:/), altText: 'A pixel' }, { id: expect.stringMatching(/^urn:li:image:/) }] } },
    });
  });

  it('attaches a single image as media', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', { text: 'Pic', images: [{ ...photo(), altText: 'Me' }] });
    expect(result.data).toMatchObject({ attachment: 'image' });
    expect(h.linkedin.posts[0]).toMatchObject({ content: { media: { altText: 'Me' } } });
  });

  it('uploads a document from a URL, titled after the file without its extension', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', { text: 'Slides', document: { source: `${web.url}/talk.pdf` } });
    expect(result.data).toMatchObject({ attachment: 'document' });
    expect(h.linkedin.find('POST', '/rest/documents')).toHaveLength(1);
    expect(h.linkedin.posts[0]).toMatchObject({
      content: { media: { id: expect.stringMatching(/^urn:li:document:/), title: 'talk' } },
    });
  });

  it('builds the link preview from the page metadata', async () => {
    const h = await harness();
    const url = `${web.url}/article`;
    const result = await call(h, 'linkedin_create_post', { text: 'Read this', article: { url } });
    expect(result.data).toMatchObject({
      attachment: 'article',
      linkPreview: { title: 'Engines & Ideas', description: 'A note.', thumbnail: true },
    });
    expect(h.linkedin.find('POST', '/rest/images')).toHaveLength(1);
    expect(h.linkedin.posts[0]).toMatchObject({
      content: { article: { source: url, title: 'Engines & Ideas', description: 'A note.', thumbnail: expect.stringMatching(/^urn:li:image:/) } },
    });
  });

  it('still posts a link when the page cannot be previewed', async () => {
    const h = await harness();
    const url = `${web.url}/missing-page`;
    const result = await call(h, 'linkedin_create_post', { text: 'Link', article: { url, title: 'Custom' } });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ linkPreview: { title: 'Custom', thumbnail: false } });
    expect(h.linkedin.posts[0]).toMatchObject({ content: { article: { source: url, title: 'Custom' } } });
    expect(h.linkedin.find('POST', '/rest/images')).toHaveLength(0);
  });

  it("posts without the page's own image when LinkedIn won't take it", async () => {
    const h = await harness();
    h.linkedin.refuse('/rest/images', 500, 'Upload unavailable');
    const url = `${web.url}/article`;
    const result = await call(h, 'linkedin_create_post', { text: 'Read this', article: { url } });
    expect(result).toMatchObject({ isError: false, data: { linkPreview: { title: 'Engines & Ideas', description: 'A note.', thumbnail: false } } });
    expect(h.linkedin.posts[0]).toMatchObject({
      content: { article: { source: url, title: 'Engines & Ideas', description: 'A note.' } },
    });
    expect(h.linkedin.posts[0]!.content.article).not.toHaveProperty('thumbnail');
  });

  it("fails without publishing when LinkedIn won't take the thumbnail the user chose", async () => {
    const h = await harness();
    h.linkedin.refuse('/rest/images', 500, 'Upload unavailable');
    const result = await call(h, 'linkedin_create_post', {
      text: 'Read this',
      article: { url: `${web.url}/article`, thumbnail: join(files, 'photo.png') },
    });
    expect(result).toEqual(failsWith('LinkedIn had an internal problem (HTTP 500): Upload unavailable. Try again in a moment.'));
    expect(h.linkedin.posts).toHaveLength(0);
  });

  it('reads the page only for the parts of the preview not given', async () => {
    const h = await harness();
    const url = `${web.url}/counted`;
    pageFetches.count = 0;
    const given = await call(h, 'linkedin_create_post', {
      text: 'Mine',
      article: { url, title: 'My title', description: 'My description', thumbnail: join(files, 'photo.png') },
    });
    expect(given.data).toMatchObject({ linkPreview: { title: 'My title', description: 'My description', thumbnail: true } });
    expect(pageFetches.count).toBe(0);

    const partly = await call(h, 'linkedin_create_post', { text: 'Mine', article: { url, description: 'My description' } });
    expect(partly.data).toMatchObject({ linkPreview: { title: 'Counted', description: 'My description', thumbnail: true } });
    expect(pageFetches.count).toBe(1);
  });

  it('titles a document without a file name "Document"', async () => {
    const h = await harness();
    await call(h, 'linkedin_create_post', { text: 'Deck', document: { source: dataUri('application/pdf', PDF) } });
    expect(h.linkedin.posts[0]).toMatchObject({ content: { media: { title: 'Document' } } });
  });

  it('allows only one kind of attachment', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', {
      text: 'Both',
      article: { url: 'https://example.com' },
      images: [photo()],
    });
    expect(result).toEqual(failsWith('A post can have only one of: article, images, document, video, poll or repost.'));
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('validates media before calling LinkedIn', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_create_post', { text: 'Oops', images: [{ source: join(files, 'nope.png') }] });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Cannot read') });
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('refuses local files in remote mode', async () => {
    const h = await harness({ mode: 'remote' });
    const result = await call(h, 'linkedin_create_post', { text: 'x', images: [photo()] });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Local files cannot be read') });
  });

  it('waits for uploads to finish processing, and reports failures', async () => {
    const h = await harness();
    let polls = 0;
    h.linkedin.on('GET /rest/documents/', () => Response.json({ status: ++polls < 3 ? 'PROCESSING' : 'AVAILABLE' }));
    expect((await call(h, 'linkedin_create_post', { text: 'Deck', document: { source: `${web.url}/talk.pdf`, title: 'Deck' } })).isError).toBe(false);
    expect(polls).toBe(3);

    h.linkedin.assetStatus = 'PROCESSING_FAILED';
    const failed = await call(h, 'linkedin_create_post', { text: 'Pic', images: [photo()] });
    expect(failed).toEqual(failsWith(
      'LinkedIn could not process the uploaded image, so nothing was published. Check that it opens, and that it has at most 36 megapixels, or save it again as a JPEG or PNG.',
    ));
    const documents = await harness();
    documents.linkedin.assetStatus = 'PROCESSING_FAILED';
    const failedDocument = await call(documents, 'linkedin_create_post', { text: 'Deck', document: { source: `${web.url}/talk.pdf`, title: 'Deck' } });
    expect(failedDocument).toEqual(failsWith(
      "LinkedIn could not process the uploaded document, so nothing was published. Check that it opens, isn't protected by a password and has at most 300 pages, or export it again as PDF.",
    ));
    expect(documents.linkedin.posts).toHaveLength(0);
  });

  it("posts without waiting when LinkedIn can't say whether an upload is ready, as it checks the upload when posting", async () => {
    const h = await harness();
    h.linkedin.refuse('GET /rest/images/', 503, 'Unavailable');
    expect((await call(h, 'linkedin_create_post', { text: 'Pic', images: [photo()] })).isError).toBe(false);
    // Asked again twice, as it may only be so for the moment.
    expect(h.linkedin.find('GET', '/rest/images/')).toHaveLength(3);
    expect(h.linkedin.posts).toHaveLength(1);
  });

  /** Keeps every upload processing; records when LinkedIn was asked about each and when the post was created. */
  const stillProcessing = (h: Harness, clock: FakeClock, uploadMs = 0) => {
    const polls: number[] = [];
    let postedAt: number | undefined;
    h.linkedin.assetStatus = 'PROCESSING';
    h.linkedin.on('PUT /', () => void (clock.time += uploadMs));
    h.linkedin.on('POST /rest/posts', () => void (postedAt = clock.time));
    h.linkedin.on('GET /rest/', () => void polls.push(clock.time));
    return { polls, postedAt: () => postedAt };
  };

  it.each([
    ['a document', 'document', () => ({ document: { source: `${web.url}/talk.pdf` } })],
    ['a video', 'video', () => ({ video: { source: join(files, 'clip.mp4') } })],
    ['an image', 'image', () => ({ images: [photo()] })],
  ])('stops waiting for %s to process 45 seconds after the post was asked for, upload included, and publishes', async (_, attachment, media) => {
    const clock = new FakeClock();
    const h = await harness({ clock });
    // A large file on a slow connection: MCP clients often give up after 60 seconds, but the post would still go out.
    const linkedin = stillProcessing(h, clock, 35_000);
    const result = await call(h, 'linkedin_create_post', { text: 'Big file', ...media() });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ attachment });
    expect(linkedin.polls).toEqual([35_000, 35_500, 36_500, 38_500, 42_500]);
    expect(linkedin.postedAt()).toBe(42_500);
  });

  it('waits up to 15 seconds for each image', async () => {
    const clock = new FakeClock();
    const h = await harness({ clock });
    const linkedin = stillProcessing(h, clock);
    expect((await call(h, 'linkedin_create_post', { text: 'Two', images: [photo(), photo()] })).isError).toBe(false);
    expect(linkedin.polls).toEqual([0, 0, 500, 500, 1_500, 1_500, 3_500, 3_500, 7_500, 7_500, 11_500, 11_500]);
    expect(linkedin.postedAt()).toBe(11_500);
  });

  it('uploads up to four images at once, and posts them in the order given', async () => {
    const h = await harness();
    let uploading = 0;
    let most = 0;
    const finished: string[] = [];
    h.linkedin.on('PUT /', async ({ url }) => {
      most = Math.max(most, ++uploading);
      const n = Number(url.pathname.split('/').at(-1));
      // The first image takes longest, so the uploads finish out of order.
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 100 : 5));
      uploading -= 1;
      finished.push(`urn:li:image:D${n}`);
      return undefined;
    });
    const images = Array.from({ length: 10 }, (_, i) => ({ ...photo(), altText: `Image ${i + 1}` }));
    expect((await call(h, 'linkedin_create_post', { text: 'Album', images })).isError).toBe(false);
    expect(most).toBe(4);
    expect(finished[0]).not.toBe('urn:li:image:D1');
    expect(h.linkedin.posts[0]).toMatchObject({
      content: { multiImage: { images: images.map(({ altText }, i) => ({ id: `urn:li:image:D${i + 1}`, altText })) } },
    });
  });

  it('publishes although an upload fails for the moment', async () => {
    const h = await harness();
    let failures = 1;
    h.linkedin.on('PUT /', () => (failures-- > 0 ? Response.json({ message: 'Upload unavailable' }, { status: 503 }) : undefined));
    expect((await call(h, 'linkedin_create_post', { text: 'Pic', images: [photo()] })).isError).toBe(false);
    expect(h.linkedin.find('PUT', '/')).toHaveLength(2);
    expect(h.linkedin.posts).toHaveLength(1);
  });

  it('starts no more uploads once one fails, and publishes nothing', async () => {
    const h = await harness();
    h.linkedin.refuse('PUT /', 503, 'Upload unavailable');
    const images = Array.from({ length: 10 }, () => (photo()));
    expect(await call(h, 'linkedin_create_post', { text: 'Album', images })).toEqual(failsWith('LinkedIn had an internal problem (HTTP 503): Upload unavailable. Try again in a moment.'));
    expect(h.linkedin.find('POST', '/rest/images')).toHaveLength(4);
    expect(h.linkedin.posts).toHaveLength(0);
  });

  it('posts as a Page when allowed', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    const result = await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183' });
    expect(result.data).toMatchObject({ author: 'urn:li:organization:2414183' });
    expect(h.linkedin.find('GET', '/v2/userinfo')).toHaveLength(0);
  });

  it("accepts the address of the Page's admin view as the Page", async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    const result = await call(h, 'linkedin_create_post', { text: 'Company news', organization: 'https://www.linkedin.com/company/2414183/admin/dashboard/' });
    expect(result.data).toMatchObject({ author: 'urn:li:organization:2414183' });
  });

  it("keeps a Page's posts public, before anything is uploaded", async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    const args = { text: 'Company news', organization: '2414183', visibility: 'CONNECTIONS', images: [photo()] };
    for (const name of ['linkedin_preview_post', 'linkedin_create_post']) {
      expect(await call(h, name, args)).toEqual(failsWith('A Page has followers, not connections, so its posts are public. Leave out visibility, or set it to PUBLIC.'));
    }
    expect(h.linkedin.requests).toHaveLength(0);
    expect((await call(h, 'linkedin_create_post', { text: 'For my network', visibility: 'CONNECTIONS' })).data).toMatchObject({ visibility: 'CONNECTIONS' });
  });

  it('never calls a post LinkedIn accepted rejected, so it is not published twice', async () => {
    const h = await harness();
    h.linkedin.on('POST /rest/posts', () => new Response(null, { status: 201 }));
    expect(await call(h, 'linkedin_create_post', { text: 'My news' })).toEqual(failsWith(
      'LinkedIn accepted the post but did not return its ID, so it has probably been published. Look for it on LinkedIn before trying again, so it is not published twice.',
    ));
  });

  it('says a post may have been published when LinkedIn failed without saying, rather than to try again', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    let failure: () => Response = () => Response.json({ message: 'Gateway Timeout' }, { status: 504 });
    h.linkedin.on('POST /rest/posts', () => failure());
    const check = 'The post may have been published anyway: look for it among your recent activity on LinkedIn before trying again, so it is not published twice.';
    expect(await call(h, 'linkedin_create_post', { text: 'My news' })).toEqual(failsWith(`LinkedIn had an internal problem (HTTP 504): Gateway Timeout. ${check}`));
    failure = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    expect((await call(h, 'linkedin_create_post', { text: 'My news' })).text).toBe(`LinkedIn did not answer in time. ${check}`);
    failure = () => {
      throw fetchFailed('UND_ERR_SOCKET', 'other side closed');
    };
    expect((await call(h, 'linkedin_create_post', { text: 'My news' })).text).toBe(`The connection to LinkedIn broke (UND_ERR_SOCKET). ${check}`);
    expect((await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183' })).text).toBe(
      "The connection to LinkedIn broke (UND_ERR_SOCKET). The post may have been published anyway: look for it among the Page's posts on LinkedIn before trying again, so it is not published twice.",
    );
    // A request that never reached LinkedIn, or that it turned away, can be sent again.
    failure = () => {
      throw fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND api.linkedin.com');
    };
    expect((await call(h, 'linkedin_create_post', { text: 'My news' })).text).toBe(
      'Could not reach LinkedIn (ENOTFOUND). Check the internet connection and try again.',
    );
    failure = () => Response.json({ message: 'Unavailable' }, { status: 503 });
    expect((await call(h, 'linkedin_create_post', { text: 'My news' })).text).toBe('LinkedIn had an internal problem (HTTP 503): Unavailable. Try again in a moment.');
    // Nothing is published before the post itself.
    h.linkedin.on('POST /rest/images', () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    expect((await call(h, 'linkedin_create_post', { text: 'Pic', images: [photo()] })).text).toBe(
      'LinkedIn did not respond in time. Try again.',
    );
  });

  const unconfirmed = 'The post may have been published anyway: look for it among your recent activity on LinkedIn before trying again, so it is not published twice.';
  it.each<[string, () => Response, string]>([
    ['a 502', () => Response.json({ message: 'Bad Gateway' }, { status: 502 }), `LinkedIn had an internal problem (HTTP 502): Bad Gateway. ${unconfirmed}`],
    ['an abort', () => { throw new DOMException('aborted', 'AbortError'); }, `LinkedIn did not answer in time. ${unconfirmed}`],
    ['a network failure without a code', () => { throw new TypeError('fetch failed'); }, `The connection to LinkedIn broke. ${unconfirmed}`],
    ['ECONNRESET', () => { throw fetchFailed('ECONNRESET'); }, `The connection to LinkedIn broke (ECONNRESET). ${unconfirmed}`],
    ['EAI_AGAIN', () => { throw fetchFailed('EAI_AGAIN'); }, 'Could not reach LinkedIn (EAI_AGAIN). Check the internet connection and try again.'],
    ['ECONNREFUSED', () => { throw fetchFailed('ECONNREFUSED'); }, 'Could not reach LinkedIn (ECONNREFUSED). Check the internet connection and try again.'],
    ['EHOSTUNREACH', () => { throw fetchFailed('EHOSTUNREACH'); }, 'Could not reach LinkedIn (EHOSTUNREACH). Check the internet connection and try again.'],
    ['ENETUNREACH', () => { throw fetchFailed('ENETUNREACH'); }, 'Could not reach LinkedIn (ENETUNREACH). Check the internet connection and try again.'],
    ['UND_ERR_CONNECT_TIMEOUT', () => { throw fetchFailed('UND_ERR_CONNECT_TIMEOUT'); }, 'Could not reach LinkedIn (UND_ERR_CONNECT_TIMEOUT). Check the internet connection and try again.'],
    // The code alone would say that the connection broke, perhaps once LinkedIn had the post.
    ['no answer from any of its addresses', () => {
      const attempts = [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' })];
      throw new TypeError('fetch failed', { cause: Object.assign(new AggregateError(attempts), { code: 'ETIMEDOUT' }) });
    }, 'Could not reach LinkedIn (ETIMEDOUT). Check the internet connection and try again.'],
    // Refused while connecting, for the certificate or TLS version: nothing was sent.
    ...[
      'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'CERT_REVOKED', 'CERT_UNTRUSTED',
      'CERT_REJECTED', 'CERT_CHAIN_TOO_LONG', 'INVALID_CA', 'INVALID_PURPOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
      'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_UNSUPPORTED_PROTOCOL',
    ].map((code): [string, () => Response, string] => [
      code, () => { throw fetchFailed(code); }, `Could not reach LinkedIn (${code}). Check the internet connection and try again.`,
    ]),
    ['a TLS failure once connected', () => { throw fetchFailed('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC'); }, `The connection to LinkedIn broke (ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC). ${unconfirmed}`],
    ['a 429', () => Response.json({ message: 'Slow down' }, { status: 429 }), "LinkedIn's rate limit was reached. Try again in a few minutes. If that doesn't help, today's requests are used up: LinkedIn counts them anew from midnight UTC."],
    ['a 422', () => Response.json({ message: 'Bad field' }, { status: 422 }), 'LinkedIn rejected the request (HTTP 422): Bad field.'],
    ['a bug', () => { throw new TypeError("Cannot read properties of undefined (reading 'id')"); }, "Unexpected error: Cannot read properties of undefined (reading 'id')"],
    ['an unknown error', () => { throw new Error('boom'); }, 'Unexpected error: boom'],
  ])('after %s, says whether the post may have been published', async (_name, failure, text) => {
    const h = await harness();
    h.linkedin.on('POST /rest/posts', failure);
    expect(await call(h, 'linkedin_create_post', { text: 'My news' })).toEqual(failsWith(text));
  });

  it("explains that only a Page's admins can post as it, since signing in again won't help", async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    h.linkedin.refuse('POST /rest/images', 403, 'Not enough permissions');
    const images = [photo()];
    expect((await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183', images })).text).toBe(
      "LinkedIn didn't let you act as the Page https://www.linkedin.com/company/2414183/: Not enough permissions. " +
        "Only a Page's super admins and content admins can post, comment and react as it: check your role on the Page, and that it is the right Page.",
    );
    // As the member, a 403 is about the app's products or the sign-in.
    expect((await call(h, 'linkedin_create_post', { text: 'My news', images })).text).toMatch(/^LinkedIn denied permission for this action: Not enough permissions\./);
    expect(h.linkedin.posts).toHaveLength(0);
    // Other refusals keep their own explanation.
    h.linkedin.refuse('POST /rest/posts', 422, 'Bad field');
    expect((await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183' })).text).toBe(
      'LinkedIn rejected the request (HTTP 422): Bad field.',
    );
  });

  it('links to the post published before when LinkedIn refuses to publish the same one twice', async () => {
    const refused = async (body: object, status = 422, args: object = {}) => {
      const h = await harness();
      h.linkedin.on('POST /rest/posts', () => Response.json(body, { status }));
      return call(h, 'linkedin_create_post', { text: 'My news', ...args });
    };
    const message = 'Content is a duplicate of urn:li:share:42';
    const text =
      "LinkedIn didn't publish the post, because the same one was published before: https://www.linkedin.com/feed/update/urn:li:share:42/. " +
      'If that is the post you meant, there is nothing left to do. To post it again, change the text. LinkedIn said: Content is a duplicate of urn:li:share:42.';
    expect(await refused({ message })).toEqual(failsWith(text));
    expect((await refused({ message }, 422, { repost: 'urn:li:activity:7' })).text).toBe(text);
    // Known by its code alone, and without the other post's URN.
    expect((await refused({ message: 'Not allowed', code: 'DUPLICATE_POST' })).text).toBe(
      "LinkedIn didn't publish the post, because the same one was published before. " +
        'If that is the post you meant, there is nothing left to do. To post it again, change the text. LinkedIn said: Not allowed.',
    );
    expect((await refused({ message }, 403)).text).toMatch(/^LinkedIn denied permission for this action: Content is a duplicate/);
  });

  it('signs in again when the sign-in predates posting as Pages', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    h.auth.scopes = DEFAULT_SCOPES;
    expect(await call(h, 'linkedin_create_post', { text: 'Company news', organization: '2414183' })).toEqual(failsWith(
      'Your LinkedIn sign-in predates turning on "Post as LinkedIn Pages" (LINKEDIN_PAGES), so LinkedIn doesn\'t allow this yet. ' +
        `${SIGN_IN_OPEN} Once you have approved access, try again.`,
    ));
    expect(h.auth.logins).toBe(1);
    expect(h.linkedin.requests).toHaveLength(0);
    // Posting as yourself needs nothing new.
    expect((await call(h, 'linkedin_create_post', { text: 'My news' })).isError).toBe(false);
  });

  it('refuses to act as a Page when Pages are not turned on, rather than posting as the member', async () => {
    const h = await harness();
    const create = (await offeredTools(h)).linkedin_create_post!;
    expect(create.inputSchema.additionalProperties).toBe(false);
    for (const name of ['linkedin_create_post', 'linkedin_preview_post']) {
      expect(await call(h, name, { text: 'Company news', organization: '2414183' })).toEqual(failsWith(`Input validation error: Invalid arguments for tool ${name}: ${PAGES_OFF}`));
    }
    // Other mistakes keep their own explanation.
    const invalid = 'Input validation error: Invalid arguments for tool linkedin_create_post: ';
    expect((await call(h, 'linkedin_create_post', { text: 'Hi', visibilty: 'CONNECTIONS' })).text).toBe(`${invalid}Unrecognized key: "visibilty"`);
    expect((await call(h, 'linkedin_create_post', { text: '' })).text).toBe(`${invalid}text: The post text is empty.`);
    // Spaces and line breaks alone would publish an empty post.
    expect((await call(h, 'linkedin_create_post', { text: ' \n ' })).text).toBe(`${invalid}text: The post text is empty.`);
    expect((await call(h, 'linkedin_edit_post', { post: 'urn:li:share:1', text: '  ' })).text).toBe(
      'Input validation error: Invalid arguments for tool linkedin_edit_post: text: The post text is empty.',
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('refuses arguments it does not know instead of ignoring them', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    expect((await call(h, 'linkedin_create_post', { text: 'Only for my network', visibilty: 'CONNECTIONS' })).text).toBe(
      'Input validation error: Invalid arguments for tool linkedin_create_post: Unrecognized key: "visibilty"',
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('refuses unknown keys in images, documents and links, which would otherwise publish without them', async () => {
    const h = await harness();
    const create = (await offeredTools(h)).linkedin_create_post!;
    const properties = create.inputSchema.properties as Record<string, { additionalProperties?: boolean; items?: { additionalProperties?: boolean } }>;
    expect([properties.article!.additionalProperties, properties.images!.items!.additionalProperties, properties.document!.additionalProperties]).toEqual([
      false,
      false,
      false,
    ]);
    const { source } = photo();
    for (const name of ['linkedin_create_post', 'linkedin_preview_post']) {
      const invalid = `Input validation error: Invalid arguments for tool ${name}: `;
      expect((await call(h, name, { text: 'Our results', images: [{ source, alt_text: 'A chart' }] })).text).toBe(
        `${invalid}images.0: Unrecognized key: "alt_text"`,
      );
      expect((await call(h, name, { text: 'Our results', document: { source, name: 'Q3 results' } })).text).toBe(
        `${invalid}document: Unrecognized key: "name"`,
      );
      expect((await call(h, name, { text: 'Our results', article: { url: 'https://example.com/q3', image: source } })).text).toBe(
        `${invalid}article: Unrecognized key: "image"`,
      );
    }
    expect(h.linkedin.requests).toHaveLength(0);
  });
});

describe('company tags', () => {
  const text = 'Thanks @[Acme (UK)](urn:li:organization:42)!';

  it('are tags in new and edited posts, and stay as written in the post history', async () => {
    const h = await harness({ history: await newHistory() });
    const { data } = await call(h, 'linkedin_create_post', { text });
    expect(data).not.toHaveProperty('warnings');
    const commentary = 'Thanks @[Acme \\(UK\\)](urn:li:organization:42)!';
    expect(h.linkedin.posts[0]).toMatchObject({ commentary });
    expect((await call(h, 'linkedin_list_posts')).data!.posts[0].text).toBe(text);
    await call(h, 'linkedin_edit_post', { post: data!.postUrn, text });
    expect(h.linkedin.find('POST', '/rest/posts/')[0]!.json).toEqual({ patch: { $set: { commentary } } });
  });

  it('are listed for the user to check before publishing', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_preview_post', { text })).data).toMatchObject({
      companyTags: [{ name: 'Acme (UK)', organization: 'urn:li:organization:42' }],
      warnings: [],
    });
    expect((await call(h, 'linkedin_preview_post', { text: 'Thanks' })).data!.companyTags).toBeUndefined();
  });

  it('are plain text in comments, with a warning', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    const { data } = await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:1', text });
    expect(data!.warnings).toEqual(["Comments can't tag anyone: a tag such as @[Name](…) shows literally, brackets and all. Write just the name."]);
    expect(h.linkedin.find('POST', '/rest/socialActions/')[0]!.json).toMatchObject({
      message: { text: 'Thanks \\@\\[Acme \\(UK\\)\\]\\(urn:li:organization:42\\)!' },
    });
  });
});

describe('linkedin_edit_post', () => {
  it('replaces the text, escaped', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_edit_post', { post: 'urn:li:share:42', text: 'Now with (fixed) typos' });
    expect(result.data).toEqual({ updated: true, postUrn: 'urn:li:share:42', url: 'https://www.linkedin.com/feed/update/urn:li:share:42/' });
    expect(h.linkedin.find('POST', '/rest/posts/')[0]!.json).toEqual({ patch: { $set: { commentary: 'Now with \\(fixed\\) typos' } } });
  });

  it('says what LinkedIn shows differently than meant after publishing too, in case the text was not checked before', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    const mention = '@mentions don\'t tag anyone: "@Name" shows as plain text and nobody is notified.';
    for (const [name, args, warning] of [
      ['linkedin_create_post', {}, `${mention} ${TAG_FORMAT}`],
      ['linkedin_edit_post', { post: 'urn:li:share:42' }, `${mention} ${TAG_FORMAT}`],
      ['linkedin_comment_on_post', { post: 'urn:li:share:42' }, mention],
    ] as const) {
      expect((await call(h, name, { ...args, text: '**Thanks** @Grace' })).data!.warnings).toEqual([
        'The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.',
        warning,
      ]);
      expect((await call(h, name, { ...args, text: 'Thanks, Grace' })).data).not.toHaveProperty('warnings');
    }
  });

  it('refuses arguments it does not know, rather than report a change it dropped', async () => {
    const h = await harness();
    const edit = (await offeredTools(h)).linkedin_edit_post!;
    expect(edit.inputSchema.additionalProperties).toBe(false);
    expect(await call(h, 'linkedin_edit_post', { post: 'urn:li:share:42', text: 'For my network only', visibility: 'CONNECTIONS' })).toEqual(failsWith(
      'Input validation error: Invalid arguments for tool linkedin_edit_post: Unrecognized key: "visibility"',
    ));
    expect(h.linkedin.requests).toHaveLength(0);
  });
});

describe('editing and deleting errors', () => {
  const failWith = (h: Harness, status: number) => h.linkedin.refuse('/rest/posts/', status, 'Invalid post id');

  it("reports LinkedIn's answer as is for a post's own URN", async () => {
    const h = await harness();
    failWith(h, 400);
    expect((await call(h, 'linkedin_edit_post', { post: 'urn:li:share:42', text: 'New' })).text).toBe(
      'LinkedIn rejected the request (HTTP 400): Invalid post id.',
    );
  });

  it('says that a post LinkedIn cannot find may have been deleted', async () => {
    const h = await harness();
    failWith(h, 404);
    const text = "LinkedIn can't find urn:li:share:42: Invalid post id. It may have been deleted already: open https://www.linkedin.com/feed/update/urn:li:share:42/ to check.";
    expect(await call(h, 'linkedin_edit_post', { post: 'urn:li:share:42', text: 'New' })).toEqual(failsWith(text));
    expect((await call(h, 'linkedin_delete_post', { post: 'urn:li:share:42' })).text).toBe(text);
    // By its activity URN, LinkedIn may not find a post that is there.
    expect((await call(h, 'linkedin_delete_post', { post: 'urn:li:activity:7' })).text).toMatch(/^LinkedIn could not delete urn:li:activity:7\. This needs/);
  });

  it('explains activity URNs for editing too, but not when LinkedIn itself failed', async () => {
    const h = await harness();
    failWith(h, 400);
    expect((await call(h, 'linkedin_edit_post', { post: 'urn:li:activity:7', text: 'New' })).text).toMatch(
      /^LinkedIn could not edit urn:li:activity:7\. This needs the post's share or ugcPost URN .* LinkedIn said: Invalid post id$/,
    );
    const failing = await harness();
    failWith(failing, 500);
    expect((await call(failing, 'linkedin_delete_post', { post: 'urn:li:activity:7' })).text).toBe(
      'LinkedIn had an internal problem (HTTP 500): Invalid post id. Try again in a moment.',
    );
  });

  it("doesn't blame an activity URN for a rate limit or an API version LinkedIn refused", async () => {
    const limited = await harness();
    limited.linkedin.on('/rest/posts/', () => Response.json({ message: 'Too many requests' }, { status: 429, headers: { 'retry-after': '30' } }));
    expect((await call(limited, 'linkedin_edit_post', { post: 'urn:li:activity:7', text: 'New' })).text).toBe(
      "LinkedIn's rate limit was reached. Try again in 30 seconds.",
    );
    const outdated = await harness();
    failWith(outdated, 426);
    expect((await call(outdated, 'linkedin_delete_post', { post: 'urn:li:activity:7' })).text).toMatch(
      /^LinkedIn accepts none of the API versions the connector tried: Invalid post id\. /,
    );
  });

  it('signs in again when LinkedIn rejects the token, even for an activity URN', async () => {
    const auth = new StubLocalAuth();
    auth.rejected = auth.forget;
    const h = await harness({ auth });
    h.linkedin.refuse('/', 401, 'Invalid access token');
    expect((await call(h, 'linkedin_delete_post', { post: 'urn:li:activity:7' })).text).toBe(
      `LinkedIn rejected your sign-in: it has expired or been revoked. ${SIGN_IN_OPEN} Once you have approved access, try again.`,
    );
    expect(auth.logins).toBe(1);
  });
});

describe('linkedin_delete_post', () => {
  it('refuses arguments it does not know, such as a dry run, rather than delete the post', async () => {
    const h = await harness();
    const { isError, text } = await call(h, 'linkedin_delete_post', { post: 'urn:li:share:42', dryRun: true });
    expect(isError).toBe(true);
    expect(text).toContain('Unrecognized key: "dryRun"');
    expect(h.linkedin.requests).toEqual([]);
  });

  it('deletes by URL', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_delete_post', { post: 'https://www.linkedin.com/feed/update/urn:li:share:42/' });
    expect(result.data).toEqual({ deleted: true, postUrn: 'urn:li:share:42' });
    expect(h.linkedin.find('DELETE', '/rest/posts/')[0]!.url.pathname).toBe('/rest/posts/urn%3Ali%3Ashare%3A42');
  });

  it("explains that only a post's author can edit or delete it, rather than suggest signing in again", async () => {
    const forbidden = (h: Harness) => h.linkedin.refuse('/rest/posts/', 403, 'Not enough permissions');
    const h = await harness();
    forbidden(h);
    expect((await call(h, 'linkedin_edit_post', { post: 'urn:li:share:7', text: 'New' })).text).toBe(
      "LinkedIn didn't let you edit urn:li:share:7: Not enough permissions. Only its author can edit a post: check that you published it. " +
        "Signing in again won't help with that. To edit a Page's posts, \"Post as LinkedIn Pages\" (LINKEDIN_PAGES) must be turned on for this connector before you sign in.",
    );
    const pages = await harness({ scopes: PAGE_SCOPES });
    forbidden(pages);
    expect((await call(pages, 'linkedin_delete_post', { post: 'urn:li:ugcPost:8' })).text).toBe(
      "LinkedIn didn't let you delete urn:li:ugcPost:8: Not enough permissions. Only its author can delete a post: check that you published it. " +
        "Signing in again won't help with that. If a Page published it, you need to be a super admin or content admin of the Page.",
    );
    // Without the scope to edit and delete posts, the sign-in is the problem after all.
    const unscoped = await harness({ scopes: ['openid', 'profile'] });
    forbidden(unscoped);
    expect((await call(unscoped, 'linkedin_delete_post', { post: 'urn:li:share:7' })).text).toMatch(/^LinkedIn denied permission for this action: .*linkedin_login/);
  });

  it('says LinkedIn could not be reached, even for an activity URN', async () => {
    const h = await harness();
    h.linkedin.on('DELETE /', () => {
      throw fetchFailed('ECONNRESET');
    });
    expect(await call(h, 'linkedin_delete_post', { post: 'urn:li:activity:7' })).toEqual(failsWith('Could not reach LinkedIn (ECONNRESET). Check the internet connection and try again.'));
  });

  it('explains when an activity URN cannot be deleted', async () => {
    const h = await harness();
    h.linkedin.refuse('DELETE /', 400, 'Invalid post id');
    const result = await call(h, 'linkedin_delete_post', { post: 'urn:li:activity:7' });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('not the activity URN that links copied from linkedin.com often contain') });
    expect(result.text).toMatch(/^LinkedIn could not delete urn:li:activity:7\. /);
    expect(result.text).toContain('"Embed this post"');
  });
});
