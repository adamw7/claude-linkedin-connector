import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Drafts } from '../../src/auth/drafts.js';
import { advise, noted, withAdvice } from '../../src/mcp/advice.js';
import { COMMENTS_CSV } from '../helpers/comments.js';
import { CONNECTIONS_CSV } from '../helpers/connections.js';
import { ALL_SCOPES, ARCHIVE, call, COMMENT_SCOPES, folderWith, harness, LIST_PAGES_SCOPES, newHistory, notesOn, offeredTools, PROFILE_STATISTICS_SCOPES, READ_PAGES_SCOPES, STATISTICS_SCOPES, web, withWebAndFiles } from '../helpers/connector.js';
import { tempDir } from '../helpers/files.js';
import { SHARES_CSV } from '../helpers/shares.js';
import { zipArchive } from '../helpers/zip.js';

withWebAndFiles();

const MARKDOWN = 'Out **now**';
const DAMAGED = 'Complete_LinkedInDataExport_11-01-2026.zip';
const damaged = (files: Record<string, string>) => zipArchive(files).subarray(0, 40);

describe('advice on a result', () => {
  const schema = z.object({
    plain: z.string(),
    list: advise(z.array(z.string()).optional(), 'About the list.'),
    flag: advise(z.boolean().optional(), 'About the flag.'),
    count: advise(z.number().optional(), 'About the count.'),
    nested: z.object({ deep: advise(z.string().optional(), 'About the deep one.') }).optional(),
    items: z.array(advise(z.object({ name: z.string().optional() }), 'About those without a name.', ({ name }) => name === undefined)).optional(),
  });

  it('comes first, and only for what is there', () => {
    const all = { plain: 'x', list: ['y'], flag: true, count: 0, nested: { deep: '' }, items: [{ name: 'Ada' }, {}] };
    expect(Object.entries(noted(schema, all))).toEqual([
      ['notes', { list: 'About the list.', flag: 'About the flag.', count: 'About the count.', deep: 'About the deep one.', items: 'About those without a name.' }],
      ...Object.entries(all),
    ]);
    for (const none of [{ plain: 'x' }, { plain: 'x', list: [], flag: false, count: undefined, nested: {}, items: [{ name: 'Ada' }] }]) expect(noted(schema, none)).toBe(none);
  });

  it('is declared only where there can be some, as apps may refuse other fields', () => {
    expect(Object.keys(withAdvice(schema).shape)).toEqual(['notes', 'plain', 'list', 'flag', 'count', 'nested', 'items']);
    const without = z.object({ plain: z.string(), items: z.array(z.object({ name: z.string().optional() })) });
    expect(withAdvice(without)).toBe(without);
  });

  // Claude Code gives Claude neither of these, nor the text that comes with a result.
  it('is in the result itself, not in what describes it', async () => {
    const h = await harness({ scopes: [...new Set([...ALL_SCOPES, ...STATISTICS_SCOPES, ...PROFILE_STATISTICS_SCOPES, ...LIST_PAGES_SCOPES, ...READ_PAGES_SCOPES])], history: await newHistory(), drafts: new Drafts(join(await tempDir('drafts'), 'drafts.json')), askApproval: true });
    const descriptions = JSON.stringify(Object.values(await offeredTools(h)).map(({ outputSchema }) => outputSchema));
    expect(descriptions).not.toMatch(/\b(tell|ask|have) the user\b/i);
    const { structuredContent, content } = await h.client.callTool({ name: 'linkedin_auth_status', arguments: {} });
    expect(structuredContent).not.toHaveProperty('notes');
    const off = await (await harness()).client.callTool({ name: 'linkedin_auth_status', arguments: {} });
    expect(off.structuredContent).toMatchObject({ notes: { turnedOff: 'Tell the user only of what they asked for.' } });
    expect(JSON.parse((content as Array<{ text: string }>)[0]!.text)).toEqual(structuredContent);
  });
});

