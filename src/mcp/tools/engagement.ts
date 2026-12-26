import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import type { ReactionType } from '../../linkedin/client.js';
import { COMMENTS, PAGES } from '../../linkedin/scopes.js';
import { escapeLittleText, textWarnings } from '../../linkedin/text.js';
import { isOrganizationUrn, parseCommentId, parsePostReference, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { withNotes } from '../approval.js';
import { given, limitedText, publishedWarnings, shownLiterally } from '../inputs.js';
import { publishing } from '../publishing.js';
import type { Call, Toolkit } from '../toolkit.js';

/** The reactions as LinkedIn's UI names them, which the tool takes, and as its API does. */
const REACTIONS = {
  like: 'LIKE',
  celebrate: 'PRAISE',
  support: 'APPRECIATION',
  love: 'EMPATHY',
  insightful: 'INTEREST',
  funny: 'ENTERTAINMENT',
} as const satisfies Record<string, ReactionType>;

/** The most characters LinkedIn allows in a comment. */
const MAX_COMMENT_CHARACTERS = 1250;

/** Comments and reactions, which need the Community Management API. */
export function registerEngagementTools(toolkit: Toolkit): void {
  const { organizations, memberEngagement, settingName, tool, actorUrn, actorName, actingAs, withOrganization } = toolkit;

  if (!memberEngagement && !organizations) return;

  /**
   * The post to act on, who acts (the member, or the Page given as `organization`; `as` is their name), and `act`, which
   * runs the action (e.g. "comment on") for them. The sign-in has the action's scope, so a 403 is the post refusing it.
   * `comments` is why the action can't be done to a comment, whose link is then refused; without it, the post it is on is meant.
   */
  const engage = async ({ connect }: Call, { post, organization }: { post: string; organization?: string }, action: string, comments?: string) => {
    if (!organization && !memberEngagement) {
      throw new UserInputError(
        `Commenting and reacting as yourself needs ${settingName(COMMENTS)} turned on for this connector (Community Management API). Pass "organization" to act as a Page instead.`,
      );
    }
    const target = comments === undefined ? parsePostReference(post) : parseWholePost(post, comments);
    const { client, session } = await connect(organization ? PAGES : COMMENTS);
    const actor = await actorUrn(client, session, organization);
    const act = <T>(operation: () => Promise<T>) =>
      actingAs(
        actor,
        operation,
        (detail) =>
          `LinkedIn didn't let you ${action} ${target}: ${detail} Check on linkedin.com that you can see the post and ${action} it. ` +
          "Your sign-in has the permission for this, so signing in again won't help.",
      );
    return { client, target, actor, as: actorName(actor, session), act };
  };

  tool(
    'linkedin_comment_on_post',
    {
      title: 'Comment on a LinkedIn post',
      description: 'Adds a comment to a LinkedIn post, publicly and immediately.',
      inputSchema: withOrganization({
        post: z.string().describe('Post URN or URL.'),
        text: limitedText(MAX_COMMENT_CHARACTERS, 'comment').describe(`Comment text, max ${MAX_COMMENT_CHARACTERS} characters. Plain text only (no Markdown); @mentions can't tag anyone.`),
      }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        commentId: z.string().optional(),
        actor: z.string(),
        warnings: publishedWarnings('they can edit the comment on linkedin.com, or linkedin_delete_comment can delete it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      approval: 'Only call this after the user has approved the exact comment text.',
    },
    async (args, call) => {
      const { client, target, actor, as, act } = await engage(call, args, 'comment on', "The connector can't reply to comments.");
      await call.approve(withNotes(`Comment on this LinkedIn post now, as ${as}?\n${postUrl(target)}\n\n${args.text}`, textWarnings(args.text, 'comment')));
      const commentId = await act(() =>
        publishing(
          () => client.createComment(target, actor, escapeLittleText(args.text)),
          (reason) => `${reason} The comment may have been posted anyway: look for it on ${postUrl(target)} before trying again, so it is not posted twice.`,
        ),
      );
      return { postUrn: target, url: postUrl(target), actor, commentId, ...shownLiterally(args.text, 'comment') };
    },
  );

  tool(
    'linkedin_react_to_post',
    {
      title: 'React to a LinkedIn post',
      description: 'Adds a reaction (like, celebrate, support, love, insightful or funny) to a LinkedIn post, publicly and immediately.',
      inputSchema: withOrganization({
        post: z.string().describe('Post URN or URL.'),
        reaction: z.enum(Object.keys(REACTIONS) as Array<keyof typeof REACTIONS>).default('like').describe('Reaction type.'),
      }),
      outputSchema: z.object({ postUrn: z.string(), url: z.string(), reaction: z.string(), actor: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this after the user has asked for or approved this reaction to this post.',
    },
    async (args, call) => {
      const { client, target, actor, as, act } = await engage(call, args, 'react to', "The connector can't react to comments.");
      await call.approve(`React to this LinkedIn post with "${args.reaction}" now, as ${as}?\n${postUrl(target)}`);
      await act(() => client.createReaction(target, actor, REACTIONS[args.reaction]));
      return { postUrn: target, url: postUrl(target), reaction: args.reaction, actor };
    },
  );

  tool(
    'linkedin_delete_comment',
    {
      title: 'Delete a LinkedIn comment',
      description: 'Permanently deletes a comment the signed-in member (or their Page) made on a LinkedIn post.',
      inputSchema: withOrganization({
        post: z.string().optional().describe('URN or URL of the post the comment is on. Not needed with a link to the comment, which names the post too.'),
        comment: z.string().describe('The commentId linkedin_comment_on_post returned, or a link to the comment.'),
      }),
      outputSchema: z.object({ deleted: z.boolean(), postUrn: z.string(), url: z.string(), commentId: z.string(), actor: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Confirm with the user first.',
    },
    async (args, call) => {
      const commentId = parseCommentId(args.comment);
      const post = given(args.post) ?? args.comment;
      if (post.trim() === commentId) {
        throw new UserInputError(
          `Comment ${commentId} can be on any post. Pass the URN or URL of the post it is on as post, or a link to the comment as comment.`,
        );
      }
      const { client, target, actor, as, act } = await engage(call, { ...args, post }, 'delete a comment on');
      await call.approve(`Delete comment ${commentId} by ${as} on this LinkedIn post for good?\n${postUrl(target)}`);
      await act(() => client.deleteComment(target, commentId, isOrganizationUrn(actor) ? actor : undefined));
      return { deleted: true, postUrn: target, url: postUrl(target), commentId, actor };
    },
  );

  tool(
    'linkedin_remove_reaction',
    {
      title: 'Remove a LinkedIn reaction',
      description: "Takes back the signed-in member's (or their Page's) reaction to a LinkedIn post.",
      inputSchema: withOrganization({ post: z.string().describe('Post URN or URL.') }),
      outputSchema: z.object({ removed: z.boolean(), postUrn: z.string(), url: z.string(), actor: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this when the user asks for it.',
    },
    async (args, call) => {
      const { client, target, actor, as, act } = await engage(call, args, 'remove a reaction from', "The connector can't take back reactions to comments.");
      await call.approve(`Take back the reaction by ${as} to this LinkedIn post?\n${postUrl(target)}`);
      await act(() => client.deleteReaction(target, actor));
      return { removed: true, postUrn: target, url: postUrl(target), actor };
    },
  );
}
