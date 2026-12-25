import { z } from 'zod';
import { MAX_REMEMBERED_POSTS, type PostHistory } from '../../auth/post-history.js';
import { LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import { LinkedInClient, type PostContent } from '../../linkedin/client.js';
import { foldText } from '../../linkedin/connections.js';
import { fetchLinkPreview, type LinkPreview } from '../../linkedin/link-preview.js';
import type { LoadedMedia } from '../../linkedin/media.js';
import { PAGES } from '../../linkedin/scopes.js';
import { escapeLittleText, textWarnings } from '../../linkedin/text.js';
import { isOrganizationUrn, organizationUrn, parsePostReference, postUrl } from '../../linkedin/urn.js';
import { FetchError } from '../../net/safe-fetch.js';
import { characters, given, inPeriod, isoDate, limitedText, MAX_POST_CHARACTERS, publishedWarnings, shownLiterally } from '../inputs.js';
import { publishing } from '../publishing.js';
import type { Connect, Toolkit } from '../toolkit.js';

/**
 * Stop waiting for uploads to finish processing this long after the post was asked for, and publish anyway.
 * MCP clients often give up on a tool call after 60 seconds (the SDK's default) while the post can still go out,
 * so waiting longer can make a published post look failed, and Claude may publish it again.
 */
const PROCESSING_DEADLINE_MS = 45_000;

/** How many of a post's images are loaded, and later uploaded, at once. */
const PARALLEL_IMAGES = 4;
/** The most a post's images may add up to on a remote server, which holds them in memory for everyone it serves. */
const MAX_REMOTE_IMAGES_BYTES = 100 * 1024 * 1024;

const ATTACHMENTS = ['none', 'article', 'image', 'images', 'document'] as const;

/** The day of an ISO 8601 time in this computer's time zone, as YYYY-MM-DD: "this month" is the user's, not UTC's. */
function localDay(time: string): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

/**
 * LinkedIn's refusals that say nothing about the post a request names: the token (401, which signs the user in again),
 * the API version (426) or the rate limit (429).
 */
const NOT_ABOUT_THE_POST = new Set([401, 426, 429]);

/** Runs `run` for each item, at most `limit` at once, and returns the results in the items' order. A failure starts no more. */
async function mapParallel<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]!);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

/** A post's attachments, loaded and checked, ready to upload. */
interface PreparedPost {
  attachment: (typeof ATTACHMENTS)[number];
  images?: Array<{ media: LoadedMedia; altText?: string }>;
  document?: { media: LoadedMedia; title: string };
  /** `pageImageUrl` is where `thumbnail` came from when the page provided it. */
  article?: { url: string; title: string; description?: string; thumbnail?: LoadedMedia; pageImageUrl?: string };
  /** What would come out differently than the user may expect. */
  warnings: string[];
}

