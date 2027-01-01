import { basename } from 'node:path';
import { UserInputError } from '../errors.js';
import { decodePercent } from '../html.js';
import { safeFetch } from '../net/safe-fetch.js';
import type { ConvertedImages } from './converted-images.js';
import type { Download } from './downloads.js';
import { CONVERT, CONVERTIBLE, convertibleFormat, identifyUnsupported, KINDS, MB, type MediaKind } from './formats.js';
import { convertImage, type ConvertibleFormat, TooManyPixelsError } from './images.js';
import { readLocalFile } from './local-files.js';
import { mp4Seconds } from './mp4.js';
import { pdfPages } from './pdf.js';

/** A file's size in whole MB, rounded up. */
export const megabytes = (bytes: number): number => Math.ceil(bytes / MB);

/** On a remote server, which holds the media of everyone it serves. */
const MAX_REMOTE_VIDEO_BYTES = 100 * MB;

/** The largest file of a kind taken, in bytes; `localFileDirs` is undefined on a remote server. */
export function maxMediaBytes(kind: MediaKind, { localFileDirs }: Pick<MediaSourceOptions, 'localFileDirs'>): number {
  return kind === 'video' && localFileDirs === undefined ? MAX_REMOTE_VIDEO_BYTES : KINDS[kind].maxBytes;
}

export interface LoadedMedia {
  data: Buffer;
  mimeType: string;
  /** What it was before it was converted to a format LinkedIn takes. */
  convertedFrom?: string;
  /** File name from the path, or from the download (its Content-Disposition, else its URL), when there is one. */
  filename?: string;
  /** Where it is: the folder of a local file, or the host of the link to it; none for a data: URI. */
  place?: string;
  /** Set when the file is on LinkedIn already, uploaded for `owner` to publish: `data` is empty then, and it has `size` bytes. */
  uploaded?: { urn: string; owner: string; size: number };
}

/** How many bytes a file has, wherever it is. */
export const sizeOf = ({ data, uploaded }: Pick<LoadedMedia, 'data' | 'uploaded'>): number => uploaded?.size ?? data.length;

export interface MediaSourceOptions {
  /**
   * Folders local file paths may point into (stdio mode only: a remote server must never read its own disk).
   * Undefined forbids local files altogether.
   */
  localFileDirs?: string[];
  allowPrivateNetwork?: boolean;
  /** Keeps the images that were converted, for when the same ones are loaded again. */
  convertedImages?: ConvertedImages;
  /** Downloads files instead of `safeFetch`, such as by keeping them for when the same ones are loaded again. */
  fetch?: Download;
  /** Stops a download when aborted. */
  signal?: AbortSignal;
  cwd?: string;
  home?: string;
}

/**
 * The file name a Content-Disposition header gives (RFC 6266), preferring `filename*` (RFC 8187). Download links of
 * cloud drives end in a path such as /download (Google Drive) or /file (Dropbox) instead, so only this names the file.
 * Some sites leave out the quotes a name with spaces needs, so without them it goes on up to the next parameter.
 */
function dispositionFilename(header = ''): string | undefined {
  const extended = /\bfilename\*\s*=\s*utf-8'[^']*'([^\s;][^;]*)/i.exec(header)?.[1];
  const plain = /\bfilename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;][^;]*))/i.exec(header);
  // When the extended one isn't valid UTF-8 after all, the plain filename may do.
  const name = (extended && decodePercent(extended)) || (plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]);
  return name ? nameOnly(name.trim()) : undefined;
}

/** The file's name in what a site calls it, which can be a path, as on Windows; undefined if that leaves nothing. */
function nameOnly(name: string): string | undefined {
  return basename(name.replaceAll('\\', '/')) || undefined;
}

type SourceFile = Omit<LoadedMedia, 'mimeType'>;

