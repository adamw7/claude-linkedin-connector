import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import type { ReactionType } from '../../linkedin/client.js';
import { COMMENTS, PAGES } from '../../linkedin/scopes.js';
import { escapeLittleText, textIssues } from '../../linkedin/text.js';
import { type CommentThread, commentUrl, findComment, isOrganizationUrn, parseComment, parseCommentId, parseCommentThread, parsePostReference, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { withNotes } from '../approval.js';
import { describeChanges } from '../changes.js';
import { checkSamePost, given, limitedText, publishedWarnings, shownLiterally } from '../inputs.js';
import { publishing } from '../publishing.js';
import type { Call, Toolkit } from '../toolkit.js';
import type { Reaction, Wording } from '../wording/index.js';

/** The reactions as LinkedIn's UI names them, which the tool takes, and as its API does. */
const REACTIONS = {
  like: 'LIKE',
  celebrate: 'PRAISE',
  support: 'APPRECIATION',
  love: 'EMPATHY',
  insightful: 'INTEREST',
  funny: 'ENTERTAINMENT',
} as const satisfies Record<Reaction, ReactionType>;

/** The most characters LinkedIn allows in a comment. */
const MAX_COMMENT_CHARACTERS = 1250;

/** The number of one of the user's own comments, and the post it is on, from the two ways to say which one is meant; `purpose` is what for. */
function whichComment(args: { post?: string; comment: string }, purpose: string): { commentId: string; post: string } {
  const commentId = parseCommentId(args.comment);
  const named = given(args.post);
  const comment = findComment(args.comment);
  // The user would be asked about a comment on the one post, by the number of one on the other.
  if (named !== undefined && comment) checkSamePost(named, comment, purpose);
  const post = named ?? args.comment;
  if (post.trim() === commentId) {
    throw new UserInputError(`Comment ${commentId} can be on any post. Pass the URN or URL of the post it is on as post, or a link to the comment as comment.`);
  }
  return { commentId, post };
}

/** The address of a comment that was named with `comment`, which may be a link to it; else that of the post it is on. */
const ownUrl = (comment: string, postUrn: string): string => (/^https?:/i.test(comment.trim()) ? comment.trim() : postUrl(postUrn));

/** Comments and reactions, which need the Community Management API. */
export function registerEngagementTools(toolkit: Toolkit): void {
  const { organizations, memberEngagement, history, settingName, tool, actorUrn, actorName, actingAs, wordsFor, withOrganization, remember } = toolkit;

  if (!memberEngagement && !organizations) return;

  /** `question` with what LinkedIn would show differently than meant in `text`. */
  const withIssues = (words: Wording, question: string, text: string) => withNotes(words, question, textIssues(text, 'comment').map((issue) => words.issues[issue]));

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
   * The post to act on, who acts (the member, or the Page given as `organization`; `as` is their name), the `words` to ask the user with, and `act`, which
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
    const words = wordsFor(session);
    return { client, target, actor, words, as: await actorName(words, client, actor, session), act };
  };

  /** What a reaction is to: a post, or a comment on it. */
  const reactedTo = {
    post: z.string().describe('Post URN or URL.'),
    comment: z.string().optional().describe(
      'For a reaction to this comment, or reply, on the post instead of to the post itself: a link to it ("Copy link to comment" in its menu on linkedin.com), or its commentId (urn:li:comment:(…)). ' +
        "Pass a link as post too, unless you have the post's own.",
    ),
  };
  /**
   * Like {@link engage}, for a reaction, with what it is to: the comment, if one is given, or else the post. `purpose` is what is done
   * ("react to"), for messages; `action` and `toThat` are the same for {@link engage} and before "that comment", if they differ.
   */
  const reacting = async (call: Call, args: { post: string; comment?: string; organization?: string }, purpose: string, action = purpose, toThat = purpose) => {
    const named = given(args.comment);
    const comment = named === undefined ? undefined : parseComment(named, purpose);
    if (comment) checkSamePost(args.post, comment, purpose);
    const { client, target, actor, words, as, act } = await engage(call, args, comment ? `${action} a comment on` : action, comment ? undefined : `To ${toThat} that comment, pass its link as comment too.`);
    const result = { postUrn: target, url: comment ? commentUrl(comment) : postUrl(target), commentId: comment?.urn, actor };
    return { client, words, as, act, result, urn: comment?.urn ?? target, what: comment ? ('comment' as const) : ('post' as const) };
  };
  /** Which post or comment it was, in the result. */
  const reactionResult = { postUrn: z.string(), url: z.string(), commentId: z.string().optional(), actor: z.string() };

  /** What a comment says, as far as the connector knows: LinkedIn doesn't let apps read it, so once replaced or deleted nobody could restore it. */
  const rememberedText = async (id: string) => (await remember((history) => history.comments()))?.find((comment) => comment.id === id)?.text;

  /**
   * The comment that a reply to `comment` goes under. If that is a reply itself, its commentId doesn't say which comment it answers,
   * unlike a link to it, but the address remembered of one that was made here does.
   */
  const threadOf = async (comment: CommentThread): Promise<CommentThread> =>
    (await remember(async (history) => {
      const known = (await history.comments()).find(({ id }) => id === comment.id);
      return known && parseCommentThread(known.url, 'reply to');
    })) ?? comment;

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
        repliedTo: z.string().optional().describe('The comment the reply is under: for another reply there, pass this as replyTo.'),
        actor: z.string(),
        warnings: publishedWarnings('linkedin_edit_comment can change it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      approval: 'Only call this after the user has approved the exact comment text.',
    },
    async (args, call) => {
      const replyTo = given(args.replyTo);
      const parent = replyTo === undefined ? undefined : await threadOf(parseCommentThread(replyTo, 'reply to'));
      if (parent) checkSamePost(args.post, parent, 'reply to');
      const { client, target, actor, words, as, act } = await engage(
        call,
        args,
        parent ? 'reply to a comment on' : 'comment on',
        parent ? undefined : 'To reply to that comment, pass its link as replyTo too.',
      );
      const where = parent ? commentUrl(parent) : postUrl(target);
      await call.approve(words, withIssues(words, `${parent ? words.reply(as) : words.comment(as)}\n${where}\n\n${args.text}`, args.text));
      const commentId = await act(() =>
        publishing(
          () => client.createComment(target, actor, escapeLittleText(args.text), parent?.urn),
          (reason) => `${reason} The ${parent ? 'reply' : 'comment'} may have been posted anyway: look for it on ${where} before trying again, so it is not posted twice.`,
        ),
      );
      if (commentId !== undefined) {
        await remember((history) => {
          const url = commentId.startsWith('urn:') ? commentUrl({ ...parseComment(commentId, 'link to'), ...(parent && { parentId: parent.id }) }) : postUrl(target);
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
      const { commentId, post } = whichComment(args, 'edit');
      const { client, target, actor, words, as, act } = await engage(call, { ...args, post }, 'edit a comment on');
      const previousText = await rememberedText(commentId);
      const question = `${words.editComment(commentId, as)}\n${postUrl(target)}\n\n${describeChanges(words, previousText, args.text)}${args.text}`;
      await call.approve(words, withIssues(words, question, args.text));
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
      const { client, words, as, act, result, urn, what } = await reacting(call, args, 'react to');
      await call.approve(words, `${words.react(what, args.reaction, as)}\n${result.url}`);
      await act(() => client.createReaction(urn, result.actor, REACTIONS[args.reaction]));
      return { ...result, reaction: args.reaction };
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
      const { commentId, post } = whichComment(args, 'delete');
      const { client, target, actor, words, as, act } = await engage(call, { ...args, post }, 'delete a comment on');
      const text = await rememberedText(commentId);
      await call.approve(words, `${words.deleteComment(commentId, as)}\n${postUrl(target)}${text === undefined ? '' : `\n\n${text}`}`);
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
      const { client, words, as, act, result, urn, what } = await reacting(call, args, 'take back a reaction to', 'remove a reaction from', 'take back the reaction to');
      await call.approve(words, `${words.takeBackReaction(what, as)}\n${result.url}`);
      await act(() => client.deleteReaction(urn, result.actor));
      return { removed: true, ...result };
    },
  );
}
