import { sentence, UserInputError } from '../errors.js';
import type { LinkedInClient, PostContent } from '../linkedin/client.js';
import { fetchLinkPreview, type LinkPreview } from '../linkedin/link-preview.js';
import { imagePixels, MAX_IMAGE_PIXELS, utf8Captions } from '../linkedin/formats.js';
import { type LoadedMedia, maxMediaBytes, megabytes, sizeOf } from '../linkedin/media.js';
import { isEncryptedPdf } from '../linkedin/pdf.js';
import { textWarnings } from '../linkedin/text.js';
import { isOrganizationUrn, pageUrl, parseWholePost } from '../linkedin/urn.js';
import { FetchError } from '../net/safe-fetch.js';
import { digest } from './approval.js';
import { EMBED_HINT, given } from './inputs.js';
import { mapParallel } from './parallel.js';
import { POLL_DURATIONS, type PostArguments } from './post-input.js';
import type { Call, Toolkit } from './toolkit.js';
import { en } from './wording/index.js';

/** How many of a post's images are loaded, and later uploaded, at once. */
const PARALLEL_IMAGES = 4;
/** The most a post's images may add up to on a remote server, which holds them in memory for everyone it serves. */
const MAX_REMOTE_IMAGES_BYTES = 100 * 1024 * 1024;
/** Node.js copies what it sends, so a file uploaded in one piece takes twice its size in memory. A video goes in small parts. */
export const COPIES = { image: 1, document: 1, video: 0 } as const;

/** On the user's own connection, a larger video may take longer to upload than the 60 seconds many MCP clients wait. */
const LARGE_VIDEO_MB = 50;

export const ATTACHMENTS = ['none', 'article', 'image', 'images', 'document', 'video', 'poll', 'repost'] as const;

/** For a post without an attachment: LinkedIn's own editor turns a link pasted into the text into the post's article, its API doesn't. */
export const hasLink = (text: string) => /https?:\/\/\S/i.test(text);