/** The content of a base64 data: URI; undefined for a source that is no data: URI. */
function readDataUri(source: string, maxBytes: number, noun: string): Buffer | undefined {
  // The media type may carry parameters (`data:text/csv;charset=utf-8;base64,…`); `;base64` comes last.
  const uri = /^data:[^,]*?(;base64)?,(.*)$/is.exec(source);
  if (!uri) return undefined;
  if (!uri[1]) throw new UserInputError('Only base64-encoded data: URIs are supported.');
  // Some encode the +, / and = of base64, as in other URIs. Buffer would skip the % and read on, for a file that is
  // damaged but starts like a whole one.
  const base64 = uri[2]!.includes('%') ? decodePercent(uri[2]!) : uri[2]!;
  if (base64 === undefined) {
    throw new UserInputError(`The data: URI of the ${noun} is damaged: it has a "%" that encodes nothing. Pass the whole URI again.`);
  }
  const data = Buffer.from(base64, 'base64');
  if (data.length > maxBytes) throw new UserInputError(`The ${noun} is larger than ${maxBytes / MB} MB.`);
  return data;
}

async function download(url: string, maxBytes: number, { allowPrivateNetwork, signal, fetch = safeFetch }: MediaSourceOptions): Promise<SourceFile> {
  const result = await fetch(url, { maxBytes, timeoutMs: 60_000, allowPrivateNetwork, signal });
  const name = basename(new URL(result.url).pathname);
  // A `%` that doesn't start an escape (e.g. `100%.png`) is kept as is rather than failing the download. An escaped
  // slash (%2F), as in links to files in cloud storage, only shows once decoded.
  const filename = dispositionFilename(result.contentDisposition) ?? nameOnly(decodePercent(name) ?? name);
  // Of the link that was given, which the user may know, and not of what it redirects to.
  return { data: result.data, filename, place: new URL(url).host };
}

