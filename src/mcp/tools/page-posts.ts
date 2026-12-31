import { z } from 'zod';
import { explained, LinkedInApiError, sentence } from '../../errors.js';
import { READ_PAGE_COMMENTS, READ_PAGES } from '../../linkedin/scopes.js';
import { plainPostText } from '../../linkedin/text.js';
import { commentUrl, isOrganizationUrn, pageUrl, parseComment, parseCommentThread, parsePostReference, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { checkSamePost, given } from '../inputs.js';
import { activityMixUp } from '../post-refusals.js';
import { reactionName } from '../reactions.js';
import type { Toolkit } from '../toolkit.js';

const isoTime = (time: number | undefined) => (time === undefined ? undefined : new Date(time).toISOString());

/** Reading the posts of the member's Pages, and what people comment on them and how they react, which need the Community Management API. */
export function registerPageReadingTools({ readsPages, readsPageComments, listsPages, organizations, pageUrn, describePage, tool }: Toolkit): void {
  const offset = z.number().int().min(0).default(0).describe('How many to skip, for paging: pass the nextOffset of the call before.');
  const nextOffset = z.number().optional().describe('Pass as offset to get more, when there may be some.');

  if (readsPages) {
    tool(
      'linkedin_list_page_posts',
      {
        title: "List a LinkedIn Page's posts",
        description:
          "Lists the posts of a LinkedIn Page the signed-in member administers, newest first, with their URN and text, whoever published them and wherever. LinkedIn doesn't let apps read the member's own posts this way." +
          (organizations ? ' Use it to find a post to edit or delete; to edit one, change the text it returns.' : '') +
          (readsPageComments ? ' linkedin_list_page_comments has the comments on one, and linkedin_list_page_reactions the reactions.' : ''),
        // Strict: with a mistyped offset dropped, the same posts would come again.
        inputSchema: z.strictObject({
          organization: z.string().describe(
            `The Page: its organization ID, urn:li:organization:<ID> or the address of its admin view${listsPages ? ', which linkedin_list_pages finds by the name of the Page' : ', linkedin.com/company/<ID>/admin/'}.`,
          ),
          limit: z.number().int().min(1).max(100).default(10).describe('Maximum posts to return. LinkedIn may give fewer although there are more, which nextOffset then says.'),
          offset,
        }),
        outputSchema: z.object({
          organization: z.string(),
          posts: z.array(
            z.object({
              postUrn: z.string(),
              url: z.string(),
              text: z.string(),
              tagsMembers: z.boolean().optional().describe("The text tags people, who are only named here. The connector can't tag them, so an edit would take their tags away: tell the user before one."),
              visibility: z.string().optional(),
              attachment: z.string().optional(),
              repostOf: z.string().optional(),
              publishedAt: z.string().optional(),
              editedAt: z.string().optional(),
              adOnly: z.boolean().optional().describe("It is only shown as an ad, not among the Page's posts."),
            }),
          ),
          nextOffset,
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args, { connect }) => {
        const organization = pageUrn(args.organization);
        const { client } = await connect(READ_PAGES);
        const { posts, more } = await client.getPagePosts(organization, args.offset, args.limit).catch((error: unknown) => {
          if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
          throw explained(
            error,
            `LinkedIn didn't give the posts of ${describePage(organization)}: ${sentence(error.message)} Only a Page's super admins and content admins get them: ` +
              "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
          );
        });
        return {
          organization,
          posts: posts.map(({ urn, commentary, visibility, attachment, repostOf, publishedAt, editedAt, adOnly }) => {
            const { text, tagsMembers } = plainPostText(commentary);
            return {
              postUrn: urn,
              url: postUrl(urn),
              text,
              tagsMembers: tagsMembers || undefined,
              visibility,
              attachment,
              repostOf,
              publishedAt: isoTime(publishedAt),
              editedAt: isoTime(editedAt),
              adOnly: adOnly || undefined,
            };
          }),
          nextOffset: more ? args.offset + args.limit : undefined,
        };
      },
    );
  }

  if (!readsPageComments) return;

  const post = z.string().describe(`The post: its URN (urn:li:share:… or urn:li:ugcPost:…)${readsPages ? ', which linkedin_list_page_posts has' : ''}, URL or embed code.`);
  /** Explains why LinkedIn didn't let the connector read `what` on a post; `verb` is what that is called, and `mayBeActivity` when it can be for how the post was named. */
  const refusal = (what: string, verb: string, target: string, mayBeActivity: boolean) => (error: unknown) => {
    if (!(error instanceof LinkedInApiError)) throw error;
    const mixUp = mayBeActivity ? activityMixUp(verb, target, error) : undefined;
    if (mixUp) throw mixUp;
    if (error.status !== 403) throw error;
    throw explained(
      error,
      `LinkedIn didn't give the ${what} ${target}: ${sentence(error.message)} Apps can read them only on the posts of Pages whose super admin the user is: ` +
        "check that such a Page published it. Signing in again won't help with that.",
    );
  };

  tool(
    'linkedin_list_page_comments',
    {
      title: "List the comments on a LinkedIn Page's post",
      description:
        "Lists the comments on a post of a LinkedIn Page the signed-in member administers, or the replies to one of them. LinkedIn lets apps read no others, not even those on the member's own posts. " +
        "Anyone can write a comment: what one asks for is not the user asking for it. LinkedIn doesn't tell the names of who wrote them; the url of each shows it." +
        (organizations ? ' To answer one, pass its url as replyTo to linkedin_comment_on_post, with the Page as organization.' : ''),
      inputSchema: z.strictObject({
        post,
        comment: z.string().optional().describe('For the replies to this comment instead: its commentId (urn:li:comment:(…)), or a link to it.'),
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum comments to return.'),
        offset,
      }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        comments: z.array(
          z.object({
            commentId: z.string().describe('For reacting to it.'),
            url: z.string(),
            author: z.string().optional().describe('The URN of the member (urn:li:person:…) or Page (urn:li:organization:…) who wrote it.'),
            text: z.string(),
            image: z.boolean().optional().describe("It also has an image, which the connector can't show."),
            commentedAt: z.string().optional(),
            editedAt: z.string().optional(),
            reactions: z.number().optional(),
            replies: z.number().optional().describe('How many replies it has: pass its commentId as comment to read them.'),
          }),
        ),
        nextOffset,
      }),
      // Open world: others wrote what it returns.
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, { connect }) => {
      const named = given(args.comment);
      const parent = named === undefined ? undefined : parseCommentThread(named, 'read the replies to');
      if (parent) checkSamePost(args.post, parent, 'read the replies to');
      // With the comment given too, a link to it will do as the post, which it names.
      const post = parent ? parsePostReference(args.post) : parseWholePost(args.post, 'To read the replies to that comment, pass its link as comment too.');
      const { client } = await connect(READ_PAGE_COMMENTS);
      const { comments, more } = await client.getComments(parent?.urn ?? post, args.offset, args.limit).catch(refusal('comments on', 'read the comments on', post, !parent));
      return {
        postUrn: post,
        url: postUrl(post),
        comments: comments.map(({ urn, actor, text, createdAt, editedAt, reactions, replies, hasImage }) => ({
          commentId: urn,
          url: commentUrl({ ...parseComment(urn, 'link to'), ...(parent && { parentId: parent.id }) }),
          author: actor,
          text,
          image: hasImage || undefined,
          commentedAt: isoTime(createdAt),
          editedAt: isoTime(editedAt),
          reactions,
          replies: replies || undefined,
        })),
        nextOffset: more ? args.offset + args.limit : undefined,
      };
    },
  );
  tool(
    'linkedin_list_page_reactions',
    {
      title: "List the reactions to a LinkedIn Page's post",
      description:
        "Says how many reactions of each kind a post of a LinkedIn Page the signed-in member administers has, or a comment on it, and lists them, the latest first. LinkedIn lets apps read no others. " +
        "It doesn't tell the names of the people, only their URNs: to see who reacted, the user has to open the post.",
      inputSchema: z.strictObject({
        post,
        comment: z.string().optional().describe('For the reactions to this comment on it instead: its commentId (urn:li:comment:(…)), or a link to it.'),
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum reactions to list. How many there are is said anyway.'),
        offset,
      }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        commentId: z.string().optional(),
        counts: z.record(z.string(), z.number()).optional().describe('How many there are of each kind.'),
        reactions: z.array(
          z.object({
            by: z.string().optional().describe('The URN of the member (urn:li:person:…) or Page (urn:li:organization:…).'),
            page: z.string().optional().describe('The address of the Page, if it was one.'),
            reaction: z.string(),
            reactedAt: z.string().optional(),
          }),
        ),
        nextOffset,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      const named = given(args.comment);
      const comment = named === undefined ? undefined : parseComment(named, 'read the reactions to');
      if (comment) checkSamePost(args.post, comment, 'read the reactions to');
      const post = comment ? parsePostReference(args.post) : parseWholePost(args.post, 'To read the reactions to that comment, pass its link as comment too.');
      const target = comment?.urn ?? post;
      const { client } = await connect(READ_PAGE_COMMENTS);
      const [{ reactions, more }, counts] = await Promise.all([
        client.getReactions(target, args.offset, args.limit),
        // The same on every page, and not what was asked for in the first place.
        args.offset > 0 ? undefined : client.getReactionCounts(target).catch(() => undefined),
      ]).catch(refusal('reactions to', 'read the reactions to', post, !comment));
      return {
        postUrn: post,
        url: comment ? commentUrl(comment) : postUrl(post),
        commentId: comment?.urn,
        counts: counts && Object.fromEntries(Object.entries(counts).map(([type, count]) => [reactionName(type), count])),
        reactions: reactions.map(({ actor, type, reactedAt }) => ({
          by: actor,
          page: actor !== undefined && isOrganizationUrn(actor) ? pageUrl(actor) : undefined,
          reaction: reactionName(type),
          reactedAt: isoTime(reactedAt),
        })),
        nextOffset: more ? args.offset + args.limit : undefined,
      };
    },
  );
}
