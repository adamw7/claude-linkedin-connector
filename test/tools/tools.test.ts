import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Drafts } from '../../src/auth/drafts.js';
import { ACCESS_TOKEN_HINT } from '../../src/auth/hints.js';
import { PostHistory } from '../../src/auth/post-history.js';
import { howToUpdate } from '../../src/auth/updates.js';
import { CancelledError, ConfigError } from '../../src/errors.js';
import { VERSION } from '../../src/version.js';
import { ALL_SCOPES, call, COMMENT_SCOPES, failsWith, files, type Harness, harness, LIST_PAGES_SCOPES, localAuth, newHistory, offeredTools, photo, PROFILE_STATISTICS_SCOPES, READ_PAGES_SCOPES, SIGN_IN_OPEN, STATISTICS_SCOPES, StubAuth, StubLocalAuth, withWebAndFiles } from '../helpers/connector.js';
import { FakeLinkedIn } from '../helpers/fake-linkedin.js';
import { dataUri, MP4, PDF, PNG } from '../helpers/http.js';

withWebAndFiles();

describe('tool list', () => {
  it('exposes the core tools, plus login/logout locally', async () => {
    const tools = await offeredTools(await harness());
    expect(Object.keys(tools)).toEqual([
      'linkedin_get_profile',
      'linkedin_read_exported_profile',
      'linkedin_read_connections',
      'linkedin_preview_post',
      'linkedin_create_post',
      'linkedin_edit_post',
      'linkedin_delete_post',
      'linkedin_auth_status',
      'linkedin_login',
      'linkedin_logout',
    ]);
    expect(tools.linkedin_preview_post!.annotations).toMatchObject({ readOnlyHint: false });
    const create = tools.linkedin_create_post!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(['text', 'visibility', 'allowReposts', 'article', 'images', 'document', 'video', 'poll', 'repost']);
    expect(create.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(tools.linkedin_delete_post!.annotations).toMatchObject({ destructiveHint: true });
  });

  it('adds engagement tools and Page posting when the app has those scopes', async () => {
    const tools = await offeredTools(await harness({ scopes: ALL_SCOPES }));
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining(['linkedin_comment_on_post', 'linkedin_edit_comment', 'linkedin_react_to_post', 'linkedin_delete_comment', 'linkedin_remove_reaction', 'linkedin_set_commenting']),
    );
    expect(Object.keys(tools.linkedin_create_post!.inputSchema.properties ?? {})).toContain('organization');
  });

  it('tells clients what each tool does to the account, so read-only ones can run without asking', async () => {
    const h = await harness({ scopes: [...COMMENT_SCOPES, 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social', 'r_organization_social_feed'], history: new PostHistory(join(files, 'unused-posts.json')), drafts: new Drafts(join(files, 'unused-drafts.json')) });
    const tools = await offeredTools(h);
    const contract = Object.fromEntries(Object.values(tools).map((t) => [t.name, [t.title, t.annotations]]));
    const reads = { readOnlyHint: true, openWorldHint: false };
    // An address can carry what is in the conversation to whoever it belongs to, so the user should be asked.
    const opensLinks = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
    const publishes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
    const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
    expect(contract).toEqual({
      linkedin_get_profile: ['Get LinkedIn profile', reads],
      linkedin_read_exported_profile: ['Read your exported LinkedIn profile', reads],
      linkedin_read_connections: ['Read exported LinkedIn connections', reads],
      linkedin_preview_post: ['Preview a LinkedIn post', opensLinks],
      linkedin_create_post: ['Publish a LinkedIn post', publishes],
      linkedin_edit_post: ['Edit a LinkedIn post', changes],
      linkedin_delete_post: ['Delete a LinkedIn post', changes],
      linkedin_save_draft: ['Save a draft of a LinkedIn post', { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }],
      linkedin_list_drafts: ['List your LinkedIn drafts', reads],
      linkedin_delete_draft: ['Delete a LinkedIn draft', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
      linkedin_list_posts: ['List your LinkedIn posts', reads],
      linkedin_list_comments: ['List your LinkedIn comments', reads],
      linkedin_find_company: ['Find a company to tag', reads],
      linkedin_get_post_statistics: ['Get statistics of your LinkedIn posts', reads],
      linkedin_get_followers: ['Get the number of your LinkedIn followers', reads],
      linkedin_get_page_followers: ["Get the number of a LinkedIn Page's followers", reads],
      linkedin_get_page_visits: ['Get the number of visits to a LinkedIn Page', reads],
      linkedin_list_pages: ['List your LinkedIn Pages', reads],
      linkedin_list_page_posts: ["List a LinkedIn Page's posts", reads],
      // Others wrote what it returns.
      linkedin_list_page_comments: ["List the comments on a LinkedIn Page's post", { readOnlyHint: true, openWorldHint: true }],
      linkedin_list_page_reactions: ["List the reactions to a LinkedIn Page's post", reads],
      linkedin_comment_on_post: ['Comment on a LinkedIn post', publishes],
      linkedin_edit_comment: ['Edit a LinkedIn comment', changes],
      linkedin_react_to_post: ['React to a LinkedIn post', { ...publishes, idempotentHint: true }],
      linkedin_delete_comment: ['Delete a LinkedIn comment', changes],
      linkedin_remove_reaction: ['Remove a LinkedIn reaction', changes],
      linkedin_set_commenting: ['Turn comments on a LinkedIn post off or on', changes],
      linkedin_auth_status: ['LinkedIn sign-in status', reads],
      linkedin_login: ['Sign in to LinkedIn', { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }],
      linkedin_logout: ['Sign out of LinkedIn', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }],
    });
    // A remote server has no files of the user's, so there the export can be a link.
    expect((await offeredTools(await harness({ mode: 'remote' }))).linkedin_read_connections!.annotations).toEqual(opensLinks);
    const outputs = (name: string) => Object.keys(tools[name]!.outputSchema?.properties ?? {});
    expect(outputs('linkedin_preview_post')).toEqual(['notes', 'characters', 'opening', 'visibility', 'allowReposts', 'attachment', 'images', 'document', 'video', 'poll', 'repostOf', 'companyTags', 'linkPreview', 'warnings']);
    expect(outputs('linkedin_list_posts')).toEqual(['notes', 'posts', 'matched', 'unconfirmed', 'export', 'unreadableExports']);
    expect(outputs('linkedin_edit_post')).toEqual(['notes', 'updated', 'postUrn', 'url', 'previousText', 'warnings']);
    expect(outputs('linkedin_delete_post')).toEqual(['deleted', 'postUrn', 'text']);
    expect(outputs('linkedin_get_post_statistics')).toEqual(['notes', 'postUrn', 'url', 'organization', 'from', 'to', 'statistics', 'days', 'posts', 'missing', 'countedAt']);
  });

  it('has Claude ask before anything others see, reactions included', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES });
    expect(h.client.getInstructions()).toContain(
      'get their explicit approval before publishing, editing, commenting on, reacting to or deleting anything.',
    );
    expect(h.client.getInstructions()).toContain(', and comment on posts, react to posts and comments, reply to comments, change or take that back, or turn the comments on a post of theirs off or on.');
    expect((await offeredTools(h)).linkedin_react_to_post!.description).toBe(
      'Adds a reaction (like, celebrate, support, love, insightful or funny) to a LinkedIn post, or to a comment on it, publicly and immediately. ' +
        'Only call this after the user has asked for or approved this reaction to this post or comment.',
    );
  });

  it('has the user approve only once: Claude asks just when the connector leaves that to it', async () => {
    const scopes = COMMENT_SCOPES;
    const described = async (askApproval: boolean) => {
      const h = await harness({ scopes, askApproval });
      const tools = await offeredTools(h);
      return {
        instructions: h.client.getInstructions()!,
        description: (name: string) => tools[name]!.description!,
        confirmed: Object.values(tools).filter((t) => 'confirmation' in t.inputSchema.properties!).map(({ name }) => name).sort(),
      };
    };
    const [connector, claude] = [await described(true), await described(false)];
    const once =
      " Only call this when the user has asked for it, but don't ask for their approval in the chat first: the connector does that.";
    const approved = [
      ['linkedin_create_post', ' Only call this after the user has approved the exact text and attachments.'],
      ['linkedin_edit_post', ' Only call this after the user has approved the new text.'],
      ['linkedin_delete_post', ' Confirm with the user first.'],
      ['linkedin_comment_on_post', ' Only call this after the user has approved the exact comment text and the image, if there is one.'],
      ['linkedin_edit_comment', ' Only call this after the user has approved the new text.'],
      ['linkedin_react_to_post', ' Only call this after the user has asked for or approved this reaction to this post or comment.'],
      ['linkedin_delete_comment', ' Confirm with the user first.'],
      ['linkedin_remove_reaction', ' Only call this when the user asks for it.'],
      ['linkedin_set_commenting', ' Confirm with the user first, and tell them that turning comments off deletes all there are.'],
    ] as const;
    expect(connector.confirmed).toEqual(approved.map(([name]) => name).sort());
    expect(claude.confirmed).toEqual([]);
    for (const [name, first] of approved) {
      expect(connector.description(name).endsWith(once), name).toBe(true);
      expect(connector.description(name), name).not.toContain(first);
      expect(claude.description(name).endsWith(first), name).toBe(true);
      expect(claude.description(name), name).not.toContain(once);
    }
    expect(connector.description('linkedin_get_profile')).toBe(claude.description('linkedin_get_profile'));

    const unlessText = 'unless it is only text without links or company tags.';
    expect(connector.description('linkedin_create_post')).toContain(` (its absolute path, or just its name), an http(s) URL or a base64 data: URI. Check it with linkedin_preview_post first, ${unlessText} Only`);
    expect(claude.description('linkedin_create_post')).toContain(
      `Returns the post URN and URL. Give each file (source, thumbnail or captions) as a local file in ${files} (its absolute path, or just its name), an http(s) URL or a base64 data: URI. Check it with linkedin_preview_post first. Only`,
    );
    expect(connector.description('linkedin_preview_post')).toMatch(
      /Takes the same arguments as linkedin_create_post, which describes them\. Call it before linkedin_create_post, unless the post is only text without links or company tags, and tell the user about the preview card and any warnings\.$/,
    );
    expect(claude.description('linkedin_preview_post')).toMatch(
      /Takes the same arguments as linkedin_create_post, which describes them\. Call it before asking the user to approve a post, and tell them about the preview card and any warnings\.$/,
    );

    expect(connector.instructions.split('\n')).toEqual(expect.arrayContaining([
      "Publishing is public and immediate, so the connector has the user approve everything it publishes, edits or deletes: when you call the tool, it shows them exactly what will happen or, in an app that can't show that, does nothing and tells you what to ask them. " +
        "Don't ask for their approval in the chat first, as they would have to give it twice: once they have asked for something and it is clear what exactly, call the tool. If they only want a draft, or to go over the text, do that in the chat and publish nothing yet.",
      `Check a post with linkedin_preview_post before you publish it, ${unlessText} Tell the user about its link preview card, the companies it tags and any warnings; fix what you can, and if a warning remains, let them decide before you go on. ` +
        "If it returns a confirmation, the app can't show the connector's question: show the user the exact post, and pass the confirmation on to linkedin_create_post only once they have approved it.",
    ]));
    expect(connector.instructions).not.toContain('get their explicit approval');
    expect(claude.instructions).not.toContain("Don't ask for their approval");
  });

  it("tells Claude what LinkedIn's API can't do before the user approves a post", async () => {
    const h = await harness();
    expect(h.client.getInstructions()).toContain(
      "LinkedIn's API can't schedule posts or save drafts. If the user wants a post to go out later, tell them so before they approve it, " +
        "and offer the final text to paste into LinkedIn's own post editor, where the clock icon schedules it.",
    );
    const tools = await offeredTools(h);
    expect(tools.linkedin_create_post!.description).toContain("as the signed-in member. It can't be scheduled or saved as a draft. Optionally attach ONE of:");
    expect(tools.linkedin_edit_post!.description).toContain(
      'LinkedIn only lets the text change: for another visibility or attachment, the post has to be deleted and published again, which loses its comments and reactions.',
    );
  });

  it('tells Claude how to get files that were attached to the chat', async () => {
    const attached = "Images, documents and videos the user attached to the chat can't be passed to these tools: only their contents reach you, not the file. ";
    expect((await harness({ localFileDirs: ['/home/ada/Downloads', '/home/ada/Desktop'] })).client.getInstructions()).toContain(
      `${attached}Ask the user to save the file in one of the folders local files may come from (/home/ada/Downloads, /home/ada/Desktop) and pass its name or path.`,
    );
    const remote = await harness({ mode: 'remote' });
    expect(remote.client.getInstructions()).toContain(`${attached}Ask the user for a link to the file itself.`);
    expect((await offeredTools(remote)).linkedin_read_connections!.description).toContain(
      'Pass the text of Connections.csv as csv when the user attached or pasted it (an attached zip archive cannot be passed on), or a link to the file.',
    );
  });

  it('keeps what Claude reads about the tools in every conversation short', async () => {
    const history = new PostHistory(join(files, 'unused-posts.json'));
    const drafts = new Drafts(join(files, 'unused-drafts.json'));
    const localFileDirs = ['/Users/ada/Downloads', '/Users/ada/Desktop', '/Users/ada/Pictures'];
    const offered = async (scopes?: string[]) => Object.values(await offeredTools(await harness({ scopes, history, drafts, localFileDirs })));
    const all = await offered([...new Set([...ALL_SCOPES, ...STATISTICS_SCOPES, ...PROFILE_STATISTICS_SCOPES, ...LIST_PAGES_SCOPES, ...READ_PAGES_SCOPES])]);
    const size = (value: unknown) => JSON.stringify(value).length;
    // Raise these for a new tool, and not for more words about the ones there are.
    expect(size(await offered())).toBeLessThan(36_000);
    expect(size(all)).toBeLessThan(63_000);
    for (const tool of all) expect(size(tool), tool.name).toBeLessThan(6_500);

    // Without what neither Claude nor its app goes by.
    expect(JSON.stringify(all)).not.toMatch(/\$schema|9007199254740991/);
    const { inputSchema, outputSchema } = all.find(({ name }) => name === 'linkedin_read_connections')!;
    expect(inputSchema.properties!.connectedAfter).toEqual({ type: 'string', format: 'date', description: 'Only connections made on or after this date (YYYY-MM-DD).' });
    expect(inputSchema.properties!.offset).toEqual({ type: 'integer', minimum: 0, default: 0, description: 'How many to skip: pass nextOffset for the next page.' });
    expect(JSON.stringify(all.map((tool) => tool.outputSchema))).not.toContain('"additionalProperties":false');
    const { counts } = all.find(({ name }) => name === 'linkedin_list_page_reactions')!.outputSchema!.properties as Record<string, object>;
    expect(counts).toEqual({ type: 'object', additionalProperties: { type: 'number' }, description: 'How many there are of each kind.' });
    expect((all.find(({ name }) => name === 'linkedin_delete_draft')!.outputSchema!.properties as Record<string, object>).post).toEqual({
      type: 'object', description: 'What it was, in case the user wants it back: linkedin_save_draft takes it.',
    });
    // The names of the sections of a profile are.
    expect(JSON.stringify(all.find(({ name }) => name === 'linkedin_read_exported_profile')!.outputSchema)).toContain('"propertyNames":{"type":"string","enum":[');
    expect(outputSchema!.required).toEqual(['total', 'matched', 'offset', 'connections']);
    // Which arguments there are, and what they may be, still counts.
    expect(inputSchema.additionalProperties).toBe(false);
    expect((all.find(({ name }) => name === 'linkedin_create_post')!.inputSchema.properties!.text as { pattern: string }).pattern).toBe('\\S');
  });

  it('describes every tool and every argument, as that is all Claude knows about them', async () => {
    const scopes = [...ALL_SCOPES, 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin'];
    const h = await harness({ scopes, history: new PostHistory(join(files, 'unused-posts.json')), drafts: new Drafts(join(files, 'unused-drafts.json')) });
    interface Schema {
      description?: string;
      properties?: Record<string, Schema>;
      items?: Schema;
      anyOf?: Schema[];
    }
    const undescribed = (path: string, schema: Schema): string[] => [
      ...Object.entries(schema.properties ?? {}).flatMap(([name, property]) => [
        ...(property.description ? [] : [`${path}.${name}`]),
        ...undescribed(`${path}.${name}`, property),
      ]),
      ...[...(schema.items ? [schema.items] : []), ...(schema.anyOf ?? [])].flatMap((nested) => undescribed(path, nested)),
    ];
    const { tools } = await h.client.listTools();
    expect(tools).toHaveLength(27);
    expect(tools.filter((tool) => !tool.description).map(({ name }) => name)).toEqual([]);
    // Two refer to another one, instead of repeating a page of text.
    const refer = ['linkedin_preview_post', 'linkedin_save_draft'];
    expect(tools.filter(({ name }) => !refer.includes(name)).flatMap((tool) => undescribed(tool.name, tool.inputSchema as Schema))).toEqual([]);
    const [create, preview, save] = ['linkedin_create_post', ...refer].map((name) => tools.find((tool) => tool.name === name)!);
    const bare = (schema: unknown) => JSON.parse(JSON.stringify(schema, (key, value: unknown) => (key === 'description' && typeof value === 'string' ? undefined : value))) as Schema;
    expect(preview!.inputSchema).toEqual(bare(create!.inputSchema));
    for (const { description } of [preview!, save!]) expect(description).toContain('Takes the same arguments as linkedin_create_post, which describes them. ');
    const { day, draft, ...post } = save!.inputSchema.properties as Record<string, Schema>;
    const { draft: published, ...same } = bare(create!.inputSchema).properties!;
    expect(post).toEqual(same);
    expect([day!.description, draft!.description]).toEqual([expect.stringMatching(/^The day the user means to publish it/), expect.stringMatching(/^The ID of a draft to replace/)]);
    expect(published).toEqual({ type: 'string' });
  });

  it('tells Claude what to do when the user is signed out, which differs on a remote server', async () => {
    const signedOut = async (mode: 'local' | 'remote') => (await harness({ mode })).client.getInstructions()!.split('\n').at(-1);
    expect(await signedOut('local')).toBe(
      "When the user isn't signed in, LinkedIn tools open the sign-in page in their browser, wait for it and then go on. If a tool says the user just signed in, call it again; " +
        'if it gives a sign-in link instead, show the link and retry once they say they approved access.',
    );
    expect(await signedOut('remote')).toBe('If a tool says the LinkedIn authorization expired, ask the user to reconnect the connector in Claude.');
  });

  it('mentions comments and reactions only when they are turned on', async () => {
    expect((await harness()).client.getInstructions()).toMatch(/ or a repost\), and edit or delete them\.\n/);
  });

  it('tells Claude what is turned off, which it has no tools for, and how to turn it on when asked', async () => {
    const mention = (list: string) =>
      `Turned off, so there are no tools for it: ${list}. If the user asks for any of this, don't say that it can't be done: linkedin_auth_status says how to turn it on. Otherwise, don't bring it up.`;
    const first =
      'LinkedIn app needs the Community Management API first: with one of these on, signing in fails without it. ' +
      'LinkedIn gives it only to an app without other products, so not to one that has those for signing in and posting: it takes a second app, whose Client ID and Client Secret the connector then needs instead, and which does for signing in and posting too. ' +
      'LinkedIn reviews the request first, and takes only registered organizations. ' +
      'Nobody has confirmed yet that signing in with such an app works, so tell the user before they apply, and give them https://github.com/adamw7/claude-linkedin-connector/issues/184.';
    const off = await harness();
    // The second line, as Claude Code cuts off what is too long.
    expect(off.client.getInstructions()!.split('\n')[1]).toBe(
      mention(
        "commenting and reacting; posting, commenting and reacting as a LinkedIn Page; statistics of the user's posts; the number of the user's followers; " +
          "finding the user's Pages by name, and the statistics, followers and visits of these; reading a Page's posts, and the comments and reactions they get",
      ),
    );
    expect((await call(off, 'linkedin_auth_status')).data!.turnedOff).toBe(
      'These settings are off: "Comments and reactions" (LINKEDIN_COMMENTS) for commenting and reacting; "Post as LinkedIn Pages" (LINKEDIN_PAGES) for posting, commenting and reacting as a LinkedIn Page; ' +
        '"Post statistics" (LINKEDIN_STATISTICS) for statistics of the user\'s posts; "Profile statistics" (LINKEDIN_PROFILE_STATISTICS) for the number of the user\'s followers; ' +
        '"List my LinkedIn Pages" (LINKEDIN_LIST_PAGES) for finding the user\'s Pages by name, and the statistics, followers and visits of these; ' +
        `"Read my LinkedIn Pages" (LINKEDIN_READ_PAGES) for reading a Page's posts, and the comments and reactions they get. Their ${first} ` +
        'The user turns on what they want in the settings of the Claude Desktop extension or the Claude Code plugin; ' +
        'if setup added the connector to Claude Code, with "npx claude-linkedin-connector@latest setup --yes" and the option named like the variable, such as --list-pages for LINKEDIN_LIST_PAGES; ' +
        'or, set up another way, with the variable set to true where the connector is configured. Then they sign in again.',
    );

    // On a server, that is up to whoever runs it.
    const remote = await harness({ mode: 'remote', scopes: [...ALL_SCOPES, ...STATISTICS_SCOPES, ...PROFILE_STATISTICS_SCOPES, ...LIST_PAGES_SCOPES] });
    expect(remote.client.getInstructions()!.split('\n')[1]).toBe(mention("reading a Page's posts, and the comments and reactions they get"));
    expect((await call(remote, 'linkedin_auth_status')).data!.turnedOff).toBe(
      `These settings are off: LINKEDIN_READ_PAGES for reading a Page's posts, and the comments and reactions they get. The server's ${first} ` +
        'Whoever runs the server sets the variable to true and restarts it. Then the user disconnects the connector in Claude and connects it again.',
    );

    // Of the two scopes of a setting, a list of them may have only one.
    const every = [...ALL_SCOPES, ...STATISTICS_SCOPES, ...PROFILE_STATISTICS_SCOPES, ...LIST_PAGES_SCOPES, ...READ_PAGES_SCOPES];
    const half = await harness({ scopes: every.filter((scope) => scope !== 'w_organization_social_feed') });
    expect(half.client.getInstructions()!.split('\n')[1]).toBe(mention('commenting and reacting as a LinkedIn Page'));
    expect((await call(half, 'linkedin_auth_status')).data!.turnedOff).toContain('These settings are off: "Post as LinkedIn Pages" (LINKEDIN_PAGES) for commenting and reacting as a LinkedIn Page. ');

    const all = await harness({ scopes: every });
    expect(all.client.getInstructions()!.split('\n')[1]).toMatch(/^Publishing is public and immediate/);
    expect(all.client.getInstructions()).not.toContain('Turned off');
    expect((await call(all, 'linkedin_auth_status')).data!.turnedOff).toBeUndefined();
    // Nor does the tool then say anything of it.
    const status = async (h: Harness) => (await offeredTools(h)).linkedin_auth_status!;
    const [described, silent] = [await status(off), await status(all)];
    expect(described.description).toBe('Reports whether LinkedIn is connected, as whom, until when, and with which scopes, and how to turn on what is turned off.');
    expect(described.outputSchema!.properties).toHaveProperty('turnedOff', { type: 'string' });
    expect(silent.description).toBe('Reports whether LinkedIn is connected, as whom, until when, and with which scopes.');
    expect(silent.outputSchema!.properties).not.toHaveProperty('turnedOff');
  });

  it('keeps the instructions within what Claude Code passes on to Claude', async () => {
    const options = {
      history: new PostHistory(join(files, 'unused-posts.json')),
      drafts: new Drafts(join(files, 'unused-drafts.json')),
      localFileDirs: ['/Users/ada.lovelace/Downloads', '/Users/ada.lovelace/Desktop', '/Users/ada.lovelace/Pictures', '/Users/ada.lovelace/Projects/analytical-engine'],
      askApproval: true,
      updateNotice: () => `Version 999.0.0 of the LinkedIn connector is out (you have ${VERSION}). ${howToUpdate('/x')}`,
    };
    const every = [ALL_SCOPES, STATISTICS_SCOPES, PROFILE_STATISTICS_SCOPES, LIST_PAGES_SCOPES, READ_PAGES_SCOPES];
    for (const scopes of [undefined, ...every, every.flat()]) expect((await harness({ ...options, scopes })).client.getInstructions()!.length, String(scopes)).toBeLessThan(4096);
  });

  it('says that local files are disabled when no folder is allowed, and reads none', async () => {
    const h = await harness({ localFileDirs: [] });
    expect(h.client.getInstructions()).toContain('(no folder: local files are disabled)');
    expect(await call(h, 'linkedin_preview_post', { text: 'Hi', images: [photo()] })).toMatchObject({ isError: true, text: expect.stringContaining('LINKEDIN_FILE_DIRS') });
  });

  it('has no login/logout tools in remote mode', async () => {
    const names = Object.keys(await offeredTools(await harness({ mode: 'remote' })));
    expect(names).not.toContain('linkedin_login');
    expect(names).not.toContain('linkedin_logout');
  });
});

