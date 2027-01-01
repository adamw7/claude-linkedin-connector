import { describe, expect, it } from 'vitest';
import { ALL_SCOPES, call, COMMENT_SCOPES, DEFAULT_SCOPES, failsWith, type Harness, harness, offeredTools, PAGE_POST_SCOPES, PAGE_SCOPES, PAGES_OFF, web, withWebAndFiles, writes } from '../helpers/connector.js';
import { dataUri, PNG } from '../helpers/http.js';
import { WEBP } from '../helpers/images.js';

withWebAndFiles();

describe('links to comments', () => {
  const post = 'https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678';
  const comment = `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A7123456789012345678%2C42%29`;
  const refusal = (comments: string) =>
    `That is a link to a comment, not to the post it is on. ${comments} If the user means the post itself, pass its own address: ${post}/`;

  it.each([
    ['linkedin_delete_post', {}, "The connector can't delete comments this way; linkedin_delete_comment deletes the user's own."],
    ['linkedin_edit_post', { text: 'New' }, "The connector can't edit comments this way; linkedin_edit_comment edits the user's own."],
    ['linkedin_comment_on_post', { text: 'Me too' }, 'To reply to that comment, pass its link as replyTo too.'],
    ['linkedin_react_to_post', { reaction: 'like' }, 'To react to that comment, pass its link as comment too.'],
    ['linkedin_remove_reaction', {}, 'To take back the reaction to that comment, pass its link as comment too.'],
  ])('are refused by %s, which would act on the whole post', async (name, args, comments) => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    expect(await call(h, name, { post: comment, ...args })).toEqual(failsWith(refusal(comments)));
    expect(h.linkedin.requests).toEqual([]);
  });

  it('are refused for a repost, and name no tool that is off', async () => {
    const h = await harness();
    expect((await call(h, 'linkedin_create_post', { text: 'Look', repost: comment })).text).toBe(refusal("LinkedIn can't repost comments."));
    expect((await call(h, 'linkedin_delete_post', { post: comment })).text).toBe(refusal("The connector can't delete comments this way."));
    expect(h.linkedin.requests).toEqual([]);
  });

  it('still name both the comment to delete and its post', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    // The link alone will do: Claude sometimes passes "" for an argument it leaves out.
    for (const args of [{ post: comment, comment }, { comment }, { post: '', comment }]) {
      expect((await call(h, 'linkedin_delete_comment', args)).data).toMatchObject({ deleted: true, postUrn: 'urn:li:activity:7123456789012345678', commentId: '42' });
    }
    expect(h.linkedin.requests.filter(({ method }) => method === 'DELETE').map(({ url }) => url.pathname)).toEqual(
      Array.from({ length: 3 }, () => '/rest/socialActions/urn%3Ali%3Aactivity%3A7123456789012345678/comments/42'),
    );
  });

  it('name the comment to edit and its post too', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    expect((await call(h, 'linkedin_edit_comment', { comment, text: 'Better' })).data).toMatchObject({ updated: true, postUrn: 'urn:li:activity:7123456789012345678', commentId: '42' });
    expect(h.linkedin.find('POST', '/rest/')[0]!.url.pathname).toBe('/rest/socialActions/urn%3Ali%3Aactivity%3A7123456789012345678/comments/42');
  });

  it('are refused when the comment is on another post than the one named', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    for (const [name, purpose, args] of [['linkedin_delete_comment', 'delete', {}], ['linkedin_edit_comment', 'edit', { text: 'Better' }]] as const) {
      const other =
        `The comment to ${purpose} is on another post than https://www.linkedin.com/feed/update/urn:li:activity:8/: ` +
        'https://www.linkedin.com/feed/update/urn:li:activity:9/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C42%29. Check with the user which one they mean.';
      for (const comment of ['urn:li:comment:(urn:li:activity:9,42)', 'https://www.linkedin.com/feed/update/urn:li:activity:9/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C42%29']) {
        expect(await call(h, name, { post: 'urn:li:activity:8', comment, ...args })).toEqual(failsWith(other));
      }
    }
    expect(h.linkedin.requests).toEqual([]);
    // The post's own number is another than its activity's, which the comment has. The number alone says nothing about the post, nor does a URN of another kind.
    for (const [post, comment] of [['urn:li:share:8', 'urn:li:comment:(urn:li:activity:9,42)'], ['urn:li:activity:8', '42'], ['urn:li:activity:8', 'urn:li:comment:(urn:li:article:9,42)']]) {
      expect((await call(h, 'linkedin_delete_comment', { post, comment })).data).toMatchObject({ deleted: true, postUrn: post, commentId: '42' });
    }
  });

  it('are needed when the post is left out: the number of a comment does not say which post it is on', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    for (const comment of ['42', ' 42 ']) {
      for (const [name, args] of [['linkedin_delete_comment', {}], ['linkedin_edit_comment', { text: 'Better' }]] as const) {
        expect(await call(h, name, { comment, ...args })).toEqual(failsWith(
          'Comment 42 can be on any post. Pass the URN or URL of the post it is on as post, or a link to the comment as comment.',
        ));
      }
    }
    expect(h.linkedin.requests).toEqual([]);
  });
});