/** A post's attachments, loaded and checked, ready to upload. */
export interface PreparedPost {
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

/** Warns of a PDF that may take a password to open. One that only can't be printed or changed is encrypted too, so it isn't refused. */
function passwordWarning({ data }: LoadedMedia): string[] {
  if (!isEncryptedPdf(data)) return [];
  return ["The PDF is protected. If it asks for a password when it is opened, LinkedIn can't process it: have the user save it without one, or print it to a new PDF."];
}

/** Asks for what the images that have none are described as to people who can't see them. */
function altTextWarning(images: Array<{ altText?: string }>): string[] {
  const without = images.flatMap(({ altText }, index) => (altText ? [] : [index + 1]));
  if (without.length === 0) return [];
  const which = images.length === 1 ? 'The image has' : without.length === 1 ? `Image ${without[0]} has` : `Images ${without.slice(0, -1).join(', ')} and ${without.at(-1)} have`;
  return [`${which} no altText, which tells people who can't see ${images.length === 1 ? 'it what it shows' : 'them what they show'}. Write one from the picture, or ask the user what it shows if you can't see it, in the language of the post.`];
}

/** What a message about one of a post's images calls it. */
export const imageName = (index: number, count: number) => (count === 1 ? 'The image' : `Image ${index + 1}`);

/** Stands for what is in a file. One that is on LinkedIn already can't change there. */
export const contentOf = ({ data, uploaded }: LoadedMedia): string => uploaded?.urn ?? digest(data);

/** What a post would have that its arguments only point to, such as the files behind links, which can change until it is published. */
export function attachedContent({ images, document, video, article }: PreparedPost): unknown {
  return {
    images: images?.map(({ media }) => contentOf(media)),
    document: document && [document.title, contentOf(document.media)],
    video: video && [video.media, video.captions, video.thumbnail].map((media) => media && contentOf(media)),
    article: article && [article.title, article.description, article.thumbnail && contentOf(article.thumbnail)],
  };
}

/**
 * Refuses files that were uploaded for somebody else to publish than the Page `organization` or, without one, the user: LinkedIn would,
 * once the user has approved it. Of members, it can only be them, as nobody else's receipts are accepted.
 */
export function checkUploadedFor(organization: string | undefined, files: LoadedMedia[]): void {
  const pageOf = ({ uploaded }: LoadedMedia) => (uploaded && isOrganizationUrn(uploaded.owner) ? uploaded.owner : undefined);
  const other = files.find((file) => file.uploaded && pageOf(file) !== organization);
  if (!other) return;
  const whose = (page: string | undefined) => (page === undefined ? 'the user themselves' : `the Page ${pageUrl(page)}`);
  throw new UserInputError(
    `${other.filename === undefined ? 'A file' : `"${other.filename}"`} was uploaded for ${whose(pageOf(other))} to publish, and LinkedIn doesn't take it from ${whose(organization)}. ` +
      'Have the user upload it again, with a link for the right one from linkedin_get_upload_link.',
  );
}

/** Refuses more than LinkedIn lets a post have. */
export function checkOneAttachment({ article, images, document, video, poll, repost }: Pick<PostArguments, 'article' | 'images' | 'document' | 'video' | 'poll' | 'repost'>): void {
  if ([article, images, document, video, poll, given(repost)].filter((value) => value !== undefined).length > 1) {
    throw new UserInputError('A post can have only one of: article, images, document, video, poll or repost.');
  }
}

/** Loading what is attached to a post, and uploading it. */
export function createAttachments({ mode, sources, load, pageUrn, upload, uploadVideo }: Toolkit) {
  /** Puts together the preview card of a link from what is given and what its page says, for {@link preparePost}. */
  const prepareCard = async (
    article: NonNullable<PostArguments['article']>,
    call: Call,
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
        : await fetchLinkPreview(url, { fetch: call.download, allowPrivateNetwork: sources.allowPrivateNetwork, signal: call.signal }).catch((error: unknown) => {
            unreadable = error instanceof FetchError ? ` ${sentence(error.message)}` : '';
            return undefined;
          });
    const loaded = await call.reserve(maxMediaBytes('image', sources) * (1 + COPIES.image));
    // The page's own preview image is a nice-to-have; post without it if it can't be used.
    let unreachable = '';
    const pageImage =
      !thumbnail && page?.imageUrl
        ? await load(page.imageUrl, 'image', call).catch((error: unknown) => {
            if (error instanceof FetchError) unreachable = error.message;
            return undefined;
          })
        : undefined;
    const image = thumbnail ? await load(thumbnail, 'image', call) : pageImage;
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
      const why = unreachable ? `: the page's own could not be loaded. ${sentence(unreachable)}` : `${page ? ': the page offers none that LinkedIn takes' : ''}.`;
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
    const post = await prepare(args, call);
    const { images = [], document, video, article } = post;
    const files = [...images.map(({ media }) => media), document?.media, video?.media, article?.thumbnail].filter((file) => file !== undefined);
    checkUploadedFor(args.organization ? pageUrn(args.organization) : undefined, files);
    return post;
  };

  const prepare = async (args: PostArguments, call: Call): Promise<PreparedPost> => {
    const { reserve } = call;
    checkOneAttachment(args);
    if (args.organization) {
      pageUrn(args.organization);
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
        const media = await load(source, 'image', call);
        size += media.data.length;
        if (mode === 'remote' && size > MAX_REMOTE_IMAGES_BYTES) {
          throw new UserInputError(`The images are larger than ${MAX_REMOTE_IMAGES_BYTES / 1024 / 1024} MB together. Use fewer or smaller ones.`);
        }
        return { media, altText: given(altText) };
      });
      loaded(images.map(({ media }) => media.data), COPIES.image);
      images.forEach(({ media }, index) => warnings.push(...pixelWarning(media, imageName(index, images.length))));
      warnings.push(...altTextWarning(images));
      return { attachment: images.length === 1 ? 'image' : 'images', images, warnings };
    }
    if (args.document) {
      const loaded = await reserve(maxMediaBytes('document', sources) * (1 + COPIES.document));
      const media = await load(args.document.source, 'document', call);
      loaded([media.data], COPIES.document);
      warnings.push(...passwordWarning(media));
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
      const captions = captionsSource ? await load(captionsSource, 'captions', call) : undefined;
      if (captions) captions.data = utf8Captions(captions.data);
      const thumbnail = thumbnailSource ? await load(thumbnailSource, 'image', call) : undefined;
      if (thumbnail) warnings.push(...pixelWarning(thumbnail, "The video's thumbnail"));
      const media = await load(args.video.source, 'video', call);
      if (media.uploaded && (captions || thumbnail)) {
        throw new UserInputError('Captions and a thumbnail have to go to LinkedIn together with the video, which has been uploaded already. Leave them out, or pass a link to the video.');
      }
      if (thumbnail?.uploaded) throw new UserInputError("A video's thumbnail can't come from the upload page. Pass a link to it.");
      // The thumbnail twice, for the copy made to send it.
      loaded([media, captions, thumbnail, thumbnail].flatMap((file) => file?.data ?? []), COPIES.video);
      const size = megabytes(sizeOf(media));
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
    const repost = given(args.repost);
    if (repost !== undefined) {
      const repostOf = parseWholePost(repost, "LinkedIn can't repost comments.");
      if (repostOf.startsWith('urn:li:activity:')) {
        warnings.push(`LinkedIn may refuse to repost ${repostOf}, as it needs the post's share or ugcPost URN. ${EMBED_HINT}`);
      }
      return { attachment: 'repost', repostOf, warnings };
    }
    if (args.article) {
      const card = await prepareCard(args.article, call);
      return { attachment: 'article', article: card.article, warnings: [...warnings, ...card.warnings] };
    }
    if (hasLink(args.text)) warnings.push(`${en.noCard} To show one, also pass the link as article.url.`);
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

  return { preparePost, uploadAttachment };
}