describe('what Claude is told to do about', () => {
  it('a newer version', async () => {
    const h = await harness({ scopes: [], updateNotice: () => 'Version 9 is out.' });
    expect((await notesOn(h, 'linkedin_auth_status'))!.update).toBe('Tell the user how to get the newer version.');
  });

  it('a post it previews', async () => {
    const h = await harness({ askApproval: true });
    const text = `${'A long story. '.repeat(30)}@[Acme](urn:li:organization:5)`;
    expect(await notesOn(h, 'linkedin_preview_post', { text, repost: 'urn:li:share:1' })).toEqual({
      opening: 'This is about all that readers see before they choose "…more". Suggest a better one if it doesn\'t make them want to.',
      repostOf: "The connector can't read the post it reposts: give the user the URL to check.",
      companyTags: "Have the user confirm that each name is exactly its Page's, and that the ID is right.",
      confirmation: 'Once the user has approved this post, pass this to linkedin_create_post, with the same arguments.',
    });
    const without = await harness();
    expect(await notesOn(without, 'linkedin_preview_post', { text: MARKDOWN })).toEqual({ warnings: 'Fix what you can, and tell the user of the rest before they approve.' });
    expect(await notesOn(without, 'linkedin_preview_post', { text: 'Hi' })).toBeUndefined();
  });

  it('a post, and the draft it was', async () => {
    const drafts = new Drafts(join(await tempDir('drafts'), 'drafts.json'));
    const h = await harness({ drafts });
    const saved = async (text: string) => (await call(h, 'linkedin_save_draft', { text })).data!.draft as string;
    const warnings = 'Tell the user, unless they know; linkedin_edit_post can change the text.';
    expect(await notesOn(h, 'linkedin_create_post', { text: MARKDOWN, draft: await saved('Another') })).toEqual({
      warnings,
      post: 'The draft that was deleted said something else than the post. If it was the wrong one, save it again with linkedin_save_draft.',
    });
    expect(await notesOn(h, 'linkedin_create_post', { text: 'Out now', draft: 'gone' })).toEqual({ problem: 'The post is published, but its draft is still there: tell the user, or it may go out twice.' });
    expect(await notesOn(h, 'linkedin_create_post', { text: 'Out now', draft: await saved('Out now') })).toBeUndefined();
    const linked = (path: string) => notesOn(h, 'linkedin_create_post', { text: 'Out now', article: { url: `${web.url}${path}`, title: 'Engines' } });
    expect(await linked('/bare')).toEqual({ linkPreview: 'The card of the link came out without an image. Tell the user, unless they know.' });
    expect(await linked('/article')).toBeUndefined();
    expect(await notesOn(h, 'linkedin_edit_post', { post: 'urn:li:share:1', text: MARKDOWN })).toEqual({ warnings: 'Tell the user, unless they know; another edit can fix it.' });
    expect(await notesOn(h, 'linkedin_save_draft', { text: MARKDOWN, draft: await saved('Before') })).toEqual({
      warnings: 'Fix it now, or tell the user.',
      previous: 'This is what the draft was before. If its day, images or anything else got lost by mistake, save it again with that.',
    });
  });

  it('posts it lists', async () => {
    const h = await harness({ history: await newHistory(), localFileDirs: [await folderWith({ [DAMAGED]: damaged({ 'Shares.csv': SHARES_CSV }), [ARCHIVE]: zipArchive({ 'Shares.csv': SHARES_CSV }) })] });
    h.linkedin.on('POST /rest/posts', () => Response.json({ message: 'Gateway Timeout' }, { status: 504 }));
    await call(h, 'linkedin_create_post', { text: 'Launch day' });
    expect(await notesOn(h, 'linkedin_list_posts')).toEqual({
      fromExport: 'Posts with this are only in the export, so they may have changed on linkedin.com since: before editing one, have the user check there that it still says this.',
      unconfirmed: 'These may or may not be on LinkedIn, as it never answered. Have the user look for them there before publishing one again.',
      unreadableExports: "These newer files look like an export but couldn't be read. Tell the user if a post they look for is missing.",
    });
  });

  it('comments it lists and makes', async () => {
    const h = await harness({ scopes: COMMENT_SCOPES, history: await newHistory(), localFileDirs: [await folderWith({ [DAMAGED]: damaged({ 'Comments.csv': COMMENTS_CSV }), [ARCHIVE]: zipArchive({ 'Comments.csv': COMMENTS_CSV }) })] });
    const fromExport = 'Comments with this are only in the export, so they may have changed on linkedin.com since: have the user check before editing one.';
    const unreadableExports = "These newer files look like an export but couldn't be read. Tell the user if a comment they look for is missing.";
    expect(await notesOn(h, 'linkedin_list_comments')).toEqual({ comments: 'To edit or delete one without a commentId, have the user copy the link to it on LinkedIn.', fromExport, unreadableExports });
    // The newest has one.
    expect(await notesOn(h, 'linkedin_list_comments', { limit: 1 })).toEqual({ fromExport, unreadableExports });
    expect(await notesOn(h, 'linkedin_comment_on_post', { post: 'urn:li:activity:1', replyTo: 'urn:li:comment:(urn:li:activity:1,2)', text: MARKDOWN })).toEqual({
      repliedTo: 'For another reply under the same comment, pass this as replyTo.',
      warnings: 'Tell the user, unless they know; linkedin_edit_comment can change it.',
    });
    expect(await notesOn(h, 'linkedin_edit_comment', { post: 'urn:li:activity:1', comment: '1', text: MARKDOWN })).toEqual({ warnings: 'Tell the user, unless they know; another edit can fix it.' });
  });

  it('connections', async () => {
    const exported = zipArchive({ 'Connections.csv': `${CONNECTIONS_CSV}\nNo,Date,,,Acme,,` });
    const folder = await folderWith({ 'Connections.csv': 'Date,Amount', [DAMAGED]: exported.subarray(0, exported.length - 10), [ARCHIVE]: exported });
    const h = await harness({ localFileDirs: [folder] });
    expect(await notesOn(h, 'linkedin_read_connections', { connectedAfter: '2020-01-01' })).toEqual({
      damagedFiles: 'These newer exports are damaged, so an older one was read. Tell the user, who can download them from LinkedIn again.',
      skippedFiles: "These newer files couldn't be read as an export. Tell the user if one of them may be their newest.",
      undated: 'So many were left out because the file has no date for them. Tell the user, as some may belong to the period.',
    });
    const csv = 'First Name,Last Name,Company\nAda,Lovelace,Goldman Sachs';
    expect(await notesOn(h, 'linkedin_read_connections', { csv, company: 'Goldmann Sachs' })).toEqual({
      didYouMean: 'Nobody matches what was searched, but the file has these names, which are nearly the same. Ask the user whether they meant one before saying that they know nobody.',
    });
    expect(await notesOn(h, 'linkedin_read_connections', { csv })).toBeUndefined();
  });

  it('the exported profile', async () => {
    const files = { 'Profile.csv': 'First Name,Last Name\nAda,Lovelace', 'Projects.csv': 'Projekt' };
    const h = await harness({ localFileDirs: [await folderWith({ [DAMAGED]: damaged(files), [ARCHIVE]: zipArchive(files) })] });
    expect(await notesOn(h, 'linkedin_read_exported_profile')).toEqual({
      unreadableSections: "The connector couldn't make out the files of these sections. Tell the user.",
      unreadableExports: "These newer files look like an export but couldn't be read, so an older one was: tell the user that the profile may have changed since.",
    });
  });

  it('Pages and their posts', async () => {
    const h = await harness({ scopes: [...LIST_PAGES_SCOPES, ...READ_PAGES_SCOPES] });
    Object.assign(h.linkedin, { pageRoles: [['5', 'ADMINISTRATOR']], pageNames: { 5: 'Acme' } });
    expect(await notesOn(h, 'linkedin_list_pages')).toBeUndefined();
    h.linkedin.pageNames = {};
    expect(await notesOn(h, 'linkedin_list_pages')).toEqual({ pages: "LinkedIn doesn't tell the name of those without one: have the user open the url to see which Page it is." });
    const posts = (commentary: string) => {
      h.linkedin.pagePosts = { 5: [{ id: 'urn:li:share:1', commentary, visibility: 'PUBLIC' }] };
      return notesOn(h, 'linkedin_list_page_posts', { organization: '5' });
    };
    expect(await posts('By @[Ada](urn:li:person:x)')).toEqual({
      tagsMembers: "Posts with this tag people, who are only named in the text here. The connector can't tag them, so an edit takes their tags away: tell the user before you edit one.",
    });
    expect(await posts('By @[Acme](urn:li:organization:5)')).toBeUndefined();
  });

  it('numbers', async () => {
    const h = await harness({ scopes: [...STATISTICS_SCOPES, ...PROFILE_STATISTICS_SCOPES, ...LIST_PAGES_SCOPES] });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    expect(await notesOn(h, 'linkedin_get_post_statistics', { metrics: ['reactions', 'clicks'] })).toEqual({ missing: 'There are no numbers of these. Tell the user why; if it is worth trying again, ask for these only.' });
    expect(await notesOn(h, 'linkedin_get_post_statistics', { metrics: ['reactions'] })).toBeUndefined();
    expect(await notesOn(h, 'linkedin_get_followers')).toEqual({ gained: 'As far as LinkedIn has counted: the last days may be missing.' });
    const ofPage = (name: string, args: object = {}) => notesOn(h, name, { organization: '5', ...args });
    expect(await ofPage('linkedin_get_page_followers')).toBeUndefined();
    expect(await ofPage('linkedin_get_page_followers', { audience: ['companySize'] })).toEqual({
      audience: 'Only the largest groups are given, so these can add up to fewer followers than there are.',
    });
    expect(await ofPage('linkedin_get_page_visits')).toBeUndefined();
    expect(await ofPage('linkedin_get_page_visits', { daily: true })).toEqual({ visitors: "Some come on several days: don't add the days up, which would count them more than once." });
  });
});