describe('engagement tools', () => {
  const scopes = ALL_SCOPES;

  it('comments with the text as it is, which LinkedIn takes for plain text, unlike that of a post', async () => {
    const h = await harness({ scopes });
    const text = 'Congrats (well deserved)! [C#] {or} <F#> | #1 @ 50%, snake_case ~ 2 * 3 #stars \\o/';
    const result = await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text });
    expect(result.data).toEqual({
      postUrn: 'urn:li:share:9',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      actor: 'urn:li:person:abc123',
      commentId: 'urn:li:comment:(urn:li:activity:1,1)',
    });
    expect(h.linkedin.find('POST', '/rest/socialActions/')[0]!.json).toEqual({ actor: 'urn:li:person:abc123', object: 'urn:li:share:9', message: { text } });
  });

  it('says a comment may have been posted when LinkedIn failed without saying, rather than to try again', async () => {
    const h = await harness({ scopes });
    h.linkedin.refuse('POST /', 500, 'Internal error');
    expect(await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats' })).toEqual(failsWith(
      'LinkedIn had an internal problem (HTTP 500): Internal error. The comment may have been posted anyway: ' +
        'look for it on https://www.linkedin.com/feed/update/urn:li:share:9/ before trying again, so it is not posted twice.',
    ));
    // A reaction can be added again.
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9' })).text).toBe(
      'LinkedIn had an internal problem (HTTP 500): Internal error. Try again in a moment.',
    );
  });

  it('shows an image with a comment or a reply', async () => {
    const h = await harness({ scopes });
    const post = 'urn:li:share:9';
    expect((await call(h, 'linkedin_comment_on_post', { post, text: 'Look', image: 'photo.png' })).data).toMatchObject({ commentId: 'urn:li:comment:(urn:li:activity:1,2)' });
    expect(writes(h)).toEqual(['POST /rest/images', 'PUT /images/1', 'POST /rest/socialActions/urn:li:share:9/comments']);
    expect(h.linkedin.find('POST', '/rest/images')[0]!.json).toEqual({ initializeUploadRequest: { owner: 'urn:li:person:abc123' } });
    expect(Buffer.from(h.linkedin.find('PUT', '/images/')[0]!.body as Uint8Array).equals(PNG)).toBe(true);
    const sent = () => h.linkedin.find('POST', '/rest/socialActions/').at(-1)!.json;
    expect(sent()).toEqual({ actor: 'urn:li:person:abc123', object: post, message: { text: 'Look' }, content: [{ entity: { image: 'urn:li:image:D1' } }] });
    const parentComment = 'urn:li:comment:(urn:li:activity:7,42)';
    await call(h, 'linkedin_comment_on_post', { post, replyTo: parentComment, text: 'Look', image: dataUri('image/webp', WEBP), organization: '77' });
    expect(h.linkedin.find('POST', '/rest/images').at(-1)!.json).toEqual({ initializeUploadRequest: { owner: 'urn:li:organization:77' } });
    expect(sent()).toMatchObject({ actor: 'urn:li:organization:77', parentComment, content: [{ entity: { image: 'urn:li:image:D3' } }] });
    // Claude sometimes passes "" for an argument it leaves out.
    await call(h, 'linkedin_comment_on_post', { post, text: 'Look', image: ' ' });
    expect(sent()).toEqual({ actor: 'urn:li:person:abc123', object: post, message: { text: 'Look' } });
  });

  it('posts no comment when its image is of no use, or LinkedIn takes none there', async () => {
    const h = await harness({ scopes });
    const comment = async (image: string, args: object = {}) => (await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Look', image, ...args })).text;
    expect(await comment(`${web.url}/talk.pdf`)).toContain('is a PDF, not a JPEG, PNG or GIF image.');
    const large = Buffer.from(PNG);
    large.writeUInt32BE(9000, 16);
    large.writeUInt32BE(6000, 20);
    expect(await comment(dataUri('image/png', large))).toBe('The image has more than 36 megapixels, which LinkedIn may refuse. Use a smaller copy.');
    expect(h.linkedin.requests).toEqual([]);

    const unpermitted = 'Unpermitted fields present in REQUEST_BODY: Data Processing Exception while processing fields [/content]';
    h.linkedin.refuse('/rest/socialActions/', 403, unpermitted);
    const refusal = (what: string) => `LinkedIn doesn't take an image from apps in this ${what}, so nothing was posted: ${unpermitted}. Leave out the image, or have the user add the ${what} on linkedin.com.`;
    expect(await comment('photo.png')).toBe(refusal('comment'));
    expect(await comment('photo.png', { replyTo: 'urn:li:comment:(urn:li:activity:7,42)', organization: '77' })).toBe(refusal('reply'));
    // Not about the image, or without one.
    expect(await comment('', {})).toMatch(/^LinkedIn didn't let you comment on urn:li:share:9: Unpermitted/);
    h.linkedin.reset();
    h.linkedin.refuse('/rest/socialActions/', 403, 'Forbidden');
    expect(await comment('photo.png')).toMatch(/^LinkedIn didn't let you comment on urn:li:share:9: Forbidden\./);
    h.linkedin.reset();
    h.linkedin.refuse('/rest/images', 403, 'Forbidden');
    h.linkedin.requests.length = 0;
    expect(await comment('photo.png', { organization: '77' })).toMatch(/^LinkedIn didn't let you act as the Page/);
    expect(await comment('photo.png')).toMatch(/^LinkedIn denied permission for this action: Forbidden\./);
    expect(h.linkedin.find('POST', '/rest/socialActions/')).toEqual([]);
  });

  it("turns comments on a post off, and on again", async () => {
    const h = await harness({ scopes });
    const post = 'https://www.linkedin.com/feed/update/urn:li:ugcPost:9/';
    expect((await call(h, 'linkedin_set_commenting', { post, comments: 'off' })).data).toEqual({ postUrn: 'urn:li:ugcPost:9', url: post, comments: 'off', actor: 'urn:li:person:abc123' });
    expect((await call(h, 'linkedin_set_commenting', { post, comments: 'on', organization: '77' })).data).toEqual({ postUrn: 'urn:li:ugcPost:9', url: post, comments: 'on', actor: 'urn:li:organization:77' });
    expect(h.linkedin.find('POST', '/rest/').map(({ url, json }) => [url.pathname + url.search, json])).toEqual([
      ['/rest/socialMetadata/urn%3Ali%3AugcPost%3A9?actor=urn%3Ali%3Aperson%3Aabc123', { patch: { $set: { commentsState: 'CLOSED' } } }],
      ['/rest/socialMetadata/urn%3Ali%3AugcPost%3A9?actor=urn%3Ali%3Aorganization%3A77', { patch: { $set: { commentsState: 'OPEN' } } }],
    ]);
  });

  it('never guesses whether comments are to be turned off, nor on what', async () => {
    const h = await harness({ scopes });
    const refusal = async (args: object) => (await call(h, 'linkedin_set_commenting', { post: 'urn:li:share:9', ...args })).text;
    expect(await refusal({})).toContain('Invalid option');
    expect(await refusal({ comments: 'none' })).toContain('Invalid option');
    expect(await refusal({ comments: 'off', dryRun: true })).toContain('Unrecognized key: "dryRun"');
    expect(await refusal({ comments: 'off', post: 'urn:li:comment:(urn:li:activity:7,42)' })).toContain('Comments are turned off or on for a whole post.');
    expect(h.linkedin.requests).toEqual([]);
  });

  it('says who can turn comments off when LinkedIn refuses', async () => {
    const refusal = async (h: Harness, args: object) => (await call(h, 'linkedin_set_commenting', { post: 'urn:li:share:9', ...args })).text;
    const h = await harness({ scopes });
    h.linkedin.refuse('/rest/socialMetadata/', 403, 'Forbidden');
    expect(await refusal(h, { comments: 'off' })).toBe(
      "LinkedIn didn't let you turn off comments on urn:li:share:9: Forbidden. Only whoever published a post can do that: check whose it is, and pass the Page as organization for a Page's. Signing in again won't help with that.",
    );
    expect(await refusal(h, { comments: 'on', organization: '77' })).toMatch(/^LinkedIn didn't let you act as the Page https:\/\/www\.linkedin\.com\/company\/77\/: Forbidden\./);
    expect(await refusal(h, { comments: 'off', post: 'urn:li:activity:9' })).toMatch(/^LinkedIn could not turn off comments on urn:li:activity:9\. This needs the post's share or ugcPost URN/);
    const own = await harness({ scopes: COMMENT_SCOPES });
    own.linkedin.refuse('/rest/socialMetadata/', 403, 'Forbidden');
    expect(await refusal(own, { comments: 'on' })).toBe(
      "LinkedIn didn't let you turn on comments on urn:li:share:9: Forbidden. Only whoever published a post can do that: check whose it is. Signing in again won't help with that.",
    );
    own.linkedin.reset();
    own.linkedin.refuse('/rest/socialMetadata/', 404, 'Not found');
    expect(await refusal(own, { comments: 'off' })).toBe('LinkedIn rejected the request (HTTP 404): Not found.');
  });

  it('replies to a comment, given a link to it', async () => {
    const h = await harness({ scopes });
    const link = 'https://www.linkedin.com/feed/update/urn:li:activity:7123?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A7123%2C42%29';
    expect((await call(h, 'linkedin_comment_on_post', { post: link, replyTo: link, text: 'Thanks (really)' })).data).toEqual({
      postUrn: 'urn:li:activity:7123',
      url: 'https://www.linkedin.com/feed/update/urn:li:activity:7123/',
      actor: 'urn:li:person:abc123',
      commentId: 'urn:li:comment:(urn:li:activity:1,1)',
      repliedTo: 'urn:li:comment:(urn:li:activity:7123,42)',
    });
    const [request] = h.linkedin.find('POST', '/rest/');
    expect(request!.url.pathname).toBe('/rest/socialActions/urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A7123%2C42%29/comments');
    expect(request!.json).toEqual({
      actor: 'urn:li:person:abc123',
      object: 'urn:li:activity:7123',
      message: { text: 'Thanks (really)' },
      parentComment: 'urn:li:comment:(urn:li:activity:7123,42)',
    });
  });

  it('replies to a comment it has just made, on a post known by another number than its thread', async () => {
    const h = await harness({ scopes });
    const { commentId } = (await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'First' })).data!;
    const reply = { post: 'urn:li:share:9', replyTo: commentId, text: 'Second', organization: '77' };
    expect((await call(h, 'linkedin_comment_on_post', reply)).data).toMatchObject({ postUrn: 'urn:li:share:9', repliedTo: 'urn:li:comment:(urn:li:activity:1,1)' });
    expect(h.linkedin.find('POST', '/rest/')[1]!.json).toMatchObject({ actor: 'urn:li:organization:77', object: 'urn:li:share:9', parentComment: 'urn:li:comment:(urn:li:activity:1,1)' });
  });

  it('comments on the post itself when replyTo is blank', async () => {
    const h = await harness({ scopes });
    expect((await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', replyTo: ' ', text: 'Hi' })).data!.repliedTo).toBeUndefined();
    expect(h.linkedin.find('POST', '/rest/')[0]!.json).toEqual({ actor: 'urn:li:person:abc123', object: 'urn:li:share:9', message: { text: 'Hi' } });
  });

  it('refuses to reply without knowing the thread, or on another post than the one named', async () => {
    const h = await harness({ scopes });
    const reply = (post: string, replyTo: string) => call(h, 'linkedin_comment_on_post', { post, replyTo, text: 'Thanks' });
    expect((await reply('urn:li:share:9', '42')).text).toBe(
      'Could not tell which comment "42" is. To reply to a comment, pass its whole commentId, urn:li:comment:(…), ' +
        'or the link from "Copy link to comment" in the comment\'s menu on linkedin.com.',
    );
    expect((await reply('urn:li:activity:8', 'urn:li:comment:(urn:li:activity:7,42)')).text).toBe(
      'The comment to reply to is on another post than https://www.linkedin.com/feed/update/urn:li:activity:8/: ' +
        'https://www.linkedin.com/feed/update/urn:li:activity:7/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A7%2C42%29. Check with the user which one they mean.',
    );
    expect(h.linkedin.requests).toEqual([]);
  });

  it('says a reply may have been posted when LinkedIn failed without saying', async () => {
    const h = await harness({ scopes });
    h.linkedin.refuse('POST /', 504, 'Timeout');
    expect((await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', replyTo: 'urn:li:comment:(urn:li:activity:7,42)', text: 'Thanks' })).text).toMatch(
      /The reply may have been posted anyway: look for it on https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:activity:7\/\?commentUrn=\S+%2C42%29 before trying again, so it is not posted twice\.$/,
    );
  });

  it('edits a comment, naming the actor only for a Page', async () => {
    const h = await harness({ scopes });
    expect((await call(h, 'linkedin_edit_comment', { post: 'urn:li:share:9', comment: '55', text: '**Well** done (all)' })).data).toEqual({
      updated: true,
      postUrn: 'urn:li:share:9',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      commentId: '55',
      actor: 'urn:li:person:abc123',
      warnings: [expect.stringContaining('Markdown')],
    });
    await call(h, 'linkedin_edit_comment', { post: 'urn:li:share:9', comment: '56', text: 'Thanks', organization: '77' });
    const edits = h.linkedin.find('POST', '/rest/');
    expect(edits.map(({ url, json, headers }) => [url.pathname + url.search, json, headers.get('x-restli-method')])).toEqual([
      ['/rest/socialActions/urn%3Ali%3Ashare%3A9/comments/55', { patch: { message: { $set: { text: '**Well** done (all)' } } } }, 'PARTIAL_UPDATE'],
      ['/rest/socialActions/urn%3Ali%3Ashare%3A9/comments/56?actor=urn%3Ali%3Aorganization%3A77', { patch: { message: { $set: { text: 'Thanks' } } } }, 'PARTIAL_UPDATE'],
    ]);
    expect((await call(h, 'linkedin_edit_comment', { post: 'urn:li:share:9', comment: '55', text: 'x'.repeat(1251) })).text).toContain(
      'The comment is 1251 characters long; LinkedIn allows 1250. Shorten it by at least 1 character.',
    );
  });

  it('maps friendly reaction names to API values', async () => {
    const h = await harness({ scopes });
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9', reaction: 'insightful' })).data).toEqual({
      postUrn: 'urn:li:share:9',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      reaction: 'insightful',
      actor: 'urn:li:person:abc123',
    });
    await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9', organization: '77' });
    const reactions = h.linkedin.find('POST', '/rest/reactions');
    expect(reactions.map((r) => (r.json as { reactionType: string }).reactionType)).toEqual(['INTEREST', 'LIKE']);
    expect(reactions[1]!.url.searchParams.get('actor')).toBe('urn:li:organization:77');
  });

  it('deletes a comment by what commenting returned, naming the actor only for a Page', async () => {
    const h = await harness({ scopes });
    const { commentId } = (await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats' })).data!;
    expect((await call(h, 'linkedin_delete_comment', { post: 'urn:li:share:9', comment: commentId })).data).toEqual({
      deleted: true,
      postUrn: 'urn:li:share:9',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      commentId: '1',
      actor: 'urn:li:person:abc123',
    });
    expect((await call(h, 'linkedin_delete_comment', { post: 'urn:li:share:9', comment: '55', organization: '77' })).data).toMatchObject({ actor: 'urn:li:organization:77' });
    expect(h.linkedin.find('DELETE', '/rest/').map(({ url }) => url.pathname + url.search)).toEqual([
      '/rest/socialActions/urn%3Ali%3Ashare%3A9/comments/1',
      '/rest/socialActions/urn%3Ali%3Ashare%3A9/comments/55?actor=urn%3Ali%3Aorganization%3A77',
    ]);
    expect((await call(h, 'linkedin_delete_comment', { post: 'urn:li:share:9', comment: 'the last one' })).text).toMatch(/^Could not find a LinkedIn comment in "the last one"\./);
  });

  it('takes back a reaction, as the member or a Page', async () => {
    const h = await harness({ scopes });
    expect((await call(h, 'linkedin_remove_reaction', { post: 'urn:li:share:9' })).data).toEqual({
      removed: true,
      postUrn: 'urn:li:share:9',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:9/',
      actor: 'urn:li:person:abc123',
    });
    await call(h, 'linkedin_remove_reaction', { post: 'urn:li:share:9', organization: '77' });
    expect(h.linkedin.find('DELETE', '/rest/').map(({ url }) => url.pathname)).toEqual([
      '/rest/reactions/(actor:urn%3Ali%3Aperson%3Aabc123,entity:urn%3Ali%3Ashare%3A9)',
      '/rest/reactions/(actor:urn%3Ali%3Aorganization%3A77,entity:urn%3Ali%3Ashare%3A9)',
    ]);
  });

  it('reacts to a comment or a reply, and takes that back', async () => {
    const h = await harness({ scopes });
    const post = 'https://www.linkedin.com/feed/update/urn:li:activity:9/';
    const link = `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C42%29`;
    const reply = `${link}&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C43%29`;
    const actor = 'urn:li:person:abc123';
    // The link will do as the post too, which it names.
    expect((await call(h, 'linkedin_react_to_post', { post: link, comment: link, reaction: 'love' })).data).toEqual({
      postUrn: 'urn:li:activity:9', url: link, commentId: 'urn:li:comment:(urn:li:activity:9,42)', reaction: 'love', actor,
    });
    // The post's own number is another than its activity's, which the comment has.
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:8', comment: reply, organization: '77' })).data).toEqual({
      postUrn: 'urn:li:share:8', url: reply, commentId: 'urn:li:comment:(urn:li:activity:9,43)', reaction: 'like', actor: 'urn:li:organization:77',
    });
    expect((await call(h, 'linkedin_remove_reaction', { post: link, comment: 'urn:li:comment:(urn:li:activity:9,42)' })).data).toEqual({
      removed: true, postUrn: 'urn:li:activity:9', url: link, commentId: 'urn:li:comment:(urn:li:activity:9,42)', actor,
    });
    expect(h.linkedin.find('POST', '/rest/reactions').map(({ url, json }) => [url.searchParams.get('actor'), json])).toEqual([
      [actor, { root: 'urn:li:comment:(urn:li:activity:9,42)', reactionType: 'EMPATHY' }],
      ['urn:li:organization:77', { root: 'urn:li:comment:(urn:li:activity:9,43)', reactionType: 'LIKE' }],
    ]);
    expect(h.linkedin.find('DELETE', '/rest/').map(({ url }) => url.pathname)).toEqual([
      '/rest/reactions/(actor:urn%3Ali%3Aperson%3Aabc123,entity:urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A9%2C42%29)',
    ]);
    // Blank, as Claude may leave it out: a reaction to the post.
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:8', comment: ' ' })).data).toMatchObject({ url: 'https://www.linkedin.com/feed/update/urn:li:share:8/' });
  });

  it('reacts to nothing when the comment is on another post, or not one', async () => {
    const h = await harness({ scopes });
    const comment = 'urn:li:comment:(urn:li:activity:9,42)';
    const other = (purpose: string) =>
      `The comment to ${purpose} is on another post than https://www.linkedin.com/feed/update/urn:li:activity:8/: ` +
      'https://www.linkedin.com/feed/update/urn:li:activity:9/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C42%29. Check with the user which one they mean.';
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:activity:8', comment })).text).toBe(other('react to'));
    expect((await call(h, 'linkedin_remove_reaction', { post: 'urn:li:activity:8', comment })).text).toBe(other('take back a reaction to'));
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:activity:9', comment: '42' })).text).toMatch(/^Could not tell which comment "42" is\. To react to a comment, /);
    expect((await call(h, 'linkedin_remove_reaction', { post: 'urn:li:activity:9', comment: '42' })).text).toMatch(/^Could not tell which comment "42" is\. To take back a reaction to a comment, /);
    expect(h.linkedin.requests).toEqual([]);
  });

  it('requires a Page when only organization access is available', async () => {
    const h = await harness({ scopes: PAGE_SCOPES });
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9' })).text).toBe(
      'Commenting and reacting as yourself needs "Comments and reactions" (LINKEDIN_COMMENTS) turned on for this connector (Community Management API). Pass "organization" to act as a Page instead.',
    );
    const remote = await harness({ mode: 'remote', scopes: PAGE_SCOPES });
    expect((await call(remote, 'linkedin_react_to_post', { post: 'urn:li:share:9' })).text).toBe(
      'Commenting and reacting as yourself needs LINKEDIN_COMMENTS turned on for this connector (Community Management API). Pass "organization" to act as a Page instead.',
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('refuses to act as a Page when Pages are not turned on, rather than acting as the member', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    for (const [name, args] of [
      ['linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats' }],
      ['linkedin_react_to_post', { post: 'urn:li:share:9' }],
    ] as const) {
      expect((await call(h, name, { ...args, organization: '77' })).text).toBe(`Input validation error: Invalid arguments for tool ${name}: ${PAGES_OFF}`);
    }
    // Only the server's operator can turn it on.
    const remote = await harness({ mode: 'remote', scopes: COMMENT_SCOPES });
    expect((await call(remote, 'linkedin_react_to_post', { post: 'urn:li:share:9', organization: '77' })).text).toBe(
      'Input validation error: Invalid arguments for tool linkedin_react_to_post: ' +
        'Acting as a Page needs LINKEDIN_PAGES turned on for this connector (Community Management API). Leave out "organization" to act as yourself.',
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('signs in again when the sign-in predates comments and reactions', async () => {
    const h = await harness({ scopes });
    h.auth.scopes = PAGE_SCOPES;
    const result = await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats' });
    expect(result.text).toMatch(
      /^Your LinkedIn sign-in predates turning on "Comments and reactions" \(LINKEDIN_COMMENTS\), so LinkedIn doesn't allow this yet\. The LinkedIn sign-in page is open/,
    );
    expect(h.auth.logins).toBe(1);
    expect(h.linkedin.requests).toHaveLength(0);
    // Acting as a Page needs only Pages.
    expect((await call(h, 'linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats', organization: '77' })).isError).toBe(false);
  });

  it('signs in again when the sign-in lets the user post as a Page, but not comment or react as one', async () => {
    const h = await harness({ scopes });
    h.auth.scopes = [...COMMENT_SCOPES, 'w_organization_social'];
    const post = 'urn:li:share:9';
    for (const [name, args] of [
      ['linkedin_comment_on_post', { post, text: 'Congrats' }],
      ['linkedin_edit_comment', { post, comment: '5', text: 'Congrats' }],
      ['linkedin_delete_comment', { post, comment: '5' }],
      ['linkedin_react_to_post', { post }],
      ['linkedin_remove_reaction', { post }],
      ['linkedin_set_commenting', { post, comments: 'off' }],
    ] as const) {
      expect((await call(h, name, { ...args, organization: '77' })).text, name).toMatch(
        /^Your LinkedIn sign-in predates turning on "Post as LinkedIn Pages" \(LINKEDIN_PAGES\), so LinkedIn doesn't allow this yet\. The LinkedIn sign-in page is open/,
      );
    }
    expect(h.linkedin.requests).toEqual([]);
    expect((await call(h, 'linkedin_create_post', { text: 'Company news', organization: '77' })).data).toMatchObject({ author: 'urn:li:organization:77' });
    expect((await call(h, 'linkedin_comment_on_post', { post, text: 'Congrats' })).data).toMatchObject({ actor: 'urn:li:person:abc123' });
  });

  it('says what commenting as a Page lacks when the connector asks only for posting as one', async () => {
    const lacks = (setting: string, setup = '') =>
      `Commenting and reacting as a Page needs the scope w_organization_social_feed, which LINKEDIN_SCOPES lacks: turning on ${setting} adds it${setup}. Leave out "organization" to act as yourself.`;
    const local = await harness({ scopes: [...PAGE_POST_SCOPES, 'w_member_social_feed'] });
    const remote = await harness({ mode: 'remote', scopes: [...PAGE_POST_SCOPES, 'w_member_social_feed'] });
    const react = async (h: Harness) => (await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9', organization: '77' })).text;
    const invalid = 'Input validation error: Invalid arguments for tool linkedin_react_to_post: ';
    expect(await react(local)).toBe(invalid + lacks('"Post as LinkedIn Pages" (LINKEDIN_PAGES)', ' (if setup added the connector, run it again with --yes --pages)'));
    expect(await react(remote)).toBe(invalid + lacks('LINKEDIN_PAGES'));
    expect(local.linkedin.requests).toEqual([]);
    expect((await call(local, 'linkedin_create_post', { text: 'Company news', organization: '77' })).data).toMatchObject({ author: 'urn:li:organization:77' });

    // Without commenting as the member, there is nothing these tools could do.
    const h = await harness({ scopes: PAGE_POST_SCOPES });
    const tools = await offeredTools(h);
    expect(Object.keys(tools).filter((name) => /comment|react/.test(name))).toEqual(['linkedin_list_comments'].filter((name) => name in tools));
    expect(h.client.getInstructions()).toMatch(/ or a repost\), and edit or delete them\.\n/);
    expect((await call(h, 'linkedin_delete_post', { post: 'urn:li:comment:(urn:li:activity:7,42)' })).text).toContain("The connector can't delete comments this way. If");
    // The other way round, it can comment as a Page, and not post as one.
    const engaging = await harness({ scopes: [...DEFAULT_SCOPES, 'w_organization_social_feed'] });
    expect((await call(engaging, 'linkedin_react_to_post', { post: 'urn:li:share:9', organization: '77' })).data).toMatchObject({ actor: 'urn:li:organization:77' });
    expect((await call(engaging, 'linkedin_create_post', { text: 'Company news', organization: '77' })).text).toContain(PAGES_OFF);
  });

  it('asks to reconnect in remote mode when the connection predates a feature', async () => {
    const h = await harness({ mode: 'remote', scopes });
    h.auth.scopes = DEFAULT_SCOPES;
    expect((await call(h, 'linkedin_react_to_post', { post: 'urn:li:share:9', organization: '77' })).text).toBe(
      "Your LinkedIn connection predates LINKEDIN_PAGES being turned on for this connector, so LinkedIn doesn't allow this yet. " +
        "Disconnect and reconnect the LinkedIn connector in Claude's settings.",
    );
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it("explains a refusal without suggesting a new sign-in: only a Page's admins act as it, and a post may refuse the member", async () => {
    const h = await harness({ scopes });
    h.linkedin.refuse('/rest/', 403, 'Forbidden');
    for (const [name, args, action] of [
      ['linkedin_comment_on_post', { post: 'urn:li:share:9', text: 'Congrats' }, 'comment on'],
      ['linkedin_comment_on_post', { post: 'urn:li:share:9', replyTo: 'urn:li:comment:(urn:li:activity:7,42)', text: 'Thanks' }, 'reply to a comment on'],
      ['linkedin_edit_comment', { post: 'urn:li:share:9', comment: '5', text: 'Thanks' }, 'edit a comment on'],
      ['linkedin_react_to_post', { post: 'urn:li:share:9' }, 'react to'],
      ['linkedin_react_to_post', { post: 'urn:li:share:9', comment: 'urn:li:comment:(urn:li:activity:7,42)' }, 'react to a comment on'],
      ['linkedin_remove_reaction', { post: 'urn:li:share:9', comment: 'urn:li:comment:(urn:li:activity:7,42)' }, 'remove a reaction from a comment on'],
      ['linkedin_delete_comment', { post: 'urn:li:share:9', comment: '5' }, 'delete a comment on'],
      ['linkedin_remove_reaction', { post: 'urn:li:share:9' }, 'remove a reaction from'],
    ] as const) {
      expect((await call(h, name, { ...args, organization: '77' })).text).toMatch(/^LinkedIn didn't let you act as the Page https:\/\/www\.linkedin\.com\/company\/77\/: Forbidden\. Only a Page's/);
      expect((await call(h, name, args)).text).toBe(
        `LinkedIn didn't let you ${action} urn:li:share:9: Forbidden. Check on linkedin.com that you can see the post and ${action} it. ` +
          "Your sign-in has the permission for this, so signing in again won't help.",
      );
    }
    // Other refusals keep the generic explanation.
    const duplicate = await harness({ scopes });
    duplicate.linkedin.refuse('/rest/reactions', 409, 'Duplicate');
    expect((await call(duplicate, 'linkedin_react_to_post', { post: 'urn:li:share:9' })).text).toBe('LinkedIn rejected the request (HTTP 409): Duplicate.');
  });
});
