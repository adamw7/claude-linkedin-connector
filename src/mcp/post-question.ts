import { formatName } from '../linkedin/formats.js';
import { type LoadedMedia, sizeOf } from '../linkedin/media.js';
import { postUrl } from '../linkedin/urn.js';
import { oneLine } from './approval.js';
import type { PreparedPost } from './attachments.js';
import type { Wording } from './wording/index.js';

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

/** A list in words: a, b and c. */
const listed = (words: Wording, items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${words.and} ${items.at(-1)}`);

/** Says where files are, as their names alone don't tell which of two they are, or whose: from /home/ada/Downloads. */
function describePlaces(words: Wording, files: LoadedMedia[]): string {
  const places = [...new Set(files.flatMap(({ place, uploaded }) => (uploaded ? words.uploadPage : (place ?? []))))];
  if (places.length === 0) return '';
  const named = places.slice(0, LISTED_PLACES).map((place) => shortened(oneLine(place), Math.floor(PLACE_CHARACTERS / Math.min(places.length, LISTED_PLACES))));
  const others = places.length - named.length;
  if (others > 0) named.push(words.otherPlaces(others));
  return words.from(listed(words, named));
}

/** Tells a file from another for the user: "photo.png" (PNG, 340 KB). */
function describeFile(words: Wording, media: LoadedMedia, longest = NAME_CHARACTERS): string {
  // Whoever serves the file names it.
  const shown = shortened(oneLine(media.filename ?? ''), longest);
  const bytes = sizeOf(media);
  const kilobytes = Math.max(1, Math.round(bytes / 1024));
  const megabytes = (bytes / 1024 / 1024).toLocaleString(words.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const format = media.convertedFrom === undefined ? formatName(media) : words.converted(media.convertedFrom, formatName(media));
  return `${shown && `"${shown}" `}(${format}, ${kilobytes < 1024 ? `${kilobytes} KB` : `${megabytes} MB`})`;
}

/** A file with where it is: "photo.png" (PNG, 340 KB) from /home/ada/Downloads. */
export const placedFile = (words: Wording, media: LoadedMedia): string => `${describeFile(words, media)}${describePlaces(words, [media])}`;

/** What a post has besides its text, for the question whether to publish it. */
export function describeAttachment(words: Wording, { images, document, video, poll, repostOf, article }: PreparedPost): string {
  const placed = (media: LoadedMedia) => placedFile(words, media);
  /** With what the post calls it, which is published too, and may say something else than the file's own name. */
  const titled = (what: string, title: string | undefined) => (title === undefined ? what : `${what}${words.titled(oneLine(title))}`);
  if (images?.length === 1) return words.withImage(placed(images[0]!.media));
  if (images) {
    const longest = Math.min(NAME_CHARACTERS, Math.floor(LISTED_NAMES_CHARACTERS / images.length));
    const files = images.map(({ media }) => media);
    return words.withImages(images.length, describePlaces(words, files), files.map((media) => describeFile(words, media, longest)).join(', '));
  }
  if (document) return words.withDocument(titled(placed(document.media), document.title));
  if (video) {
    const { captions, thumbnail } = video;
    const extras = [...(captions ? [words.captions(placed(captions))] : []), ...(thumbnail ? [words.thumbnail(placed(thumbnail))] : [])];
    return words.withVideo(titled(placed(video.media), video.title), listed(words, extras));
  }
  if (poll) return words.withPoll(poll.days, oneLine(poll.question), poll.options.map(oneLine).join(' / '));
  if (repostOf) return words.repost(postUrl(repostOf));
  if (article) return words.withLink(titled(article.url, article.title), article.thumbnail && placed(article.thumbnail));
  return '';
}

/** What a link's card, and the images to those who can't see them, are described as: published too, and written by the page or Claude, so the user should know. */
export function descriptions(words: Wording, { images = [], article }: PreparedPost): string[] {
  const altTexts = images.flatMap(({ altText }, index) => (altText ? [words.imageDescribed(images.length === 1 ? undefined : index + 1, oneLine(altText))] : []));
  return article?.description ? [words.linkDescribed(oneLine(article.description))] : altTexts;
}
