import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { explained, LinkedInApiError, sentence } from '../../errors.js';
import type { LinkedInClient } from '../../linkedin/client.js';
import { megabytes, sizeOf } from '../../linkedin/media.js';
import { PAGES } from '../../linkedin/scopes.js';
import { companyTags, escapePostText, opening, textIssues } from '../../linkedin/text.js';
import { isOrganizationUrn, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { advise } from '../advice.js';
import { withNotes } from '../approval.js';
import { attachedContent, ATTACHMENTS, createAttachments, hasLink } from '../attachments.js';
import { describeChanges } from '../changes.js';
import { describeError } from '../errors.js';
import { characters, given, limitedText, MAX_POST_CHARACTERS, nonEmpty, publishedWarnings, shownLiterally } from '../inputs.js';
import { picturesOf } from '../pictures.js';
import { postInput, tagging } from '../post-input.js';
import { describeAttachment, descriptions } from '../post-question.js';
import { activityMixUp, duplicateOf, explainRefusal } from '../post-refusals.js';
import { mayBePublished, publishing } from '../publishing.js';
import { type Call, OPENS_LINKS, type Toolkit } from '../toolkit.js';
import type { Wording } from '../wording/index.js';

/**
 * Stop waiting for uploads to finish processing this long after the post was asked for, and publish anyway.
 * MCP clients often give up on a tool call after 60 seconds (the SDK's default) while the post can still go out,
 * so waiting longer can make a published post look failed, and Claude may publish it again.
 */
const PROCESSING_DEADLINE_MS = 45_000;

/** Previewing, publishing, editing and deleting posts. */
export function registerPostTools(toolkit: Toolkit): void {
  const { mode, history, drafts, askApproval, organizations, memberEngagement, pageEngagement, now, mediaSources, settingName, tool, actorUrn, actorName, actingAs, wordsFor, remember } = toolkit;
  /** What LinkedIn would show differently than meant, for the user. */
  const issuesOf = (words: Wording, text: string) => textIssues(text, 'post').map((issue) => words.issues[issue]);
  const { preparePost, uploadAttachment } = createAttachments(toolkit);
  /** The preview takes a draft's ID too, so that Claude can pass the same arguments on. */
  const inputOf = ({ brief }: { brief: boolean }) => {
    const post = postInput(toolkit, { brief });
    const draft = z.string().optional();
    return drafts ? post.extend({ draft: brief ? draft : draft.describe('The ID of the draft from linkedin_list_drafts that this publishes, which is then deleted.') }) : post;
  };

  /** Deletes the draft with this ID, of which `post` was published. That is on LinkedIn whatever happens here, so a failure is only told. */
  const deleteDraft = async (id: string, post: object) => {
    try {
      const deleted = await drafts!.delete(id);
      return { deleted: true, ...(!isDeepStrictEqual(deleted.post, post) && { day: deleted.day, post: deleted.post }) };
    } catch (error) {
      return { deleted: false, problem: describeError(error, mode) };
    }
  };

  tool(
    'linkedin_preview_post',
    {
      title: 'Preview a LinkedIn post',
      description:
        'Checks a post without publishing it or signing in: loads its images, document or video, builds the link preview card of an article, shows you its images, so that you can describe them in altText, and warns about text LinkedIn would show literally, such as Markdown. ' +
        'Takes the same arguments as linkedin_create_post, which describes them. ' +
        (askApproval
          ? 'Call it before linkedin_create_post, unless the post is only text without links or company tags, and tell the user about the preview card and any warnings.'
          : 'Call it before asking the user to approve a post, and tell them about the preview card and any warnings.'),
      inputSchema: inputOf({ brief: true }),
      outputSchema: z.object({
        characters: z.number().describe(`Length of the text; LinkedIn allows ${MAX_POST_CHARACTERS}.`),
        opening: advise(
          z.string().optional().describe('About what readers see of a longer text before they choose "…more".'),
          'This is about all that readers see before they choose "…more". Suggest a better one if it doesn\'t make them want to.',
        ),
        visibility: z.string(),
        allowReposts: z.boolean().optional().describe('Only when others will not be able to repost it.'),
        attachment: z.enum(ATTACHMENTS),
        images: z.number().optional().describe('Number of images, all checked.'),
        document: z.object({ title: z.string() }).optional(),
        video: z.object({ megabytes: z.number(), title: z.string().optional(), captions: z.boolean(), thumbnail: z.boolean() }).optional(),
        poll: z.object({ question: z.string(), options: z.array(z.string()), days: z.number() }).optional(),
        repostOf: advise(z.object({ postUrn: z.string(), url: z.string() }).optional(), "The connector can't read the post it reposts: give the user the URL to check."),
        companyTags: advise(z.array(z.object({ name: z.string(), organization: z.string() })).optional(), "Have the user confirm that each name is exactly its Page's, and that the ID is right."),
        linkPreview: z.object({
          url: z.string(),
          title: z.string(),
          description: z.string().optional(),
          thumbnail: z.boolean(),
          imageUrl: z.string().optional().describe("The page's own preview image, when the card uses it."),
        }).optional().describe('The card LinkedIn will show for an article.'),
        warnings: advise(z.array(z.string()).describe('What would come out differently than meant.'), 'Fix what you can, and tell the user of the rest before they approve.'),
        ...(askApproval && {
          confirmation: advise(z.string().optional(), 'Once the user has approved this post, pass this to linkedin_create_post, with the same arguments.'),
        }),
      }),
      annotations: OPENS_LINKS,
    },
    async (args, call) => {
      call.report('Checking the post');
      const post = await preparePost(args, call);
      const { attachment, images, document, video, poll, repostOf, article, warnings } = post;
      const confirmation = await call.confirmation('linkedin_create_post', args, () => attachedContent(post));
      const tags = companyTags(args.text);
      if (images) call.show(await picturesOf(images.map(({ media }) => media), mode === 'remote', call, now));
      return {
        characters: characters(args.text),
        opening: opening(args.text),
        visibility: args.visibility,
        allowReposts: args.allowReposts ? undefined : false,
        attachment,
        images: images?.length,
        document: document && { title: document.title },
        video: video && {
          megabytes: megabytes(sizeOf(video.media)),
          title: video.title,
          captions: video.captions !== undefined,
          thumbnail: video.thumbnail !== undefined,
        },
        poll,
        repostOf: repostOf ? { postUrn: repostOf, url: postUrl(repostOf) } : undefined,
        companyTags: nonEmpty(tags),
        linkPreview: article && {
          url: article.url,
          title: article.title,
          description: article.description,
          thumbnail: article.thumbnail !== undefined,
          imageUrl: article.pageImageUrl,
        },
        warnings,
        ...(confirmation !== undefined && { confirmation }),
      };
    },
  );

  tool(
    'linkedin_create_post',
    {
      title: 'Publish a LinkedIn post',
      description:
        'Publishes a post to LinkedIn immediately, as the signed-in member' +
        (organizations ? ' or a LinkedIn Page they administer' : '') +
        `. It can't be scheduled${drafts ? ': linkedin_save_draft keeps it for later' : ' or saved as a draft'}. ` +
        "Optionally attach ONE of: a link preview (article), images, a document, a video, a poll, or another post to repost. Returns the post URN and URL. " +
        `Give each file (source, thumbnail or captions) as ${mediaSources}. ` +
        `Check it with linkedin_preview_post first${askApproval ? ', unless it is only text without links or company tags' : ''}.`,
      inputSchema: inputOf({ brief: false }),
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        author: z.string(),
        visibility: z.string(),
        attachment: z.enum(ATTACHMENTS),
        linkPreview: advise(
          z.object({ title: z.string(), description: z.string().optional(), thumbnail: z.boolean() }).optional().describe('The preview card published with an article.'),
          'The card of the link came out without an image. Tell the user, unless they know.',
          (card) => card?.thumbnail === false,
        ),
        warnings: publishedWarnings('linkedin_edit_post can change the text.'),
        ...(drafts && {
          draft: z.object({
            deleted: z.boolean(),
            problem: advise(z.string().optional(), 'The post is published, but its draft is still there: tell the user, or it may go out twice.'),
            day: z.string().optional(),
            post: advise(
              z.record(z.string(), z.unknown()).optional().describe('What it was, if not the same.'),
              'The draft that was deleted said something else than the post. If it was the wrong one, save it again with linkedin_save_draft.',
            ),
          }).optional(),
        }),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      approval: 'Only call this after the user has approved the exact text and attachments.',
    },
    async ({ draft, ...args }: z.output<ReturnType<typeof inputOf>> & { draft?: string }, call) => {
      const { connect, report } = call;
      // From the start, like the client's timeout: loading and uploading the media take time too.
      const deadline = now() + PROCESSING_DEADLINE_MS;
      report('Checking the post');
      const post = await preparePost(args, call);
      const { client, session } = await connect(args.organization ? PAGES : undefined);
      const author = await actorUrn(client, session, args.organization);
      const { attachment } = post;
      const words = wordsFor(session);
      const audience = `${args.visibility === 'PUBLIC' ? words.anyoneSees : words.connectionsSee}${args.allowReposts ? '' : ` ${words.noReposts}`}`;
      const extra = describeAttachment(words, post);
      // What is attached comes before the text, which could otherwise bury it, or end in words that pass for it.
      const question = `${words.publish(await actorName(words, client, author, session))} ${audience}${extra && `\n\n${extra}`}\n\n${args.text}`;
      const notes = [...issuesOf(words, args.text), ...(attachment === 'none' && hasLink(args.text) ? [words.noCard] : []), ...descriptions(words, post)];
      await call.approve(words, withNotes(words, question, notes), () => attachedContent(post));
      const details = { author, text: args.text, visibility: args.visibility, attachment };
      const { postUrn, linkPreview } = await actingAs(author, async () => {
        const { content, stillProcessing, linkPreview } = await uploadAttachment(post, client, author, deadline, report);
        report('Publishing the post');
        const where = isOrganizationUrn(author) ? "the Page's posts" : 'your recent activity';
        // Noted before it is sent, so that it isn't lost if LinkedIn doesn't answer, or Claude is closed before it does.
        const attempt = await remember((history) => history.attempt(details));
        const urn = await publishing(
          () =>
            client.createPost({
              author,
              commentary: escapePostText(args.text),
              visibility: args.visibility,
              content,
              reshareContext: post.repostOf ? { parent: post.repostOf } : undefined,
              isReshareDisabledByAuthor: !args.allowReposts,
            }),
          (reason) => `${reason} The post may have been published anyway: look for it among ${where} on LinkedIn before trying again, so it is not published twice.`,
        ).catch(async (error: unknown) => {
          if (attempt !== undefined && !mayBePublished(error)) {
            const existing = duplicateOf(error)?.existing;
            // Editing and deleting need the post's own URN, not its activity's.
            const known = existing !== undefined && !existing.startsWith('urn:li:activity:');
            await remember((history) => (known ? history.duplicate(attempt, { postUrn: existing, url: postUrl(existing) }) : history.refused(attempt)));
          }
          throw explainRefusal(error, { repostOf: post.repostOf, stillProcessing, session, organization: args.organization });
        });
        return { postUrn: urn, linkPreview };
      });
      const url = postUrl(postUrn);
      await remember((history) => history.add({ postUrn, url, ...details }));
      const published = given(draft);
      return {
        postUrn,
        url,
        author,
        visibility: args.visibility,
        attachment,
        linkPreview,
        ...shownLiterally(args.text, 'post'),
        ...(published !== undefined && { draft: await deleteDraft(published, args) }),
      };
    },
  );

  /**
   * Runs an operation on an authored post, explaining why LinkedIn may reject it: the common activity-URN mix-up, or,
   * for a 403 when the sign-in has the scope for the member's posts, that the post isn't theirs. The generic 403
   * message suggests signing in again, which won't fix that. `question` asks the user whether to go ahead, given what the post says as
   * far as the connector knows. That is returned too: LinkedIn doesn't let apps read it, so once replaced or forgotten here nobody
   * could restore it.
   */
  const onOwnPost = async (
    { connect, approve }: Call,
    post: string,
    verb: 'edit' | 'delete',
    question: (words: Wording, url: string, text: string | undefined) => string,
    operation: (client: LinkedInClient, urn: string) => Promise<void>,
  ) => {
    const urn = parseWholePost(post, `The connector can't ${verb} comments this way${memberEngagement || pageEngagement ? `; linkedin_${verb}_comment ${verb}s the user's own` : ''}.`);
    const { client, session } = await connect();
    const text = await remember((history) => history.textOf(urn));
    const words = wordsFor(session);
    await approve(words, question(words, postUrl(urn), text));
    try {
      await operation(client, urn);
    } catch (error) {
      if (!(error instanceof LinkedInApiError)) throw error;
      const mixUp = activityMixUp(verb, urn, error, ' (as returned by linkedin_create_post)');
      if (mixUp) throw mixUp;
      if (error.status === 404) {
        throw explained(error, `LinkedIn can't find ${urn}: ${sentence(error.message)} It may have been deleted already: open ${postUrl(urn)} to check.`);
      }
      if (error.status === 403 && session.scopes.includes('w_member_social')) {
        const page = session.scopes.includes(PAGES.scope)
          ? ' If a Page published it, you need to be a super admin or content admin of the Page.'
          : ` To ${verb} a Page's posts, ${settingName(PAGES)} must be turned on for this connector before you sign in.`;
        throw explained(
          error,
          `LinkedIn didn't let you ${verb} ${urn}: ${sentence(error.message)} Only its author can ${verb} a post: check that you published it. ` +
            `Signing in again won't help with that.${page}`,
        );
      }
      throw error;
    }
    return { urn, text };
  };

  const ownPostField = z.string().describe("Post URN (urn:li:share:… or urn:li:ugcPost:…), post URL, or the post's embed code.");
  const findPost = history
    ? 'Accepts the post URN returned by linkedin_create_post or linkedin_list_posts (which finds posts from earlier conversations), or the post URL.'
    : 'Accepts the post URN returned by linkedin_create_post or the post URL.';

  tool(
    'linkedin_edit_post',
    {
      title: 'Edit a LinkedIn post',
      description: `Replaces the text of a post the signed-in member (or their Page) authored. LinkedIn only lets the text change: for another visibility or attachment, the post has to be deleted and published again, which loses its comments and reactions. ${findPost}`,
      // Strict, like the tools that publish: a visibility or attachment passed here would be dropped silently.
      inputSchema: z.strictObject({
        post: ownPostField,
        text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(`The complete new post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown). Keep the company tags the post has, or the edit removes them. ${tagging(toolkit)}`),
      }),
      outputSchema: z.object({
        updated: z.boolean(),
        postUrn: z.string(),
        url: z.string(),
        previousText: z.string().optional().describe(
          'What the post said before, as last published or edited from this computer, in case the user wants it back: another edit can restore it.',
        ),
        warnings: publishedWarnings('another edit can fix it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Only call this after the user has approved the new text.',
    },
    async (args, call) => {
      const question = (words: Wording, url: string, before: string | undefined) =>
        withNotes(words, `${words.editPost}\n${url}\n\n${describeChanges(words, before, args.text)}${args.text}`, issuesOf(words, args.text));
      const { urn, text: previousText } = await onOwnPost(call, args.post, 'edit', question, (client, urn) => client.updatePostText(urn, escapePostText(args.text)));
      await remember((history) => history.edited(urn, args.text));
      return { updated: true, postUrn: urn, url: postUrl(urn), previousText, ...shownLiterally(args.text, 'post') };
    },
  );

  tool(
    'linkedin_delete_post',
    {
      title: 'Delete a LinkedIn post',
      description: `Permanently deletes a post the signed-in member (or their Page) authored. ${findPost}`,
      // Strict: with something like a dry run dropped, the post would really be deleted.
      inputSchema: z.strictObject({ post: ownPostField }),
      outputSchema: z.object({
        deleted: z.boolean(),
        postUrn: z.string(),
        text: z.string().optional().describe('What the post said, if it was published from this computer, in case the user wants it back.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      approval: 'Confirm with the user first.',
    },
    async (args, call) => {
      const question = (words: Wording, url: string, text = '') => `${words.deletePost}\n${url}${text && `\n\n${text}`}`;
      const { urn, text } = await onOwnPost(call, args.post, 'delete', question, (client, urn) => client.deletePost(urn));
      await remember((history) => history.deleted(urn));
      return { deleted: true, postUrn: urn, text };
    },
  );
}
