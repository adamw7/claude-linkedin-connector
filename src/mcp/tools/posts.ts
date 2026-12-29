import { z } from 'zod';
import { MAX_REMEMBERED_POSTS, type PostHistory } from '../../auth/post-history.js';
import type { LinkedInSession } from '../../auth/types.js';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import type { LinkedInClient, PollDuration, PostContent } from '../../linkedin/client.js';
import { foldText } from '../../linkedin/connections.js';
import { fetchLinkPreview, type LinkPreview } from '../../linkedin/link-preview.js';
import { formatName, imagePixels, type LoadedMedia, MAX_IMAGE_PIXELS, maxMediaBytes, maxVideoMegabytes, megabytes, utf8Captions } from '../../linkedin/media.js';
import { PAGES } from '../../linkedin/scopes.js';
import { COMPANY_TAG_FORMAT, companyTags, escapePostText, textWarnings, wordChanges } from '../../linkedin/text.js';
import { isOrganizationUrn, organizationUrn, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { FetchError } from '../../net/safe-fetch.js';
import { digest, withNotes } from '../approval.js';
import { characters, checkPeriod, given, inPeriod, isoDate, limitedText, MAX_POST_CHARACTERS, nonEmpty, publishedWarnings, shownLiterally } from '../inputs.js';
import { mapParallel } from '../parallel.js';
import { mayBePublished, publishing } from '../publishing.js';
import type { Call, Toolkit } from '../toolkit.js';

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
/** Node.js copies what it sends, so a file uploaded in one piece takes twice its size in memory. A video goes in small parts. */
const COPIES = { image: 1, document: 1, video: 0 } as const;

/** On the user's own connection, a larger video may take longer to upload than the 60 seconds many MCP clients wait. */
const LARGE_VIDEO_MB = 50;

const ATTACHMENTS = ['none', 'article', 'image', 'images', 'document', 'video', 'poll', 'repost'] as const;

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

/** Where to get the URN of a post known only by its activity URN. */
const EMBED_HINT =
  'To find it, choose "Embed this post" in the post\'s menu on linkedin.com and pass the embed code, which contains urn:li:share:… or urn:li:ugcPost:….';

/** Explains LinkedIn's refusal of a request that names a post, when that may be because it was named by its activity URN. */
function activityMixUp(verb: string, urn: string, error: LinkedInApiError, source = ''): UserInputError | undefined {
  if (!urn.startsWith('urn:li:activity:') || error.status >= 500 || NOT_ABOUT_THE_POST.has(error.status)) return undefined;
  return explained(
    error,
    `LinkedIn could not ${verb} ${urn}. This needs the post's share or ugcPost URN${source}, not the activity URN that links copied from linkedin.com often contain. ${EMBED_HINT} LinkedIn said: ${error.message}`,
  );
}

const MAX_QUESTION_CHARACTERS = 140;
const MAX_OPTION_CHARACTERS = 30;
/** How long a poll can stay open, in days, and LinkedIn's names for it. */
const POLL_DURATIONS = { 1: 'ONE_DAY', 3: 'THREE_DAYS', 7: 'SEVEN_DAYS', 14: 'FOURTEEN_DAYS' } as const satisfies Record<number, PollDuration>;

/** Statuses with which LinkedIn refuses a post for what is in it. */
const REFUSED_CONTENT = new Set([400, 404, 409, 422]);

/** Whether LinkedIn refused a post it takes for one published before, which its message may name: "Content is a duplicate of urn:li:share:…". */
function duplicateOf(error: unknown): { existing?: string; message: string } | undefined {
  if (!(error instanceof LinkedInApiError)) return undefined;
  const { status, message, details } = error;
  if (!REFUSED_CONTENT.has(status) || !/duplicate/i.test(`${details.code ?? ''} ${message}`)) return undefined;
  return { existing: /urn:li:(?:share|ugcPost|activity):\d+/.exec(message)?.[0], message };
}

/** For a post without an attachment: LinkedIn's own editor turns a link pasted into the text into the post's article, its API doesn't. */
const NO_CARD = 'The text has a link, but LinkedIn shows no preview card for links in the text.';
const hasLink = (text: string) => /https?:\/\/\S/i.test(text);

/** A post's attachments, loaded and checked, ready to upload. */
interface PreparedPost {
  attachment: (typeof ATTACHMENTS)[number];
  images?: Array<{ media: LoadedMedia; altText?: string }>;
  document?: { media: LoadedMedia; title: string };
  video?: { media: LoadedMedia; title?: string; captions?: LoadedMedia; thumbnail?: LoadedMedia };
  poll?: { question: string; options: string[]; days: keyof typeof POLL_DURATIONS };
  /** URN of the post it reposts. */
  repostOf?: string;
  /** `pageImageUrl` is where `thumbnail` came from when the page provided it. */
  article?: { url: string; title: string; description?: string; thumbnail?: LoadedMedia; pageImageUrl?: string };
  /** What would come out differently than the user may expect. */
  warnings: string[];
}

/** Warns of an image with more pixels than LinkedIn is known to take, although it is small enough as a file. */
function pixelWarning({ data }: LoadedMedia, name: string): string[] {
  const pixels = imagePixels(data) ?? 0;
  if (pixels < MAX_IMAGE_PIXELS) return [];
  return [`${name} has ${Math.round(pixels / 1e6)} megapixels. LinkedIn may refuse images of more than 36, and with one the post: a smaller copy is safer.`];
}

/** The most characters of a file's name in a question to the user, and in one that lists up to 20: apps show 4,000 in all, of which the post's text can take 3,000. */
const NAME_CHARACTERS = 60;
const LISTED_NAME_CHARACTERS = 16;

/** Tells a file from another for the user: "photo.png" (PNG, 340 KB). `title` is what the post calls it, which is shown in full. */
function describeFile(media: LoadedMedia, title?: string, longest = NAME_CHARACTERS): string {
  // Whoever serves the file names it, so its name must not pass for more of the question.
  const name = [...(title ?? media.filename ?? '').replace(/[\s\p{C}]+/gu, ' ').trim()];
  const shown = title === undefined && name.length > longest ? `${name.slice(0, longest - 1).join('')}…` : name.join('');
  const kilobytes = Math.max(1, Math.round(media.data.length / 1024));
  const size = kilobytes < 1024 ? `${kilobytes} KB` : `${(media.data.length / 1024 / 1024).toFixed(1)} MB`;
  return `${shown && `"${shown}" `}(${formatName(media)}, ${size})`;
}

/** What a post has besides its text, for the question whether to publish it. */
function describeAttachment({ images, document, video, poll, repostOf, article }: PreparedPost): string {
  if (images?.length === 1) return `With the image ${describeFile(images[0]!.media)}.`;
  if (images) {
    return `With ${images.length} images: ${images.map(({ media }) => describeFile(media, undefined, LISTED_NAME_CHARACTERS)).join(', ')}.`;
  }
  if (document) return `With the document ${describeFile(document.media, document.title)}.`;
  if (video) {
    const { captions, thumbnail } = video;
    const extras = [captions && `the captions ${describeFile(captions)}`, thumbnail && `the thumbnail ${describeFile(thumbnail)}`].filter(Boolean);
    return `With the video ${describeFile(video.media, video.title)}${extras.length > 0 ? `, with ${extras.join(' and ')}` : ''}.`;
  }
  if (poll) return `With a poll for ${poll.days} day${poll.days === 1 ? '' : 's'}: ${poll.question} (${poll.options.join(' / ')})`;
  if (repostOf) return `Reposting ${postUrl(repostOf)}`;
  if (article) {
    const image = article.thumbnail ? `the preview image ${describeFile(article.thumbnail)}` : 'no preview image';
    return `With a link to ${article.url}, titled "${article.title}", and ${image}.`;
  }
  return '';
}

/** With more changes, or longer ones, the text is as good as new, and a list of them no help in checking it. */
const MAX_LISTED_CHANGES = 5;
const MAX_CHANGES_CHARACTERS = 400;

const RIGHT_TO_LEFT = /[\p{sc=Hebrew}\p{sc=Arabic}\p{sc=Syriac}\p{sc=Thaana}\p{sc=Nko}\p{sc=Adlam}]/u;

/** Words in quotes. Those written from right to left are isolated: "old" → "new" would else read as one phrase of theirs, with the new words first. */
const quoted = (words: string) => (RIGHT_TO_LEFT.test(words) ? `"\u2068${words}\u2069"` : `"${words}"`);

/**
 * What an edit changes, for the question whether to make it: in a long text, nobody finds the one word that is different.
 * `before` is only what the connector knows the post to say, as it may have been edited on LinkedIn since. Empty when that
 * is nothing, or too much changes.
 */
function describeChanges(before: string | undefined, after: string): string {
  if (before === undefined) return '';
  const changes = wordChanges(before, after);
  const listed = changes.map(({ removed, added }) => (!removed ? `added ${quoted(added)}` : !added ? `removed ${quoted(removed)}` : `${quoted(removed)} → ${quoted(added)}`)).join(', ');
  if (changes.length > MAX_LISTED_CHANGES || listed.length > MAX_CHANGES_CHARACTERS) return '';
  return `Changes to the text last published here: ${listed || (before === after ? 'none' : 'only spaces or line breaks')}.\n\n`;
}

/** What a message about one of a post's images calls it. */
const imageName = (index: number, count: number) => (count === 1 ? 'The image' : `Image ${index + 1}`);

/** What a link's card, and the images to those who can't see them, are described as: published too, and written by the page or Claude, so the user should know. */
function descriptions({ images = [], article }: PreparedPost): string[] {
  const altTexts = images.flatMap(({ altText }, index) =>
    altText ? [`${imageName(index, images.length)} is described to screen readers as "${altText}".`] : [],
  );
  return article?.description ? [`The link preview is described as "${article.description}".`] : altTexts;
}

/** What a post would have that its arguments only point to, such as the files behind links, which can change until it is published. */
function attachedContent({ images, document, video, article }: PreparedPost): unknown {
  return {
    images: images?.map(({ media }) => digest(media.data)),
    document: document && [document.title, digest(document.media.data)],
    video: video && [video.media, video.captions, video.thumbnail].map((media) => media && digest(media.data)),
    article: article && [article.title, article.description, article.thumbnail && digest(article.thumbnail.data)],
  };
}

/** Previewing, publishing, editing, deleting and finding posts. */
export function registerPostTools(toolkit: Toolkit): void {
  const { mode, history, askApproval, organizations, memberEngagement, now, mediaSources, settingName, tool, actorUrn, actorName, actingAs, sources, load, upload, uploadVideo, withOrganization } = toolkit;

  const tagging =
    `To tag a company, write ${COMPANY_TAG_FORMAT}: LinkedIn only makes it a tag if the name is exactly its LinkedIn Page's, upper and lower case included, ` +
    'and shows plain text otherwise, so never guess the name or the ID: ask the user. People can\'t be tagged: "@Name" shows as plain text.';

  const createPostInput = withOrganization({
    text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(
      `The post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown); line breaks are kept and #hashtags become links. ${tagging} Special characters are escaped automatically.`,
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
    video: z.strictObject({
      source: z.string().describe(`An MP4 (max ${maxVideoMegabytes(sources)} MB) as ${mediaSources}.`),
      title: z.string().max(300).optional().describe('Title of the video.'),
      captions: z.string().optional().describe(`Captions in English, the only language LinkedIn takes them in: an SRT file as ${mediaSources}.`),
      thumbnail: z.string().optional().describe(`The picture shown before the video plays: a JPEG or PNG as ${mediaSources}. Defaults to a frame LinkedIn picks.`),
    }).optional().describe('Attach a video.'),
    poll: z.strictObject({
      question: limitedText(MAX_QUESTION_CHARACTERS, 'poll question').describe(`What to ask, max ${MAX_QUESTION_CHARACTERS} characters.`),
      options: z.array(limitedText(MAX_OPTION_CHARACTERS, 'poll option')).min(2).max(4).describe(`2 to 4 answers to choose from, max ${MAX_OPTION_CHARACTERS} characters each.`),
      days: z.literal([1, 3, 7, 14]).default(7).describe('How many days people can vote.'),
    }).optional().describe("Add a poll. It can't be changed once published."),
    repost: z.string().optional().describe(
      "Repost this post, with `text` as the user's own comment above it: its URN (urn:li:share:… or urn:li:ugcPost:…), its URL, or its embed code.",
    ),
  });

  type PostArguments = z.output<typeof createPostInput>;

  /** Puts together the preview card of a link from what is given and what its page says, for {@link preparePost}. */
  const prepareCard = async (
    article: NonNullable<PostArguments['article']>,
    { signal, reserve }: Call,
  ): Promise<Required<Pick<PreparedPost, 'article' | 'warnings'>>> => {
    const { url } = article;
    const [title, description, thumbnail] = [article.title, article.description, article.thumbnail].map(given);
    const warnings: string[] = [];
    const hostname = new URL(url).hostname;
    // The page is undefined when it can't be read.
    let unreadable = '';
    const page: LinkPreview | undefined =
      title && description && thumbnail
        ? {}
        : await fetchLinkPreview(url, { allowPrivateNetwork: sources.allowPrivateNetwork, signal }).catch((error: unknown) => {
            unreadable = error instanceof FetchError ? ` ${sentence(error.message)}` : '';
            return undefined;
          });
    const loaded = await reserve(maxMediaBytes('image', sources) * (1 + COPIES.image));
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
    loaded(image ? [image.data] : [], COPIES.image);
    if (image) warnings.push(...pixelWarning(image, "The link preview's image"));
    // Whatever the card shows, the post would send people to a page that may not be there.
    if (!page) {
      warnings.push(`${url} could not be read.${unreadable} Some sites only refuse apps: have the user open the link to check that it works before it is published.`);
    }
    if (!title && !page?.title) {
      warnings.push(
        `The link preview's title is just "${hostname}": ${page ? 'the page has none' : 'the page could not be read'}. Pass article.title (and description) to set it.`,
      );
    }
    if (!image) {
      const why = unreachable ? `: the page's own could not be loaded. ${sentence(unreachable)}` : `${page ? ': the page offers none in JPEG, PNG or GIF' : ''}.`;
      warnings.push(`The link preview has no image${why} Pass article.thumbnail to add one.`);
    }
    return {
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

  /** Loads and checks everything a post needs without touching LinkedIn, so bad inputs fail before anything is published. */
  const preparePost = async (args: PostArguments, call: Call): Promise<PreparedPost> => {
    const { signal, reserve } = call;
    if ([args.article, args.images, args.document, args.video, args.poll, args.repost].filter((value) => value !== undefined).length > 1) {
      throw new UserInputError('A post can have only one of: article, images, document, video, poll or repost.');
    }
    if (args.organization) {
      organizationUrn(args.organization);
      if (args.visibility === 'CONNECTIONS') {
        throw new UserInputError('A Page has followers, not connections, so its posts are public. Leave out visibility, or set it to PUBLIC.');
      }
    }
    const warnings = textWarnings(args.text, 'post');
    if (args.images) {
      let size = 0;
      const largest = maxMediaBytes('image', sources);
      // Together they may exceed what they can add up to by those loading when it is noticed.
      const loaded = await reserve(Math.min(args.images.length * largest * (1 + COPIES.image), MAX_REMOTE_IMAGES_BYTES + (PARALLEL_IMAGES - 1) * largest));
      const images = await mapParallel(args.images, PARALLEL_IMAGES, async ({ source, altText }) => {
        const media = await load(source, 'image', signal);
        size += media.data.length;
        if (mode === 'remote' && size > MAX_REMOTE_IMAGES_BYTES) {
          throw new UserInputError(`The images are larger than ${MAX_REMOTE_IMAGES_BYTES / 1024 / 1024} MB together. Use fewer or smaller ones.`);
        }
        return { media, altText: given(altText) };
      });
      loaded(images.map(({ media }) => media.data), COPIES.image);
      images.forEach(({ media }, index) => warnings.push(...pixelWarning(media, imageName(index, images.length))));
      return { attachment: images.length === 1 ? 'image' : 'images', images, warnings };
    }
    if (args.document) {
      const loaded = await reserve(maxMediaBytes('document', sources) * (1 + COPIES.document));
      const media = await load(args.document.source, 'document', signal);
      loaded([media.data], COPIES.document);
      // LinkedIn shows the title above the carousel: "Q3 results", not "Q3 results.pdf".
      const title = given(args.document.title) ?? (media.filename?.replace(/\.(pdf|docx?|pptx?)$/i, '') || 'Document');
      return { attachment: 'document', document: { media, title }, warnings };
    }
    if (args.video) {
      const [captionsSource, thumbnailSource] = [args.video.captions, args.video.thumbnail].map(given);
      const largest =
        maxMediaBytes('video', sources) * (1 + COPIES.video) +
        (captionsSource ? maxMediaBytes('captions', sources) : 0) +
        (thumbnailSource ? maxMediaBytes('image', sources) * (1 + COPIES.image) : 0);
      const loaded = await reserve(largest);
      // The small ones first, so that a mistake there shows before a large download.
      const captions = captionsSource ? await load(captionsSource, 'captions', signal) : undefined;
      if (captions) captions.data = utf8Captions(captions.data);
      const thumbnail = thumbnailSource ? await load(thumbnailSource, 'image', signal) : undefined;
      if (thumbnail) warnings.push(...pixelWarning(thumbnail, "The video's thumbnail"));
      const media = await load(args.video.source, 'video', signal);
      // The thumbnail twice, for the copy made to send it.
      loaded([media, captions, thumbnail, thumbnail].flatMap((file) => file?.data ?? []), COPIES.video);
      const size = megabytes(media.data.length);
      if (mode === 'local' && size > LARGE_VIDEO_MB) {
        warnings.push(
          `The video has ${size} MB. On a slow connection, uploading it can take longer than Claude waits for, and the post may then not be published: a smaller file is safer.`,
        );
      }
      return { attachment: 'video', video: { media, title: given(args.video.title), captions, thumbnail }, warnings };
    }
    if (args.poll) {
      const options = args.poll.options.map((option) => option.trim());
      if (new Set(options).size < options.length) throw new UserInputError('Two of the poll options are the same.');
      return { attachment: 'poll', poll: { ...args.poll, options }, warnings };
    }
    if (args.repost !== undefined) {
      const repostOf = parseWholePost(args.repost, "LinkedIn can't repost comments.");
      if (repostOf.startsWith('urn:li:activity:')) {
        warnings.push(`LinkedIn may refuse to repost ${repostOf}, as it needs the post's share or ugcPost URN. ${EMBED_HINT}`);
      }
      return { attachment: 'repost', repostOf, warnings };
    }
    if (args.article) {
      const card = await prepareCard(args.article, call);
      return { attachment: 'article', article: card.article, warnings: [...warnings, ...card.warnings] };
    }
    if (hasLink(args.text)) warnings.push(`${NO_CARD} To show one, also pass the link as article.url.`);
    return { attachment: 'none', warnings };
  };

  /**
   * Uploads what is attached to a post, as `author`. `stillProcessing` when LinkedIn was still at its video at `deadline`;
   * `linkPreview` is the card as it will be published.
   */
  const uploadAttachment = async (
    { images, document, video, poll, article }: PreparedPost,
    client: LinkedInClient,
    author: string,
    deadline: number,
    report: Call['report'],
  ): Promise<{ content?: PostContent; stillProcessing?: boolean; linkPreview?: { title: string; description?: string; thumbnail: boolean } }> => {
    if (images) {
      report('Uploading the images');
      const uploaded = await mapParallel(images, PARALLEL_IMAGES, async ({ media, altText }) => ({
        id: await upload(client, 'images', author, media, deadline),
        altText,
      }));
      return { content: uploaded.length === 1 ? { media: uploaded[0]! } : { multiImage: { images: uploaded } } };
    }
    if (document) {
      report('Uploading the document');
      return { content: { media: { id: await upload(client, 'documents', author, document.media, deadline), title: document.title } } };
    }
    if (video) {
      const { urn, ready } = await uploadVideo(client, author, video, deadline, report);
      return { content: { media: { id: urn, title: video.title } }, stillProcessing: !ready };
    }
    if (poll) {
      const { question, options, days } = poll;
      return { content: { poll: { question, options: options.map((text) => ({ text })), settings: { duration: POLL_DURATIONS[days] } } } };
    }
    if (article) {
      const { url, title, description, thumbnail, pageImageUrl } = article;
      const uploading = thumbnail && upload(client, 'images', author, thumbnail, deadline);
      // As when loading it, the page's own image is optional: post without it if LinkedIn won't take it.
      const thumbnailUrn = await (pageImageUrl ? uploading?.catch(() => undefined) : uploading);
      return {
        content: { article: { source: url, title, description, thumbnail: thumbnailUrn } },
        linkPreview: { title, description, thumbnail: thumbnailUrn !== undefined },
      };
    }
    return {};
  };

  /** Keeps the post history up to date. A post that was published must never be reported as failed because it couldn't be remembered. */
  const remember = async <T>(update: (history: PostHistory) => Promise<T>): Promise<T | undefined> =>
    history && (await update(history).catch(() => undefined));

  /** What a post says, as far as the connector knows: LinkedIn doesn't let apps read it, so once replaced or forgotten here nobody could restore it. */
  const rememberedText = async (urn: string) => (await remember((history) => history.list()))?.find((post) => post.postUrn === urn)?.text;

  /** Says why LinkedIn may have refused to publish a post, where its own message or the generic advice wouldn't help. */
  const explainRefusal = (
    error: unknown,
    { repostOf, stillProcessing, session, organization }: { repostOf?: string; stillProcessing?: boolean; session: LinkedInSession; organization?: string },
  ): unknown => {
    if (!(error instanceof LinkedInApiError)) return error;
    const duplicate = duplicateOf(error);
    if (duplicate) {
      return explained(
        error,
        `LinkedIn didn't publish the post, because the same one was published before${duplicate.existing ? `: ${postUrl(duplicate.existing)}` : ''}. ` +
          `If that is the post you meant, there is nothing left to do. To post it again, change the text. LinkedIn said: ${sentence(duplicate.message)}`,
      );
    }
    if (stillProcessing && REFUSED_CONTENT.has(error.status)) {
      return explained(error, `LinkedIn didn't publish the post, perhaps because it was still processing the video: ${sentence(error.message)} Nothing was published. A shorter or smaller video is processed sooner.`);
    }
    if (repostOf === undefined) return error;
    const mixUp = activityMixUp('repost', repostOf, error);
    if (mixUp) return mixUp;
    if (error.status === 403 && (organization || session.scopes.includes('w_member_social'))) {
      const role = organization ? " Posting as a Page also needs you to be one of the Page's super admins or content admins." : '';
      return explained(
        error,
        `LinkedIn didn't let you repost ${repostOf}: ${sentence(error.message)} Its author may have turned off reposts, or not everyone can see it: check on linkedin.com that you can repost it.${role} Signing in again won't help with that.`,
      );
    }
    return error;
  };

  tool(
    'linkedin_preview_post',
    {
      title: 'Preview a LinkedIn post',
      description:
        'Checks a post without publishing it or signing in: loads and verifies its images, document or video, builds the link preview card LinkedIn will show for an article, and warns about text LinkedIn would show literally, such as Markdown. ' +
        'Takes the same arguments as linkedin_create_post. ' +
        (askApproval
          ? 'Call it before linkedin_create_post, unless the post is only text without links or company tags, and tell the user about the preview card and any warnings.'
          : 'Call it before asking the user to approve a post, and tell them about the preview card and any warnings.'),
      inputSchema: createPostInput,
      outputSchema: z.object({
        characters: z.number().describe(`Length of the text; LinkedIn allows ${MAX_POST_CHARACTERS}.`),
        visibility: z.string(),
        attachment: z.enum(ATTACHMENTS),
        images: z.number().optional().describe('Number of images, all checked.'),
        document: z.object({ title: z.string() }).optional(),
        video: z.object({ megabytes: z.number(), title: z.string().optional(), captions: z.boolean(), thumbnail: z.boolean() }).optional(),
        poll: z.object({ question: z.string(), options: z.array(z.string()), days: z.number() }).optional(),
        repostOf: z.object({ postUrn: z.string(), url: z.string() }).optional().describe("The post it reposts. The connector can't read it: give the user the URL to check."),
        companyTags: z.array(z.object({ name: z.string(), organization: z.string() })).optional().describe(
          "The companies the text tags. The connector can't look them up: have the user confirm that each name is exactly the Page's, or it shows as plain text, and that the ID is right.",
        ),
        linkPreview: z.object({
          url: z.string(),
          title: z.string(),
          description: z.string().optional(),
          thumbnail: z.boolean(),
          imageUrl: z.string().optional().describe("The page's own preview image, when the card uses it."),
        }).optional().describe('The card LinkedIn will show for an article.'),
        warnings: z.array(z.string()).describe('What would come out differently than the user may expect. Tell the user before they approve.'),
        ...(askApproval && {
          confirmation: z.string().optional().describe('Once the user has approved this post, pass this to linkedin_create_post, with the same arguments.'),
        }),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, call) => {
      const post = await preparePost(args, call);
      const { attachment, images, document, video, poll, repostOf, article, warnings } = post;
      const confirmation = call.confirmation('linkedin_create_post', args, () => attachedContent(post));
      const tags = companyTags(args.text);
      return {
        characters: characters(args.text),
        visibility: args.visibility,
        attachment,
        images: images?.length,
        document: document && { title: document.title },
        video: video && {
          megabytes: megabytes(video.media.data.length),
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
        ". It can't be scheduled or saved as a draft. Optionally attach ONE of: a link preview (article), images, a document, a video, a poll, or another post to repost. Returns the post URN and URL. " +
        `Check it with linkedin_preview_post first${askApproval ? ', unless it is only text without links or company tags' : ''}.`,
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
      approval: 'Only call this after the user has approved the exact text and attachments.',
    },
    async (args, call) => {
      const { connect, report } = call;
      // From the start, like the client's timeout: loading and uploading the media take time too.
      const deadline = now() + PROCESSING_DEADLINE_MS;
      report('Checking the post');
      const post = await preparePost(args, call);
      const { client, session } = await connect(args.organization ? PAGES : undefined);
      const author = await actorUrn(client, session, args.organization);
      const { attachment } = post;
      const audience = args.visibility === 'PUBLIC' ? 'Anyone can see it.' : 'Only your connections can see it.';
      const extra = describeAttachment(post);
      const question = `Publish this on LinkedIn now, as ${actorName(author, session)}? ${audience}\n\n${args.text}${extra && `\n\n${extra}`}`;
      const notes = [...textWarnings(args.text, 'post'), ...(attachment === 'none' && hasLink(args.text) ? [NO_CARD] : []), ...descriptions(post)];
      await call.approve(withNotes(question, notes), () => attachedContent(post));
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
      return { postUrn, url, author, visibility: args.visibility, attachment, linkPreview, ...shownLiterally(args.text, 'post') };
    },
  );

  /**
   * Runs an operation on an authored post, explaining why LinkedIn may reject it: the common activity-URN mix-up, or,
   * for a 403 when the sign-in has the scope for the member's posts, that the post isn't theirs. The generic 403
   * message suggests signing in again, which won't fix that. `question` asks the user whether to go ahead.
   */
  const onOwnPost = async (
    { connect, approve }: Call,
    post: string,
    verb: 'edit' | 'delete',
    question: (urn: string) => string | Promise<string>,
    operation: (client: LinkedInClient, urn: string) => Promise<void>,
  ) => {
    const urn = parseWholePost(post, `The connector can't ${verb} comments this way${memberEngagement || organizations ? `; linkedin_${verb}_comment ${verb}s the user's own` : ''}.`);
    const { client, session } = await connect();
    await approve(await question(urn));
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
      description: `Replaces the text of a post the signed-in member (or their Page) authored. LinkedIn only lets the text change: for another visibility or attachment, the post has to be deleted and published again, which loses its comments and reactions. ${findPost}`,
      // Strict, like the tools that publish: a visibility or attachment passed here would be dropped silently.
      inputSchema: z.strictObject({
        post: ownPostField,
        text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(`The complete new post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown). Keep the company tags the post has, or the edit removes them. ${tagging}`),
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
      let previousText: string | undefined;
      const question = async (urn: string) => {
        previousText = await rememberedText(urn);
        return withNotes(
          `Replace the text of this LinkedIn post now?\n${postUrl(urn)}\n\n${describeChanges(previousText, args.text)}${args.text}`,
          textWarnings(args.text, 'post'),
        );
      };
      const urn = await onOwnPost(call, args.post, 'edit', question, (client, urn) => client.updatePostText(urn, escapePostText(args.text)));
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
      let text: string | undefined;
      const question = async (urn: string) => {
        text = await rememberedText(urn);
        return `Delete this LinkedIn post for good, with its comments and reactions?\n${postUrl(urn)}${text === undefined ? '' : `\n\n${text}`}`;
      };
      const urn = await onOwnPost(call, args.post, 'delete', question, (client, urn) => client.deletePost(urn));
      await remember((history) => history.deleted(urn));
      return { deleted: true, postUrn: urn, text };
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
          unconfirmed: z.array(
            z.object({ author: z.string(), text: z.string(), visibility: z.string(), attachment: z.string(), attemptedAt: z.string() }),
          ).optional().describe(
            "Posts that may or may not be on LinkedIn, as it never answered or the connector was stopped first. Have the user look for them there before publishing one again; a link they copy there can be used to edit or delete it.",
          ),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => {
        checkPeriod(args, 'publishedAfter', 'publishedBefore');
        const words = foldText(args.query ?? '').split(' ');
        const wanted = (post: { text: string }, time: string) => {
          const text = foldText(post.text);
          return words.every((word) => text.includes(word)) && inPeriod(localDay(time), args.publishedAfter, args.publishedBefore);
        };
        const matches = (await history.list()).filter((post) => wanted(post, post.publishedAt));
        const unconfirmed = (await history.unconfirmed()).filter((post) => wanted(post, post.attemptedAt)).map(({ id: _id, ...post }) => post);
        return { posts: matches.slice(0, args.limit), matched: matches.length, unconfirmed: nonEmpty(unconfirmed) };
      },
    );
  }
}