/** Previewing, publishing, editing, deleting and finding posts. */
export function registerPostTools(toolkit: Toolkit): void {
  const { mode, history, organizations, now, mediaSources, settingName, tool, actorUrn, actingAs, sources, load, upload, withOrganization } = toolkit;

  const createPostInput = withOrganization({
    text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(
      `The post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown); line breaks are kept and #hashtags become links. @mentions can't tag anyone: "@Name" shows as plain text. Special characters are escaped automatically.`,
    ),
    visibility: z.enum(['PUBLIC', 'CONNECTIONS']).default('PUBLIC').describe(
      "PUBLIC: anyone on or off LinkedIn. CONNECTIONS: 1st-degree connections only (not for a Page's posts, which are public).",
    ),
    article: z.strictObject({
      url: z.url({
        protocol: /^https?$/,
        error: (issue) => `"${issue.input}" is not a web address. Pass the whole link, starting with https:// (or http://).`,
      }).describe('The link to share.'),
      title: z.string().max(200).optional().describe("Preview title. Defaults to the page's own title."),
      description: z.string().max(300).optional().describe("Preview description. Defaults to the page's description."),
      thumbnail: z.string().optional().describe(`Preview image as ${mediaSources}. Defaults to the page's preview image.`),
    }).optional().describe('Share a link with a preview card. A link in the text alone gets no card.'),
    images: z.array(z.strictObject({
      source: z.string().describe(`A JPEG, PNG or GIF as ${mediaSources}.`),
      altText: z.string().max(4000).optional().describe('Alternative text describing the image for screen readers.'),
    })).min(1).max(20).optional().describe('Attach 1 to 20 images.'),
    document: z.strictObject({
      source: z.string().describe(`A PDF, PPT, PPTX, DOC or DOCX (max 100 MB, 300 pages) as ${mediaSources}.`),
      title: z.string().max(300).optional().describe('Title shown on the document. Defaults to the file name without its extension.'),
    }).optional().describe('Attach a document, shown as a swipeable carousel.'),
  });

  /** Loads and checks everything a post needs without touching LinkedIn, so bad inputs fail before anything is published. */
  const preparePost = async (args: z.output<typeof createPostInput>, signal: AbortSignal): Promise<PreparedPost> => {
    if ([args.article, args.images, args.document].filter((value) => value !== undefined).length > 1) {
      throw new UserInputError('A post can have only one of: article, images or document.');
    }
    if (args.organization) {
      organizationUrn(args.organization);
      if (args.visibility === 'CONNECTIONS') {
        throw new UserInputError('A Page has followers, not connections, so its posts are public. Leave out visibility, or set it to PUBLIC.');
      }
    }
    const warnings = textWarnings(args.text);
    if (args.images) {
      let size = 0;
      const images = await mapParallel(args.images, PARALLEL_IMAGES, async ({ source, altText }) => {
        const media = await load(source, 'image', signal);
        size += media.data.length;
        if (mode === 'remote' && size > MAX_REMOTE_IMAGES_BYTES) {
          throw new UserInputError(`The images are larger than ${MAX_REMOTE_IMAGES_BYTES / 1024 / 1024} MB together. Use fewer or smaller ones.`);
        }
        return { media, altText: given(altText) };
      });
      return { attachment: images.length === 1 ? 'image' : 'images', images, warnings };
    }
    if (args.document) {
      const media = await load(args.document.source, 'document', signal);
      // LinkedIn shows the title above the carousel: "Q3 results", not "Q3 results.pdf".
      const title = given(args.document.title) ?? (media.filename?.replace(/\.(pdf|docx?|pptx?)$/i, '') || 'Document');
      return { attachment: 'document', document: { media, title }, warnings };
    }
    if (!args.article) {
      // LinkedIn's own editor turns a pasted link into the post's article; through the API, a link in the text gets no card.
      if (/https?:\/\/\S/i.test(args.text)) {
        warnings.push('The text has a link, but LinkedIn shows no preview card for links in the text. To show one, also pass the link as article.url.');
      }
      return { attachment: 'none', warnings };
    }

    const { url } = args.article;
    const [title, description, thumbnail] = [args.article.title, args.article.description, args.article.thumbnail].map(given);
    const hostname = new URL(url).hostname;
    // Undefined when the page can't be read.
    const page: LinkPreview | undefined =
      title && description && thumbnail
        ? {}
        : await fetchLinkPreview(url, { allowPrivateNetwork: sources.allowPrivateNetwork, signal }).catch(() => undefined);
    // The page's own preview image is a nice-to-have; post without it if it can't be used.
    let unreachable = '';
    const pageImage =
      !thumbnail && page?.imageUrl
        ? await load(page.imageUrl, 'image', signal).catch((error: unknown) => {
            if (error instanceof FetchError) unreachable = error.message;
            return undefined;
          })
        : undefined;
    const image = thumbnail ? await load(thumbnail, 'image', signal) : pageImage;
    if (!title && !page?.title) {
      warnings.push(
        `The link preview's title is just "${hostname}": ${page ? 'the page has none' : `${url} could not be read`}. Pass article.title (and description) to set it.`,
      );
    }
    if (!image) {
      const why = unreachable ? `: the page's own could not be loaded. ${sentence(unreachable)}` : `${page ? ': the page offers none in JPEG, PNG or GIF' : ''}.`;
      warnings.push(`The link preview has no image${why} Pass article.thumbnail to add one.`);
    }
    return {
      attachment: 'article',
      article: {
        url,
        title: title ?? page?.title ?? hostname,
        description: description ?? page?.description,
        thumbnail: image,
        pageImageUrl: pageImage && page?.imageUrl,
      },
      warnings,
    };
  };

  /** Keeps the post history up to date. A post that was published must never be reported as failed because it couldn't be remembered. */
  const remember = async (update: (history: PostHistory) => Promise<void>): Promise<void> => {
    if (history) await update(history).catch(() => {});
  };

  tool(
    'linkedin_preview_post',
    {
      title: 'Preview a LinkedIn post',
      description:
        'Checks a post without publishing it or signing in: loads and verifies its images or document, builds the link preview card LinkedIn will show for an article, and warns about text LinkedIn would show literally, such as Markdown. ' +
        'Takes the same arguments as linkedin_create_post. Call it before asking the user to approve a post, and tell them about the preview card and any warnings.',
      inputSchema: createPostInput,
      outputSchema: z.object({
        characters: z.number().describe(`Length of the text; LinkedIn allows ${MAX_POST_CHARACTERS}.`),
        visibility: z.string(),
        attachment: z.enum(ATTACHMENTS),
        images: z.number().optional().describe('Number of images, all checked.'),
        document: z.object({ title: z.string() }).optional(),
        linkPreview: z.object({
          url: z.string(),
          title: z.string(),
          description: z.string().optional(),
          thumbnail: z.boolean(),
          imageUrl: z.string().optional().describe("The page's own preview image, when the card uses it."),
        }).optional().describe('The card LinkedIn will show for an article.'),
        warnings: z.array(z.string()).describe('What would come out differently than the user may expect. Tell the user before they approve.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, _connect, signal) => {
      const { attachment, images, document, article, warnings } = await preparePost(args, signal);
      return {
        characters: characters(args.text),
        visibility: args.visibility,
        attachment,
        images: images?.length,
        document: document && { title: document.title },
        linkPreview: article && {
          url: article.url,
          title: article.title,
          description: article.description,
          thumbnail: article.thumbnail !== undefined,
          imageUrl: article.pageImageUrl,
        },
        warnings,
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
        '. Optionally attach ONE of: a link preview (article), images, or a document. Check it with linkedin_preview_post first, and only call this after the user has approved the exact text and attachments. Returns the post URN and URL.',
      inputSchema: createPostInput,
      outputSchema: z.object({
        postUrn: z.string(),
        url: z.string(),
        author: z.string(),
        visibility: z.string(),
        attachment: z.enum(ATTACHMENTS),
        linkPreview: z.object({ title: z.string(), description: z.string().optional(), thumbnail: z.boolean() }).optional().describe(
          'The preview card published with an article, so the user can be told if it came out bare.',
        ),
        warnings: publishedWarnings('linkedin_edit_post can change the text.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, connect, signal) => {
      // From the start, like the client's timeout: loading and uploading the media take time too.
      const deadline = now() + PROCESSING_DEADLINE_MS;
      const post = await preparePost(args, signal);
      const { client, session } = await connect(args.organization ? PAGES : undefined);
      const author = await actorUrn(client, session, args.organization);
      const { postUrn, linkPreview } = await actingAs(author, async () => {
        let content: PostContent | undefined;
        let preview: { title: string; description?: string; thumbnail: boolean } | undefined;
        if (post.images) {
          const images = await mapParallel(post.images, PARALLEL_IMAGES, async ({ media, altText }) => ({
            id: await upload(client, 'images', author, media, deadline),
            altText,
          }));
          content = images.length === 1 ? { media: images[0]! } : { multiImage: { images } };
        } else if (post.document) {
          content = { media: { id: await upload(client, 'documents', author, post.document.media, deadline), title: post.document.title } };
        } else if (post.article) {
          const { url, title, description, thumbnail, pageImageUrl } = post.article;
          const uploading = thumbnail && upload(client, 'images', author, thumbnail, deadline);
          // As when loading it, the page's own image is optional: post without it if LinkedIn won't take it.
          const thumbnailUrn = await (pageImageUrl ? uploading?.catch(() => undefined) : uploading);
          content = { article: { source: url, title, description, thumbnail: thumbnailUrn } };
          preview = { title, description, thumbnail: thumbnailUrn !== undefined };
        }
        const where = isOrganizationUrn(author) ? "the Page's posts" : 'your recent activity';
        const urn = await publishing(
          () => client.createPost({ author, commentary: escapeLittleText(args.text), visibility: args.visibility, content }),
          (reason) => `${reason} The post may have been published anyway: look for it among ${where} on LinkedIn before trying again, so it is not published twice.`,
        );
        return { postUrn: urn, linkPreview: preview };
      });
      const url = postUrl(postUrn);
      const { attachment } = post;
      await remember((history) => history.add({ postUrn, url, author, text: args.text, visibility: args.visibility, attachment }));
      return { postUrn, url, author, visibility: args.visibility, attachment, linkPreview, ...shownLiterally(args.text) };
    },
  );

  /**
   * Runs an operation on an authored post, explaining why LinkedIn may reject it: the common activity-URN mix-up, or,
   * for a 403 when the sign-in has the scope for the member's posts, that the post isn't theirs. The generic 403
   * message suggests signing in again, which won't fix that.
   */
  const onOwnPost = async (connect: Connect, post: string, verb: string, operation: (client: LinkedInClient, urn: string) => Promise<void>) => {
    const urn = parsePostReference(post);
    const { client, session } = await connect();
    try {
      await operation(client, urn);
    } catch (error) {
      if (!(error instanceof LinkedInApiError)) throw error;
      if (urn.startsWith('urn:li:activity:') && error.status < 500 && !NOT_ABOUT_THE_POST.has(error.status)) {
        throw new UserInputError(
          `LinkedIn could not ${verb} ${urn}. This needs the post's share or ugcPost URN (as returned by linkedin_create_post), not the activity URN that links copied from linkedin.com often contain. ` +
            `To find it, choose "Embed this post" in the post's menu on linkedin.com and pass the embed code, which contains urn:li:share:… or urn:li:ugcPost:…. LinkedIn said: ${error.message}`,
        );
      }
      if (error.status === 403 && session.scopes.includes('w_member_social')) {
        const page = session.scopes.includes(PAGES.scope)
          ? ' If a Page published it, you need to be a super admin or content admin of the Page.'
          : ` To ${verb} a Page's posts, ${settingName(PAGES)} must be turned on for this connector before you sign in.`;
        throw new UserInputError(
          `LinkedIn didn't let you ${verb} ${urn}: ${sentence(error.message)} Only its author can ${verb} a post: check that you published it. ` +
            `Signing in again won't help with that.${page}`,
        );
      }
      throw error;
    }
    return urn;
  };

  const ownPostField = z.string().describe("Post URN (urn:li:share:… or urn:li:ugcPost:…), post URL, or the post's embed code.");
  const findPost = history
    ? 'Accepts the post URN returned by linkedin_create_post or linkedin_list_posts (which finds posts from earlier conversations), or the post URL.'
    : 'Accepts the post URN returned by linkedin_create_post or the post URL.';

  tool(
    'linkedin_edit_post',
    {
      title: 'Edit a LinkedIn post',
      description: `Replaces the text of a post the signed-in member (or their Page) authored; attachments stay as they are. ${findPost} Only call this after the user has approved the new text.`,
      // Strict, like the tools that publish: a visibility or attachment passed here would be dropped silently.
      inputSchema: z.strictObject({
        post: ownPostField,
        text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(`The complete new post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown); @mentions can't tag anyone.`),
      }),
      outputSchema: z.object({
        updated: z.boolean(),
        postUrn: z.string(),
        url: z.string(),
        warnings: publishedWarnings('another edit can fix it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args, connect) => {
      const urn = await onOwnPost(connect, args.post, 'edit', (client, urn) => client.updatePostText(urn, escapeLittleText(args.text)));
      await remember((history) => history.edited(urn, args.text));
      return { updated: true, postUrn: urn, url: postUrl(urn), ...shownLiterally(args.text) };
    },
  );

  tool(
    'linkedin_delete_post',
    {
      title: 'Delete a LinkedIn post',
      description: `Permanently deletes a post the signed-in member (or their Page) authored. ${findPost} Confirm with the user first.`,
      inputSchema: z.object({ post: ownPostField }),
      outputSchema: z.object({ deleted: z.boolean(), postUrn: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args, connect) => {
      const urn = await onOwnPost(connect, args.post, 'delete', (client, urn) => client.deletePost(urn));
      await remember((history) => history.deleted(urn));
      return { deleted: true, postUrn: urn };
    },
  );

  if (history) {
    tool(
      'linkedin_list_posts',
      {
        title: 'List posts published from Claude',
        description:
          "Lists the posts published with linkedin_create_post on this computer, newest first, with their URN and current text. LinkedIn's API doesn't let apps read the member's posts, so posts made elsewhere aren't included. " +
          'Use it to find a post from an earlier conversation to edit or delete; to edit one, change the text it returns.',
        // Strict, like linkedin_read_connections: a mistyped filter must not return every post.
        inputSchema: z.strictObject({
          query: z.string().optional().describe('Only posts whose text has all of these words, in any order. Ignores case and accents.'),
          publishedAfter: isoDate.optional().describe("Only posts published on or after this date (YYYY-MM-DD, in the user's time zone)."),
          publishedBefore: isoDate.optional().describe("Only posts published on or before this date (YYYY-MM-DD, in the user's time zone)."),
          limit: z.number().int().min(1).max(MAX_REMEMBERED_POSTS).default(10).describe('Maximum posts to return.'),
        }),
        outputSchema: z.object({
          posts: z.array(
            z.object({
              postUrn: z.string(),
              url: z.string(),
              author: z.string(),
              text: z.string(),
              visibility: z.string(),
              attachment: z.string(),
              publishedAt: z.string(),
              editedAt: z.string().optional(),
            }),
          ),
          matched: z.number().describe('Remembered posts matching the filters.'),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => {
        const words = foldText(args.query ?? '').split(' ');
        const matches = (await history.list()).filter((post) => {
          const text = foldText(post.text);
          return words.every((word) => text.includes(word)) && inPeriod(localDay(post.publishedAt), args.publishedAfter, args.publishedBefore);
        });
        return { posts: matches.slice(0, args.limit), matched: matches.length };
      },
    );
  }
}
