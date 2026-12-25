import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import type { ReactionType } from '../../linkedin/client.js';
import { COMMENTS, PAGES } from '../../linkedin/scopes.js';
import { escapeLittleText } from '../../linkedin/text.js';
import { parsePostReference, postUrl } from '../../linkedin/urn.js';
import { limitedText, publishedWarnings, shownLiterally } from '../inputs.js';
import { publishing } from '../publishing.js';
import type { Connect, Toolkit } from '../toolkit.js';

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
  const { organizations, memberEngagement, settingName, tool, actorUrn, actingAs, withOrganization } = toolkit;

  if (!memberEngagement && !organizations) return;

  /**
   * The post to act on, who acts (the member, or the Page given as `organization`), and `act`, which runs the
   * action (e.g. "comment on") for them. The sign-in has the action's scope, so a 403 is the post refusing it.
   */
  const engage = async (connect: Connect, { post, organization }: { post: string; organization?: string }, action: string) => {
    if (!organization && !memberEngagement) {
      throw new UserInputError(
        `Commenting and reacting as yourself needs ${settingName(COMMENTS)} turned on for this connector (Community Management API). Pass "organization" to act as a Page instead.`,
      );
    }
    const target = parsePostReference(post);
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
    return { client, target, actor, act };
  };

  tool(
    'linkedin_comment_on_post',
    {
      title: 'Comment on a LinkedIn post',
      description:
        'Adds a comment to a LinkedIn post, publicly and immediately. Only call this after the user has approved the exact comment text.',
      inputSchema: withOrganization({
        post: z.string().describe('Post URN or URL.'),
        text: limitedText(MAX_COMMENT_CHARACTERS, 'comment').describe(`Comment text, max ${MAX_COMMENT_CHARACTERS} characters. Plain text only (no Markdown); @mentions can't tag anyone.`),
      }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        commentId: z.string().optional(),
        actor: z.string(),
        warnings: publishedWarnings('they can edit the comment on linkedin.com.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, connect) => {
      const { client, target, actor, act } = await engage(connect, args, 'comment on');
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
      description: 'Adds a reaction (like, celebrate, support, love, insightful or funny) to a LinkedIn post.',
      inputSchema: withOrganization({
        post: z.string().describe('Post URN or URL.'),
        reaction: z.enum(Object.keys(REACTIONS) as Array<keyof typeof REACTIONS>).default('like').describe('Reaction type.'),
      }),
      outputSchema: z.object({ postUrn: z.string(), url: z.string(), reaction: z.string(), actor: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, connect) => {
      const { client, target, actor, act } = await engage(connect, args, 'react to');
      await act(() => client.createReaction(target, actor, REACTIONS[args.reaction]));
      return { postUrn: target, url: postUrl(target), reaction: args.reaction, actor };
    },
  );
}