describe('linkedin_get_profile', () => {
  it('returns the profile and remembers the member', async () => {
    const h = await harness();
    const result = await call(h, 'linkedin_get_profile');
    expect(result.isError).toBe(false);
    expect(result.data).toEqual({
      memberUrn: 'urn:li:person:abc123',
      name: 'Ada Lovelace',
      givenName: 'Ada',
      familyName: 'Lovelace',
      email: 'ada@example.com',
      emailVerified: true,
      pictureUrl: 'https://media.licdn.com/ada.jpg',
      locale: 'en_GB',
    });
    expect(h.auth.member).toEqual({ id: 'abc123', name: 'Ada Lovelace', email: 'ada@example.com', language: 'en' });
  });

  it('passes on a locale LinkedIn writes as a string, and leaves out a missing one', async () => {
    const profile = async (locale: unknown) => {
      const h = await harness();
      h.linkedin.on('/v2/userinfo', () => Response.json({ sub: 'abc123', locale }));
      return (await call(h, 'linkedin_get_profile')).data!;
    };
    expect((await profile('pl_PL')).locale).toBe('pl_PL');
    expect((await profile({ language: 'de' })).locale).toBe('de');
    expect(await profile(undefined)).toEqual({ memberUrn: 'urn:li:person:abc123' });
    expect(await profile({})).toEqual({ memberUrn: 'urn:li:person:abc123' });
  });
});

