import { McpServer } from '@modelcontextprotocol/server';
import { COMMENTS, LIST_PAGES, PAGES, PROFILE_STATISTICS, READ_PAGES, STATISTICS } from '../linkedin/scopes.js';
import { NAME, VERSION } from '../version.js';
import type { Mode } from './errors.js';
import { type ConnectorOptions, localFolders } from './options.js';
import { registerPrompts } from './prompts.js';
import { createToolkit } from './toolkit.js';
import { registerCompanyTools } from './tools/companies.js';
import { registerConnectionTools } from './tools/connections.js';
import { registerDraftTools } from './tools/drafts.js';
import { registerEngagementTools } from './tools/engagement.js';
import { registerFollowerTools } from './tools/followers.js';
import { registerCommentListTool } from './tools/list-comments.js';
import { registerPageTools } from './tools/pages.js';
import { registerPageReadingTools } from './tools/page-posts.js';
import { registerPostListTool } from './tools/list-posts.js';
import { registerPostTools } from './tools/posts.js';
import { registerProfileTools } from './tools/profile.js';
import { registerSignInTools } from './tools/sign-in.js';
import { registerStatisticsTools } from './tools/statistics.js';
import { registerUploadTools } from './tools/upload-link.js';
import { mentionOff } from './turned-off.js';

export type { ConnectorOptions, ToolCallEvent } from './options.js';

function instructions(mode: Mode, scopes: string[], engagement: boolean, reading: string, history: boolean, folders: string | undefined, askApproval: boolean, update: string | undefined, drafts: boolean, uploads: boolean): string {
  return [
    "Tools for the user's own LinkedIn account: read their profile and their exported list of connections, publish posts (text, a link, images, a document, a video, a poll or a repost), and edit or delete them" +
      (engagement ? ', and comment on posts, react to posts and comments, reply to comments, change or take that back, or turn the comments on a post of theirs off or on.' : '.') +
      reading,
    // Near the start: Claude Code cuts instructions off after 4,096 characters, and before version 2.1.296 after 2,048.
    ...mentionOff(scopes),
    askApproval
      ? "Publishing is public and immediate, so the connector has the user approve everything it publishes, edits or deletes: when you call the tool, it shows them exactly what will happen or, in an app that can't show that, does nothing and tells you what to ask them. " +
        "Don't ask for their approval in the chat first, as they would have to give it twice: once they have asked for something and it is clear what exactly, call the tool. If they only want a draft, or to go over the text, do that in the chat and publish nothing yet."
      : 'Publishing is public and immediate. Show the user the exact text (and any media) and get their explicit approval before publishing, editing, commenting on, reacting to or deleting anything.',
    "LinkedIn's API can't schedule posts or save drafts. If the user wants a post to go out later, tell them so before they approve it, and offer " +
      (drafts ? 'to keep it on this computer with linkedin_save_draft, for them to publish when they come back for it, or ' : '') +
      "the final text to paste into LinkedIn's own post editor, where the clock icon schedules it.",
    askApproval
      ? 'Check a post with linkedin_preview_post before you publish it, unless it is only text without links or company tags. Tell the user about its link preview card, the companies it tags and any warnings; fix what you can, and if a warning remains, let them decide before you go on. ' +
        "If it returns a confirmation, the app can't show the connector's question: show the user the exact post, and pass the confirmation on to linkedin_create_post only once they have approved it."
      : 'Before asking for approval of a post, check it with linkedin_preview_post and tell the user about its link preview card, the companies it tags and any warnings.',
    'Write post text as plain text: LinkedIn does not render Markdown. Use line breaks for structure and a few #hashtags at most.',
    ...(history
      ? ["LinkedIn doesn't let apps read the user's posts. To edit or delete a post from an earlier conversation, find it with linkedin_list_posts, which remembers the posts published from this computer and finds others in LinkedIn's data export, if the user saved it."]
      : []),
    `If linkedin_create_post times out, the post may have been published anyway: ${history ? 'check linkedin_list_posts, and if it is among the unconfirmed ones there, ask the user to look on LinkedIn' : 'ask the user to look on LinkedIn'} before trying again, so it isn't published twice.`,
    // An image attached to the chat reaches Claude as a picture, not as bytes it could pass on as a data: URI.
    "Images, documents and videos the user attached to the chat can't be passed to these tools: only their contents reach you, not the file. " +
      (folders !== undefined
        ? `Ask the user to save the file in one of the folders local files may come from (${folders}) and pass its name or path.`
        : uploads
          ? 'Give the user a page to upload it on with linkedin_get_upload_link, or ask for a link to the file itself.'
          : 'Ask the user for a link to the file itself.'),
    mode === 'local'
      ? "When the user isn't signed in, LinkedIn tools open the sign-in page in their browser, wait for it and then go on. If a tool says the user just signed in, call it again; if it gives a sign-in link instead, show the link and retry once they say they approved access."
      : 'If a tool says the LinkedIn authorization expired, ask the user to reconnect the connector in Claude.',
    ...(update === undefined ? [] : [`${update} Tell the user once, after you have done what they asked for with these tools; don't update it unless they ask you to.`]),
  ].join('\n');
}

/** Says what of the user's Pages can be read, if anything. */
const readingOf = (scopes: string[]): string =>
  scopes.includes(READ_PAGES.scope) ? ' They also read the posts of LinkedIn Pages the user administers, what people comment on them, and how they react.' : '';

/** Says whether there is how many follow the user. */
const followersOf = (scopes: string[]): string => (scopes.includes(PROFILE_STATISTICS.scope) ? ' They also say how many people follow the user, and how many of them are new.' : '');

/** Says whose posts there are statistics of, if any, and the followers of which Pages. */
function statisticsOf(scopes: string[]): string {
  const [own, pages] = [scopes.includes(STATISTICS.scope), scopes.includes(LIST_PAGES.scope)];
  if (own) return ` They also say how the user's own posts did${pages ? ', and those of LinkedIn Pages they are super admin of, and how many follow and visit those Pages' : ''}.`;
  return pages ? ' They also say how the posts of LinkedIn Pages the user is super admin of did, and how many follow and visit those Pages.' : '';
}

/** Builds the MCP server exposing the LinkedIn tools. */
export function createConnectorServer(options: ConnectorOptions): McpServer {
  const { mode, history } = options;
  const engagement = options.scopes.includes(COMMENTS.scope) || options.scopes.includes(PAGES.scope);
  const server = new McpServer(
    { name: NAME, title: 'LinkedIn', version: VERSION },
    { instructions: instructions(mode, options.scopes, engagement, statisticsOf(options.scopes) + followersOf(options.scopes) + readingOf(options.scopes), history !== undefined, localFolders(options), options.askApproval !== false, options.updateNotice?.(), options.drafts !== undefined, options.uploadPage !== undefined) },
  );
  const toolkit = createToolkit(server, options);
  registerProfileTools(toolkit);
  registerConnectionTools(toolkit);
  registerPostTools(toolkit);
  registerUploadTools(toolkit);
  registerDraftTools(toolkit);
  registerPostListTool(toolkit);
  registerCommentListTool(toolkit);
  registerCompanyTools(toolkit);
  registerStatisticsTools(toolkit);
  registerFollowerTools(toolkit);
  registerEngagementTools(toolkit);
  registerPageTools(toolkit);
  registerPageReadingTools(toolkit);
  registerSignInTools(toolkit);
  registerPrompts(server, toolkit);
  return server;
}