/** Reads up to `maxBytes` from a local path (when allowed), an http(s) URL or a base64 data: URI. */
export async function readSource(source: string, maxBytes: number, noun: string, options: MediaSourceOptions): Promise<SourceFile> {
  const trimmed = source.trim();
  // An empty path would name the working directory.
  if (!trimmed) throw new UserInputError(`No ${noun} was given: its name, path or link is empty.`);
  const data = readDataUri(trimmed, maxBytes, noun);
  if (data) return { data };
  if (/^https?:\/\//i.test(trimmed)) return download(trimmed, maxBytes, options);
  if (options.localFileDirs === undefined) {
    throw new UserInputError(`"${source}" is not an http(s) URL or base64 data: URI. Local files cannot be read by a remote connector.`);
  }
  return readLocalFile(trimmed, maxBytes, options.localFileDirs, options);
}

/**
 * Loads an image, document, video or captions from a local path (stdio mode), an http(s) URL
 * or a base64 data: URI, and verifies from its bytes that it is a format
 * LinkedIn accepts, so arbitrary files can never be uploaded.
 */
export async function loadMedia(source: string, kind: MediaKind, options: MediaSourceOptions): Promise<LoadedMedia> {
  return checkMedia(await readSource(source, maxMediaBytes(kind, options), KINDS[kind].noun, options), shorten(source), kind, options);
}

type ConversionOptions = Pick<MediaSourceOptions, 'localFileDirs' | 'convertedImages' | 'signal'>;

/** Verifies that `file`, which messages call `name`, is of a format LinkedIn accepts; images in some others are converted to one. */
export async function checkMedia(file: SourceFile, name: string, kind: MediaKind, options: ConversionOptions): Promise<LoadedMedia> {
  const mimeType = KINDS[kind].sniff(file.data);
  if (mimeType) {
    checkLength(file.data, name, mimeType);
    return { ...file, mimeType };
  }
  const convertible = kind === 'image' ? convertibleFormat(file.data) : undefined;
  if (convertible) return { ...file, ...(await converted(file.data, name, convertible, options)) };
  const actual = identifyUnsupported(file.data);
  throw new UserInputError(`"${name}" is ${actual ? `${actual.what}, ` : ''}not ${KINDS[kind].expected}.${actual ? ` ${actual.fix}` : ''}`);
}

/** The most pages LinkedIn takes in a document, and how many seconds long a video has to be and may be. */
const MAX_PAGES = 300;
const MIN_VIDEO_SECONDS = 3;
const MAX_VIDEO_SECONDS = 30 * 60;

/** Refuses documents and videos that LinkedIn would only refuse once they are uploaded, after the user has approved the post. */
function checkLength(data: Buffer, name: string, mimeType: string): void {
  if (mimeType === 'application/pdf') {
    const pages = pdfPages(data) ?? 0;
    if (pages > MAX_PAGES) throw new UserInputError(`"${name}" has ${pages} pages, and LinkedIn takes ${MAX_PAGES} at most. Save the ones to show as a PDF of their own.`);
  }
  if (mimeType === 'video/mp4') {
    // To the nearest second, as LinkedIn doesn't say how exactly it measures.
    const seconds = Math.round(mp4Seconds(data) ?? MIN_VIDEO_SECONDS);
    if (seconds >= MIN_VIDEO_SECONDS && seconds <= MAX_VIDEO_SECONDS) return;
    const lasts = seconds < MIN_VIDEO_SECONDS ? `less than ${MIN_VIDEO_SECONDS} seconds` : `${Math.ceil(seconds / 60)} minutes`;
    throw new UserInputError(`"${name}" lasts ${lasts}, and LinkedIn takes videos of ${MIN_VIDEO_SECONDS} seconds to ${MAX_VIDEO_SECONDS / 60} minutes. Use a ${seconds < MIN_VIDEO_SECONDS ? 'longer' : 'shorter'} one.`);
  }
}

/** The most pixels an image may have to be converted: that takes about 30 bytes of memory for each, and a remote server has little to spare. */
const MAX_CONVERTED_PIXELS = 50_000_000;
/** Decoding AVIF takes half as much again. */
const MAX_REMOTE_CONVERTED_PIXELS: Record<ConvertibleFormat, number> = { heic: 12_500_000, webp: 12_500_000, avif: 8_300_000 };

async function converted(
  data: Buffer,
  name: string,
  format: ConvertibleFormat,
  { localFileDirs, convertedImages, signal }: ConversionOptions,
): Promise<Pick<LoadedMedia, 'data' | 'mimeType' | 'convertedFrom'>> {
  const { name: convertedFrom, what } = CONVERTIBLE[format];
  const remote = localFileDirs === undefined;
  const maxPixels = remote ? MAX_REMOTE_CONVERTED_PIXELS[format] : MAX_CONVERTED_PIXELS;
  const convert = () => convertImage(data, format, maxPixels, { alone: remote, signal });
  const image = await (convertedImages ? convertedImages.of(data, convert) : convert()).catch((error: unknown) => {
    signal?.throwIfAborted();
    const why =
      error instanceof TooManyPixelsError
        ? `has ${Math.round(error.pixels / 1e6)} megapixels, and the connector converts images of up to ${Math.floor(maxPixels / 1e6)}`
        : `couldn't be converted (${(error as Error).message})`;
    throw new UserInputError(`"${name}" is ${what}, which LinkedIn doesn't take. It ${why}. ${CONVERT}`);
  });
  const { maxBytes } = KINDS.image;
  if (image.data.length > maxBytes) {
    throw new UserInputError(`"${name}" is ${what}, which LinkedIn doesn't take, and is larger than ${maxBytes / MB} MB when converted. Save a smaller copy as JPEG first.`);
  }
  return { ...image, convertedFrom };
}

/**
 * Keeps the start of a long data: URI (its media type) and the end of a long path or URL (the file name), without
 * the half of an emoji that the cut may leave there.
 */
function shorten(source: string): string {
  if (source.length <= 80) return source;
  return /^data:/i.test(source) ? `${source.slice(0, 77)}...` : `...${source.slice(-77).replace(/^[\udc00-\udfff]/, '')}`;
}