describe('errors', () => {
  it('opens the sign-in page when the user is not signed in, and gives the link while it waits', async () => {
    const auth = localAuth({ signedIn: false });
    const h = await harness({ auth });
    expect(await call(h, 'linkedin_create_post', { text: 'x' })).toEqual(failsWith(`You are not signed in to LinkedIn. ${SIGN_IN_OPEN} Once you have approved access, try again.`));
    expect(auth.logins).toBe(1);
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('signs in again when LinkedIn rejects the stored token, after forgetting it', async () => {
    const auth = new StubLocalAuth();
    auth.rejected = auth.forget;
    const h = await harness({ auth });
    h.linkedin.refuse('/', 401, 'Invalid access token');
    expect(await call(h, 'linkedin_get_profile')).toEqual(failsWith(
      `LinkedIn rejected your sign-in: it has expired or been revoked. ${SIGN_IN_OPEN} Once you have approved access, try again.`,
    ));
    expect(auth.forgotten).toEqual(['li-token']);
    expect(auth.logins).toBe(1);
  });

  it.each([403, 404, 429, 500])('keeps the stored sign-in when LinkedIn answers HTTP %i, which says nothing about the token', async (status) => {
    const auth = new StubLocalAuth();
    const rejected = vi.fn(async () => true);
    auth.rejected = rejected;
    const h = await harness({ auth });
    h.linkedin.refuse('/', status, 'No');
    expect((await call(h, 'linkedin_get_profile')).isError).toBe(true);
    expect(rejected).not.toHaveBeenCalled();
    expect(auth.logins).toBe(0);
  });

  it('only says how to sign in again when it cannot forget the rejected token', async () => {
    const auth = new StubLocalAuth();
    auth.rejected = async () => false;
    const h = await harness({ auth });
    h.linkedin.refuse('/', 401, 'Invalid access token');
    expect((await call(h, 'linkedin_get_profile')).text).toMatch(/^LinkedIn rejected the access token \(it has expired or been revoked\)\. To sign in again, run the linkedin_login/);
    auth.rejected = async () => {
      throw new Error('EACCES');
    };
    expect((await call(h, 'linkedin_get_profile')).text).toMatch(/^LinkedIn rejected the access token/);
    expect(auth.logins).toBe(0);
  });

  it("signs in anew when asked to although the stored sign-in can't be refreshed now", async () => {
    const auth = new StubLocalAuth();
    auth.status = () => Promise.reject(new TypeError('fetch failed'));
    auth.completion = Promise.resolve('Ada Lovelace');
    const h = await harness({ auth });
    expect(await call(h, 'linkedin_login')).toEqual(failsWith('Could not reach LinkedIn. Check the internet connection and try again.'));
    expect(auth.logins).toBe(0);
    expect((await call(h, 'linkedin_login', { force: true })).data).toEqual({
      alreadySignedIn: false,
      signedIn: true,
      name: 'Ada Lovelace',
      message: 'Signed in to LinkedIn as Ada Lovelace.',
    });
    expect(auth.logins).toBe(1);
  });

  it('says to replace LINKEDIN_ACCESS_TOKEN when LinkedIn rejects it, since a sign-in would not replace it', async () => {
    const auth = localAuth({ source: 'environment' });
    auth.rejected = async () => false;
    const h = await harness({ auth });
    h.linkedin.refuse('/', 401, 'Invalid access token');
    expect(await call(h, 'linkedin_get_profile')).toEqual(failsWith(`LinkedIn rejected the access token in LINKEDIN_ACCESS_TOKEN (it has expired or been revoked). ${ACCESS_TOKEN_HINT}`));
    // A forced sign-in would succeed, and the tools would go on using LINKEDIN_ACCESS_TOKEN.
    expect(await call(h, 'linkedin_login', { force: true })).toEqual(failsWith(`The connector uses the access token in LINKEDIN_ACCESS_TOKEN. ${ACCESS_TOKEN_HINT}`));
    expect((await call(h, 'linkedin_login')).data).toMatchObject({ alreadySignedIn: true });
    expect(auth.logins).toBe(0);
    // Another refusal says nothing about the token.
    const forbidden = await harness({ auth });
    forbidden.linkedin.refuse('/', 403, 'No');
    expect((await call(forbidden, 'linkedin_get_profile')).text).toMatch(/^LinkedIn denied permission for this action: No\./);
  });

  it('reports why the sign-in could not start', async () => {
    const auth = localAuth({ signedIn: false });
    auth.login = async () => {
      throw new ConfigError('LinkedIn sign-in needs your LinkedIn app credentials.');
    };
    const h = await harness({ auth });
    expect(await call(h, 'linkedin_get_profile')).toEqual(failsWith('LinkedIn sign-in needs your LinkedIn app credentials.'));
  });

  it('only says how to reconnect in remote mode', async () => {
    const auth = new StubAuth();
    auth.signedIn = false;
    const h = await harness({ auth, mode: 'remote' });
    expect(await call(h, 'linkedin_create_post', { text: 'x' })).toEqual(failsWith('You are not signed in to LinkedIn.'));
  });

  it.each([
    [401, 'local', /expired or been revoked.*linkedin_login/],
    [401, 'remote', /reconnect the LinkedIn connector/],
    [403, 'local', /denied permission for this action: Not enough permissions.* Check that your LinkedIn app has the product this feature needs.*linkedin_login/],
    [403, 'remote', /denied permission for this action: Not enough permissions.* reconnect the LinkedIn connector/],
    [422, 'local', /rejected the request \(HTTP 422\): Not enough permissions/],
    [429, 'local', /rate limit was reached\. Try again in 60 seconds\.$/],
    [503, 'local', /internal problem \(HTTP 503\)/],
  ] as const)('explains HTTP %i (%s mode)', async (status, mode, message) => {
    const h = await harness({ mode });
    h.linkedin.on('/', () => Response.json({ status, message: 'Not enough permissions to access: posts.CREATE' }, { status, headers: { 'retry-after': '60' } }));
    const result = await call(h, 'linkedin_get_profile');
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
  });
});

describe('progress', () => {
  afterEach(() => void vi.useRealTimers());

  /** Publishes, or calls the tool `name`, and returns the progress the client was told of. */
  async function steps(h: Harness, args: Record<string, unknown>, name = 'linkedin_create_post') {
    const seen: Array<[number, string | undefined]> = [];
    await h.client.callTool({ name, arguments: { text: 'Hi', ...args } }, { onprogress: ({ progress, message }) => seen.push([progress, message]) });
    return seen;
  }

  it('says how much of a video is uploaded, and what happens next', async () => {
    const h = await harness();
    h.linkedin.videoPartSize = 1024 * 1024;
    const video = dataUri('video/mp4', Buffer.concat([MP4, Buffer.alloc(2 * 1024 * 1024 - MP4.length)]));
    expect(await steps(h, { video: { source: video } })).toEqual([
      [1, 'Checking the post'],
      [2, 'Uploading the video: 0 of 2 MB'],
      [3, 'Uploading the video: 1 of 2 MB'],
      [4, 'Uploading the video: 2 of 2 MB'],
      [5, 'Waiting for LinkedIn to process the video'],
      [6, 'Publishing the post'],
    ]);
  });

  it('names other uploads', async () => {
    const document = { source: dataUri('application/pdf', PDF) };
    expect((await steps(await harness(), { images: [photo()] })).map(([, message]) => message)).toEqual(['Checking the post', 'Uploading the images', 'Publishing the post']);
    expect((await steps(await harness(), { document })).map(([, message]) => message)).toEqual(['Checking the post', 'Uploading the document', 'Publishing the post']);
  });

  it('starts before a preview loads anything, which can take as long as for the post', async () => {
    const h = await harness();
    expect(await steps(h, {}, 'linkedin_preview_post')).toEqual([[1, 'Checking the post']]);
    expect(await steps(h, { images: [photo()] }, 'linkedin_preview_post')).toEqual([[1, 'Checking the post'], [2, 'Looking at the images']]);
  });

  it('repeats a step that takes long every 10 seconds, so the client keeps waiting, and stops with the call', async () => {
    const h = await harness();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.linkedin.on('PUT /', () => void vi.advanceTimersByTime(29_999));
    expect(await steps(h, { images: [photo()] })).toEqual([
      [1, 'Checking the post'],
      [2, 'Uploading the images'],
      [3, 'Uploading the images'],
      [4, 'Uploading the images'],
      [5, 'Publishing the post'],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends with the call when part of a video fails while others are still uploading', async () => {
    const h = await harness();
    h.linkedin.videoPartSize = 16;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let finishOthers = () => {};
    const others = new Promise<void>((resolve) => (finishOthers = resolve));
    h.linkedin.on('PUT /', async ({ url }) => {
      if (url.pathname.endsWith('/0')) return new Response(null, { status: 500 });
      await others;
      return undefined;
    });
    const seen = await steps(h, { video: { source: join(files, 'clip.mp4') } });
    expect(seen.at(-1)).toEqual([2, 'Uploading the video: 0 of 1 MB']);
    finishOthers();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not sent to a client that did not ask for it', async () => {
    const h = await harness();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timers: number[] = [];
    h.linkedin.on('/', () => void timers.push(vi.getTimerCount()));
    expect((await call(h, 'linkedin_create_post', { text: 'Hi' })).isError).toBe(false);
    expect(new Set(timers)).toEqual(new Set([0]));
  });
});

describe('what is reported about a call', () => {
  it('is which tool, how it went and how long it took', async () => {
    const h = await harness();
    h.linkedin.on('/', () => delay(50, undefined));
    await call(h, 'linkedin_get_profile');
    await call(h, 'linkedin_delete_post', { post: 'nonsense' });
    expect(h.events).toEqual([
      { tool: 'linkedin_get_profile', ok: true, durationMs: expect.any(Number) },
      { tool: 'linkedin_delete_post', ok: false, durationMs: expect.any(Number), error: expect.objectContaining({ name: 'UserInputError' }) },
    ]);
    // Timers may fire a moment early.
    expect(h.events[0]!.durationMs).toBeGreaterThanOrEqual(45);
    expect(h.events[0]!.durationMs).toBeLessThan(10_000);
  });
});

describe('cancelled calls', () => {
  /** Calls the tool and cancels it when LinkedIn gets the first request `during` picks, which is then answered. */
  async function cancelDuring(name: string, args: Record<string, unknown>, during: (method: string, path: string) => boolean) {
    const h = await harness();
    const controller = new AbortController();
    h.linkedin.on('/', async ({ method, url }) => {
      if (controller.signal.aborted || !during(method, url.pathname)) return undefined;
      controller.abort();
      // Lets the cancellation reach the server before LinkedIn answers.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return undefined;
    });
    await expect(h.client.callTool({ name, arguments: args }, { signal: controller.signal })).rejects.toThrow();
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    return { h, event: h.events[0]! };
  }

  it('publishes nothing once cancelled while an image uploads', async () => {
    const args = { text: 'Hello', images: [photo()] };
    const { h, event } = await cancelDuring('linkedin_create_post', args, (method) => method === 'PUT');
    expect(h.linkedin.posts).toEqual([]);
    expect(event).toMatchObject({ tool: 'linkedin_create_post', ok: false, error: new CancelledError() });
  });

  it.each([
    ['linkedin_create_post', { text: 'Hello' }, '/rest/posts'],
    ['linkedin_create_post', { text: 'Hello', article: { url: 'https://example.com/', title: 'T', description: 'D', thumbnail: dataUri('image/png', PNG) } }, '/rest/'],
  ])('sends nothing after looking up the member when cancelled then (%s)', async (name, args, path) => {
    const { h, event } = await cancelDuring(name, args, (_method, requested) => requested === '/v2/userinfo');
    expect(h.linkedin.find('POST', path)).toEqual([]);
    expect(event.error).toEqual(new CancelledError());
  });

  it('lets a post already sent finish, and remembers it', async () => {
    const history = await newHistory();
    const signals: Array<AbortSignal | null | undefined> = [];
    const linkedin = new FakeLinkedIn();
    const h = await harness({ history, fetch: async (input, init) => {
      if (new URL(String(input)).pathname === '/rest/posts') signals.push(init?.signal);
      return linkedin.fetch(input, init);
    } });
    const controller = new AbortController();
    linkedin.on('/rest/posts', async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return undefined;
    });
    await expect(h.client.callTool({ name: 'linkedin_create_post', arguments: { text: 'Sent' } }, { signal: controller.signal })).rejects.toThrow();
    await vi.waitFor(async () => expect((await history.list()).map(({ text }) => text)).toEqual(['Sent']));
    expect(signals.map((signal) => signal?.aborted)).toEqual([false]);
  });
});
