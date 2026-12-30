import { formatName, type LoadedMedia, sizeOf } from '../linkedin/media.js';
import { postUrl } from '../linkedin/urn.js';
import { oneLine } from './approval.js';
import { imageName, type PreparedPost } from './attachments.js';

/** The most characters of a file's name in a question to the user, and of those of several images together: apps show 4,000 in all, of which the post's text can take 3,000. */
const NAME_CHARACTERS = 60;
const LISTED_NAMES_CHARACTERS = 320;
/** The same for where files are: their folder, or the host of the link to them. */
const PLACE_CHARACTERS = 100;
/** The most places named; of more, the others are only counted. */
const LISTED_PLACES = 3;

/** `name` with at most `longest` characters: without its middle, and with more of its end than of its start, as the names of photos and screenshots differ there. */
function shortened(name: string, longest: number): string {
  const characters = [...name];
  if (characters.length <= longest) return name;
  const start = Math.floor((longest - 1) / 3);
  return `${characters.slice(0, start).join('')}…${characters.slice(start + 1 - longest).join('')}`;
}

/** Says where files are, as their names alone don't tell which of two they are, or whose: from /home/ada/Downloads. */
function describePlaces(files: LoadedMedia[]): string {
  const places = [...new Set(files.flatMap(({ place }) => place ?? []))];
  if (places.length === 0) return '';
  const named = places.slice(0, LISTED_PLACES).map((place) => shortened(oneLine(place), Math.floor(PLACE_CHARACTERS / Math.min(places.length, LISTED_PLACES))));
  const others = places.length - named.length;
  if (others > 0) named.push(`${others} other place${others === 1 ? '' : 's'}`);
  return ` from ${named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`}`;
}

/** Tells a file from another for the user: "photo.png" (PNG, 340 KB). */
function describeFile(media: LoadedMedia, longest = NAME_CHARACTERS): string {
  // Whoever serves the file names it.
  const shown = shortened(oneLine(media.filename ?? ''), longest);
  const bytes = sizeOf(media);
  const kilobytes = Math.max(1, Math.round(bytes / 1024));
  const size = kilobytes < 1024 ? `${kilobytes} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${shown && `"${shown}" `}(${formatName(media)}, ${size})`;
}

/** The same with where it is: "photo.png" (PNG, 340 KB) from /home/ada/Downloads. */
const describePlaced = (media: LoadedMedia) => `${describeFile(media)}${describePlaces([media])}`;

/** What the post calls a file or a link, which is published too, and may say something else than the file's own name. */
const titled = (title: string | undefined) => (title === undefined ? '' : `, titled "${oneLine(title)}"`);

/** What a post has besides its text, for the question whether to publish it. */
export function describeAttachment({ images, document, video, poll, repostOf, article }: PreparedPost): string {
  if (images?.length === 1) return `With the image ${describePlaced(images[0]!.media)}.`;
  if (images) {
    const longest = Math.min(NAME_CHARACTERS, Math.floor(LISTED_NAMES_CHARACTERS / images.length));
    const files = images.map(({ media }) => media);
    return `With ${images.length} images${describePlaces(files)}: ${files.map((media) => describeFile(media, longest)).join(', ')}.`;
  }
  if (document) return `With the document ${describePlaced(document.media)}${titled(document.title)}.`;
  if (video) {
    const { captions, thumbnail } = video;
    const extras = [captions && `the captions ${describePlaced(captions)}`, thumbnail && `the thumbnail ${describePlaced(thumbnail)}`].filter(Boolean);
    return `With the video ${describePlaced(video.media)}${titled(video.title)}${extras.length > 0 ? `, with ${extras.join(' and ')}` : ''}.`;
  }
  if (poll) return `With a poll for ${poll.days} day${poll.days === 1 ? '' : 's'}: ${oneLine(poll.question)} (${poll.options.map(oneLine).join(' / ')})`;
  if (repostOf) return `Reposting ${postUrl(repostOf)}`;
  if (article) {
    const image = article.thumbnail ? `the preview image ${describePlaced(article.thumbnail)}` : 'no preview image';
    return `With a link to ${article.url}${titled(article.title)}, and ${image}.`;
  }
  return '';
}

/** What a link's card, and the images to those who can't see them, are described as: published too, and written by the page or Claude, so the user should know. */
export function descriptions({ images = [], article }: PreparedPost): string[] {
  const altTexts = images.flatMap(({ altText }, index) =>
    altText ? [`${imageName(index, images.length)} is described to screen readers as "${altText}".`] : [],
  );
  return article?.description ? [`The link preview is described as "${article.description}".`] : altTexts;
}
