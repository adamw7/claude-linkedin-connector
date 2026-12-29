import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import type { ReactionType } from '../../linkedin/client.js';
import { COMMENTS, PAGES } from '../../linkedin/scopes.js';
import { escapeLittleText, textWarnings } from '../../linkedin/text.js';
import { type CommentThread, commentUrl, isOrganizationUrn, parseComment, parseCommentId, parseCommentThread, parsePostReference, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { withNotes } from '../approval.js';
import { describeChanges } from '../changes.js';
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

/** The number of one of the user's own comments, and the post it is on, from the two ways to say which one is meant. */
function whichComment(args: { post?: string; comment: string }): { commentId: string; post: string } {
  const commentId = parseCommentId(args.comment);
  const post = given(args.post) ?? args.comment;
  if (post.trim() === commentId) {
    throw new UserInputError(`Comment ${commentId} can be on any post. Pass the URN or URL of the post it is on as post, or a link to the comment as comment.`);
  }
  return { commentId, post };
}

/** Refuses a comment that is on another post than the one given as `post`; `purpose` is what it was named for. */
function checkSamePost(post: string, comment: CommentThread, purpose: string): void {
  const named = parsePostReference(post);
  const kind = (urn: string) => urn.slice(0, urn.lastIndexOf(':'));
  // Only of the same kind can two URNs be told to be of different posts: a post and its activity have numbers of their own.
  if (kind(named) === kind(comment.thread) && named !== comment.thread) {
    throw new UserInputError(`The comment to ${purpose} is on another post than ${postUrl(named)}: ${commentUrl(comment)}. Check with the user which one they mean.`);
  }
}

/** The address of a comment that was named with `comment`, which may be a link to it; else that of the post it is on. */
const ownUrl = (comment: string, postUrn: string): string => (/^https?:/i.test(comment.trim()) ? comment.trim() : postUrl(postUrn));

/** Comments and reactions, which need the Community Management API. */
export function registerEngagementTools(toolkit: Toolkit): void {
  const { organizations, memberEngagement, history, settingName, tool, actorUrn, actorName, actingAs, withOrganization, remember } = toolkit;

  if (!memberEngagement && !organizations) return;

  /** The two ways to say which of the user's own comments is meant. */
  const ownComment = {
    post: z.string().optional().describe('URN or URL of the post the comment is on. Not needed with a link to the comment, which names the post too.'),
    comment: z.string().describe(
      `The commentId linkedin_comment_on_post returned${history ? ', or linkedin_list_comments, which finds those from earlier conversations' : ''}, or a link to the comment.`,
    ),
  };

  /** Which comment it was, in the result. */
  const ownCommentResult = { postUrn: z.string(), url: z.string(), commentId: z.string(), actor: z.string() };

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
    return { client, target, actor, as: await actorName(client, actor, session), act };
  };

  /** What a reaction is to: a post, or a comment on it. */
  const reactedTo = {
    post: z.string().describe('Post URN or URL.'),
    comment: z.string().optional().describe(
      'For a reaction to this comment, or reply, on the post instead of to the post itself: a link to it ("Copy link to comment" in its menu on linkedin.com), or its commentId (urn:li:comment:(…)). ' +
        "Pass a link as post too, unless you have the post's own.",
    ),
  };
  /** The comment the reaction is to, if it is to one; `purpose` is what is done about it. */
  const reactedComment = (args: { post: string; comment?: string }, purpose: string): CommentThread | undefined => {
    const named = given(args.comment);
    if (named === undefined) return undefined;
    const comment = parseComment(named, purpose);
    checkSamePost(args.post, comment, purpose);
    return comment;
  };
  /** Which post or comment it was, in the result. */
  const reactionResult = { postUrn: z.string(), url: z.string(), commentId: z.string().optional(), actor: z.string() };

  /** What a comment says, as far as the connector knows: LinkedIn doesn't let apps read it, so once replaced or deleted nobody could restore it. */
  const rememberedText = async (id: string) => (await remember((history) => history.comments()))?.find((comment) => comment.id === id)?.text;

  tool(
    'linkedin_comment_on_post',
    {
      title: 'Comment on a LinkedIn post',
      description: 'Adds a comment to a LinkedIn post, or a reply to a comment on it, publicly and immediately.',
      inputSchema: withOrganization({
        post: z.string().describe('Post URN or URL.'),
        replyTo: z.string().optional().describe(
          'Reply to this comment instead of commenting on the post itself: a link to the comment ("Copy link to comment" in its menu on linkedin.com), or the commentId this tool returned for it. ' +
            'Pass a link as post too, unless you have the post\'s own. LinkedIn has one level of replies: a reply to a reply goes under the comment that one answers.',
        ),
        text: limitedText(MAX_COMMENT_CHARACTERS, 'comment').describe(`Comment text, max ${MAX_COMMENT_CHARACTERS} characters. Plain text only (no Markdown); @mentions can't tag anyone.`),
      }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        commentId: z.string().optional(),
        repliedTo: z.string().optional().describe('The comment the reply is under.'),
        actor: z.string(),
        warnings: publishedWarnings('linkedin_edit_comment can change it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      approval: 'Only call this after the user has approved the exact comment text.',
    },
    async (args, call) => {
      const replyTo = given(args.replyTo);
      const parent = replyTo === undefined ? undefined : parseCommentThread(replyTo);
      if (parent) checkSamePost(args.post, parent, 'reply to');
      const { client, target, actor, as, act } = await engage(
        call,
        args,
        parent ? 'reply to a comment on' : 'comment on',
        parent ? undefined : 'To reply to that comment, pass its link as replyTo too.',
      );
      const where = parent ? commentUrl(parent) : postUrl(target);
      const question = parent ? 'Reply to this comment on LinkedIn now' : 'Comment on this LinkedIn post now';
      await call.approve(withNotes(`${question}, as ${as}?\n${where}\n\n${args.text}`, textWarnings(args.text, 'comment')));
      const commentId = await act(() =>
        publishing(
          () => client.createComment(target, actor, escapeLittleText(args.text), parent?.urn),
          (reason) => `${reason} The ${parent ? 'reply' : 'comment'} may have been posted anyway: look for it on ${where} before trying again, so it is not posted twice.`,
        ),
      );
      if (commentId !== undefined) {
        await remember((history) => {
          const url = commentId.startsWith('urn:') ? commentUrl(parseCommentThread(commentId)) : postUrl(target);
          return history.commented({ id: parseCommentId(commentId), postUrn: target, url, actor, text: args.text });
        });
      }
      return { postUrn: target, url: postUrl(target), actor, commentId, repliedTo: parent?.urn, ...shownLiterally(args.text, 'comment') };
    },
  );

  tool(
    'linkedin_edit_comment',
    {
      title: 'Edit a LinkedIn comment',
      description: 'Replaces the text of a comment or reply the signed-in member (or their Page) made on a LinkedIn post.',
      inputSchema: withOrganization({
        ...ownComment,
        text: limitedText(MAX_COMMENT_CHARACTERS, 'comment').describe(`The complete new text, max ${MAX_COMMENT_CHARACTERS} characters. Plain text only (no Markdown); @mentions can't tag anyone.`),
      }),
      outputSchema: z.object({
        updated: z.boolean(),
        ...ownCommentResult,
        previousText: z.string().optional().describe('What it said before, as last published or edited from this computer: another edit can restore it.'),
        warnings: publishedWarnings('another edit can fix it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this after the user has approved the new text.',
    },
    async (args, call) => {
      const { commentId, post } = whichComment(args);
      const { client, target, actor, as, act } = await engage(call, { ...args, post }, 'edit a comment on');
      const previousText = await rememberedText(commentId);
      const question = `Replace the text of comment ${commentId} by ${as} on this LinkedIn post now?\n${postUrl(target)}\n\n${describeChanges(previousText, args.text)}${args.text}`;
      await call.approve(withNotes(question, textWarnings(args.text, 'comment')));
      await act(() => client.updateCommentText(target, commentId, escapeLittleText(args.text), isOrganizationUrn(actor) ? actor : undefined));
      await remember((history) => history.commentEdited({ id: commentId, postUrn: target, url: ownUrl(args.comment, target), actor, text: args.text }));
      return { updated: true, postUrn: target, url: postUrl(target), commentId, actor, previousText, ...shownLiterally(args.text, 'comment') };
    },
  );

  tool(
    'linkedin_react_to_post',
    {
      title: 'React to a LinkedIn post',
      description: 'Adds a reaction (like, celebrate, support, love, insightful or funny) to a LinkedIn post, or to a comment on it, publicly and immediately.',
      inputSchema: withOrganization({
        ...reactedTo,
        reaction: z.enum(Object.keys(REACTIONS) as Array<keyof typeof REACTIONS>).default('like').describe('Reaction type.'),
      }),
      outputSchema: z.object({ ...reactionResult, reaction: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this after the user has asked for or approved this reaction to this post or comment.',
    },
    async (args, call) => {
      const comment = reactedComment(args, 'react to');
      const { client, target, actor, as, act } = await engage(
        call,
        args,
        comment ? 'react to a comment on' : 'react to',
        comment ? undefined : 'To react to that comment, pass its link as comment too.',
      );
      const url = comment ? commentUrl(comment) : postUrl(target);
      await call.approve(`React to this ${comment ? 'comment on LinkedIn' : 'LinkedIn post'} with "${args.reaction}" now, as ${as}?\n${url}`);
      await act(() => client.createReaction(comment?.urn ?? target, actor, REACTIONS[args.reaction]));
      return { postUrn: target, url, commentId: comment?.urn, reaction: args.reaction, actor };
    },
  );

  tool(
    'linkedin_delete_comment',
    {
      title: 'Delete a LinkedIn comment',
      description: 'Permanently deletes a comment the signed-in member (or their Page) made on a LinkedIn post.',
      inputSchema: withOrganization(ownComment),
      outputSchema: z.object({
        deleted: z.boolean(),
        ...ownCommentResult,
        text: z.string().optional().describe('What it said, if it was published or edited from this computer, in case the user wants it back.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Confirm with the user first.',
    },
    async (args, call) => {
      const { commentId, post } = whichComment(args);
      const { client, target, actor, as, act } = await engage(call, { ...args, post }, 'delete a comment on');
      const text = await rememberedText(commentId);
      await call.approve(`Delete comment ${commentId} by ${as} on this LinkedIn post for good?\n${postUrl(target)}${text === undefined ? '' : `\n\n${text}`}`);
      await act(() => client.deleteComment(target, commentId, isOrganizationUrn(actor) ? actor : undefined));
      await remember((history) => history.commentDeleted({ id: commentId, postUrn: target, url: ownUrl(args.comment, target), actor }));
      return { deleted: true, postUrn: target, url: postUrl(target), commentId, actor, text };
    },
  );

  tool(
    'linkedin_remove_reaction',
    {
      title: 'Remove a LinkedIn reaction',
      description: "Takes back the signed-in member's (or their Page's) reaction to a LinkedIn post, or to a comment on it.",
      inputSchema: withOrganization(reactedTo),
      outputSchema: z.object({ removed: z.boolean(), ...reactionResult }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this when the user asks for it.',
    },
    async (args, call) => {
      const comment = reactedComment(args, 'take back a reaction to');
      const { client, target, actor, as, act } = await engage(
        call,
        args,
        comment ? 'remove a reaction from a comment on' : 'remove a reaction from',
        comment ? undefined : 'To take back the reaction to that comment, pass its link as comment too.',
      );
      const url = comment ? commentUrl(comment) : postUrl(target);
      await call.approve(`Take back the reaction by ${as} to this ${comment ? 'comment on LinkedIn' : 'LinkedIn post'}?\n${url}`);
      await act(() => client.deleteReaction(comment?.urn ?? target, actor));
      return { removed: true, postUrn: target, url, commentId: comment?.urn, actor };
    },
  );
}
