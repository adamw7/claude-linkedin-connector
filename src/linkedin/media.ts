import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserInputError } from '../errors.js';
import { decodePercent } from '../html.js';
import { safeFetch } from '../net/safe-fetch.js';
import { DENIED_HINT, expandHome, isDenied, isInside, isNetworkPath, newestFiles, unsearchedFolders } from '../paths.js';
import { foldText, matchesWords } from './connections.js';
import type { ConvertedImages } from './converted-images.js';
import type { Download } from './downloads.js';
import { convertImage, type ConvertibleFormat, TooManyPixelsError } from './images.js';
import { mp4Seconds } from './mp4.js';
import { pdfPages } from './pdf.js';
import { markedEncoding, straightApostrophes } from './text.js';
import { zipPaths } from './zip.js';

export type MediaKind = 'image' | 'document' | 'video' | 'captions';

const MB = 1024 * 1024;
/** `noun` is what messages call a file of that kind, and `place` where a post takes it, for one given in the wrong place. */
const KINDS: Record<MediaKind, { noun: string; maxBytes: number; sniff: (data: Uint8Array) => string | undefined; expected: string; place: string }> = {
  image: { noun: 'image', maxBytes: 20 * MB, sniff: sniffImage, expected: 'a JPEG, PNG or GIF image', place: 'under images' },
  document: { noun: 'document', maxBytes: 100 * MB, sniff: sniffDocument, expected: 'a PDF, DOC, DOCX, PPT or PPTX document', place: "as the post's document" },
  // LinkedIn takes larger videos, but one is held in memory, and has to be uploaded before Claude gives up on the tool call.
  video: { noun: 'video', maxBytes: 200 * MB, sniff: sniffVideo, expected: 'an MP4 video', place: "as the post's video" },
  // LinkedIn names no limit. Half an hour of speech, the longest video it takes, is well under 100 KB.
  captions: { noun: 'captions file', maxBytes: MB, sniff: sniffCaptions, expected: 'an SRT captions file', place: 'as captions, with the video they are for' },
};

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

/** How many files with similar names an error about a missing one lists. */
const MAX_SIMILAR_FILES = 5;

/** Identifies the image formats LinkedIn accepts from their magic bytes. */
export function sniffImage(data: Uint8Array): string | undefined {
  const head = Buffer.from(data.subarray(0, 8)).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  return undefined;
}

/** Files in legacy binary Office format, which holds several others inside, each under a name. */
const isOle = (data: Buffer): boolean => data.toString('latin1', 0, 8) === '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1';
/** Whether a file in that format has one of this name in it. The rest of the room for a name is empty, which tells it from text. */
const oleHas = (data: Buffer, name: string): boolean => data.includes(Buffer.from(name.padEnd(name.length + 4, '\0'), 'utf16le'));

/** What a file in that format is, when it is nothing LinkedIn takes. A Word or PowerPoint file can have a spreadsheet in it. */
function otherOleFormat(data: Buffer): { what: string; fix: string } | undefined {
  if (!isOle(data) || oleHas(data, 'WordDocument') || oleHas(data, 'PowerPoint Document')) return undefined;
  // Newer Office files are put into this format to encrypt them.
  if (oleHas(data, 'EncryptedPackage')) return { what: 'an Office file with a password', fix: 'Save it without the password first, or export it as PDF.' };
  // The latter up to Excel 95.
  return oleHas(data, 'Workbook') || oleHas(data, 'Book') ? { what: 'an Excel spreadsheet', fix: EXPORT_PDF } : undefined;
}

/** Whether a zip archive has a file in the folder `folder`, not counting archives in it, such as a Word file in a presentation. */
const zipHas = (data: Buffer, folder: string): boolean => zipPaths(data)?.some((path) => path.startsWith(folder)) ?? data.includes(folder);

/** Identifies the document formats LinkedIn accepts from their content. */
export function sniffDocument(data: Uint8Array): string | undefined {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const head = buffer.subarray(0, 5).toString('latin1');
  if (head === '%PDF-') return 'application/pdf';
  // DOC or PPT; LinkedIn determines which on its side.
  if (isOle(buffer)) return otherOleFormat(buffer) ? undefined : 'application/x-ole-storage';
  if (head.startsWith('PK\x03\x04') && buffer.includes('[Content_Types].xml')) {
    if (zipHas(buffer, 'word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (zipHas(buffer, 'ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  return undefined;
}

/** More than any file lists formats in. */
const MAX_FTYP_BYTES = 1024;

/**
 * The formats an ISO media file (MP4, MOV, HEIC, AVIF) names in the `ftyp` box it starts with: its own first, then those
 * it can also be read as. Empty for other files.
 */
function isoBrands(data: Uint8Array): string[] {
  const head = Buffer.from(data.subarray(0, MAX_FTYP_BYTES));
  if (head.length < 12 || head.toString('latin1', 4, 8) !== 'ftyp') return [];
  const brands = [head.toString('latin1', 8, 12)];
  // After the format's version, up to the end of the box.
  const end = Math.min(head.readUInt32BE(0), head.length);
  for (let at = 16; at + 4 <= end; at += 4) brands.push(head.toString('latin1', at, at + 4));
  return brands;
}

const MP4_BRAND = /^(isom|iso\d|mp4[12]|avc1|M4V.|mmp4|dash|MSNV)$/;
/** Audio, and Canon's RAW photos. */
const NO_VIDEO_BRAND = /^(M4[ABP] |crx )$/;

/**
 * Identifies MP4, the video format LinkedIn accepts, from its magic bytes. Cameras name formats of their own (Sony's XAVC)
 * and list MP4 among those the file can be read as; so do some files that are no such video, which their own format tells.
 */
function sniffVideo(data: Uint8Array): string | undefined {
  const [brand, ...compatible] = isoBrands(data);
  if (brand === undefined || NO_VIDEO_BRAND.test(brand) || otherIsoFormat(brand)) return undefined;
  return [brand, ...compatible].some((name) => MP4_BRAND.test(name)) ? 'video/mp4' : undefined;
}

/**
 * What a text file holds, by its byte order mark, or as UTF-8 or else Windows-1252, in which older programs save. `partial`
 * when `data` is only its start, which may end in the middle of a character.
 */
function decodeText(data: Uint8Array, partial = false): string {
  const marked = markedEncoding(Buffer.from(data.subarray(0, 3)));
  if (marked) return new TextDecoder(marked).decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: partial });
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

const CUE_TIME = String.raw`\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}`;
/** The first caption: its number, which some programs leave out, and when it shows. */
const FIRST_CUE = new RegExp(String.raw`^\s*(?:\d+[ \t]*\r?\n)?[ \t]*${CUE_TIME}[ \t]*-->[ \t]*${CUE_TIME}`);

/** Identifies SRT, the captions format LinkedIn accepts, by its first caption: any other text file must never be uploaded as one. */
export function sniffCaptions(data: Uint8Array): string | undefined {
  return FIRST_CUE.test(decodeText(data.subarray(0, 1024), true)) ? 'application/x-subrip' : undefined;
}

/** Captions as UTF-8, whatever a program saved them in: LinkedIn isn't told the encoding. */
export const utf8Captions = (data: Buffer): Buffer => Buffer.from(decodeText(data), 'utf8');

/** LinkedIn takes images with fewer pixels than this. */
export const MAX_IMAGE_PIXELS = 36_152_320;

/** How many pixels a JPEG, PNG or GIF says it has; undefined when that can't be found. */
export function imagePixels(data: Buffer): number | undefined {
  const type = sniffImage(data);
  if (type === 'image/png') return data.length >= 24 ? data.readUInt32BE(16) * data.readUInt32BE(20) : undefined;
  if (type === 'image/gif') return data.length >= 10 ? data.readUInt16LE(6) * data.readUInt16LE(8) : undefined;
  if (type !== 'image/jpeg') return undefined;
  // A JPEG is a row of segments, one of which, the "start of frame", has the size.
  for (let at = 2; at + 9 <= data.length && data[at] === 0xff; ) {
    const marker = data[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return data.readUInt16BE(at + 5) * data.readUInt16BE(at + 7);
    // Any number of 0xff may come before a marker.
    at += marker === 0xff ? 1 : 2 + data.readUInt16BE(at + 2);
  }
  return undefined;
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

/** The local path a file: URL names; one with a host (a network share) or an encoded slash names none. */
function fileUrlPath(url: string): string {
  try {
    return fileURLToPath(url);
  } catch (error) {
    throw new UserInputError(`"${url}" is not a local file URL (${(error as Error).message}). Pass the file's path instead.`);
  }
}

/** Whether `path` lies in one of `dirs` as it is spelled: a link there may still lead outside, see {@link inAllowedDir}. */
const spelledInside = (path: string, dirs: string[]): boolean => dirs.some((dir) => isInside(resolve(dir), path));

/** Whether `path` (already resolved) lies in one of `dirs`, comparing real paths so symlinks can't lead outside. */
async function inAllowedDir(path: string, dirs: string[]): Promise<boolean> {
  const real = await Promise.all(dirs.map((dir) => realpath(dir).catch(() => undefined)));
  return real.some((dir) => dir !== undefined && isInside(dir, path));
}

/** The real path of the folder `path` is in; undefined when it isn't there, or not in one of `dirs`. */
async function allowedFolder(path: string, dirs: string[]): Promise<string | undefined> {
  const folder = await realpath(dirname(path)).catch(() => undefined);
  return folder !== undefined && (await inAllowedDir(folder, dirs)) ? folder : undefined;
}

/** A file name as people, and Claude, type it: with ordinary spaces and apostrophes, and accents in one form. */
function typedName(name: string): string {
  return straightApostrophes(name).normalize('NFC').replace(/\s/g, ' ');
}

/**
 * The one file in the folder of `path` whose name looks the same as the one typed, for a name that can't be typed as
 * it is: macOS puts a narrow no-break space before the AM or PM in "Screenshot 2026-12-20 at 3.15.02 PM.png".
 * Undefined without looking when the folder isn't in one of `dirs`.
 */
async function lookAlike(path: string, dirs: string[]): Promise<string | undefined> {
  const folder = await allowedFolder(path, dirs);
  if (folder === undefined) return undefined;
  const wanted = typedName(basename(path));
  const names = (await readdir(folder).catch(() => [])).filter((name) => typedName(name) === wanted);
  return names.length === 1 ? join(dirname(path), names[0]!) : undefined;
}

/** The words of a file name without its extension: "Q3_results (1).pdf" is "q3 results 1". */
function nameWords(name: string): string {
  return foldText(basename(name, extname(name)))
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/**
 * For the error about a file that isn't there: the files one of whose name and the wanted name has all words of the
 * other ("slides.pdf" was "Slides-final.pdf"), newest first. Looks directly in `dirs` and in the folder of `path` if
 * it is inside one of them, so it tells nothing about other folders. Empty when there are none.
 */
async function similarFiles(path: string, dirs: string[]): Promise<string> {
  const wanted = nameWords(path);
  if (!wanted) return '';
  const folders = new Set(dirs.map((dir) => resolve(dir)));
  if (await allowedFolder(path, dirs)) folders.add(resolve(dirname(path)));
  const similar: string[] = [];
  for (const folder of folders) {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const words = nameWords(entry.name);
      if (entry.isFile() && words && (matchesWords(words, wanted) || matchesWords(wanted, words))) similar.push(join(folder, entry.name));
    }
  }
  const newest = (await newestFiles(similar)).slice(0, MAX_SIMILAR_FILES);
  return newest.length > 0 ? ` Files with similar names: ${newest.join(', ')}. Check with the user before using one of them.` : '';
}

const describeFolders = (dirs: string[]): string => `the folders this connector may read files from (${dirs.join(', ') || 'none'})`;

/**
 * The file a relative path such as "photo.jpg" or "Downloads/photo.jpg" names. The working directory comes first, as
 * Claude Code starts the server in the project; but Claude Desktop starts it in /, so otherwise the one file by that
 * path in the allowed folders, or under the home folder, is meant. Names that only look the same count when no file has
 * exactly that one. Nothing outside the folders is looked at.
 */
async function locate(path: string, dirs: string[], cwd: string, home: string): Promise<string> {
  /** The real path of an existing candidate inside the folders. */
  const existing = async (candidate: string) => (spelledInside(candidate, dirs) ? realpath(candidate).catch(() => undefined) : undefined);
  const inCwd = resolve(cwd, path);
  const elsewhere = [home, ...dirs].map((base) => resolve(base, path));
  for (const spelled of [async (candidate: string) => candidate, (candidate: string) => lookAlike(candidate, dirs)]) {
    const here = await spelled(inCwd);
    if (here !== undefined && (await existing(here)) !== undefined) return here;
    // By real path, so a folder listed twice, or linked from another, doesn't make the file look ambiguous.
    const found = new Map<string, string>();
    for (const base of elsewhere) {
      const candidate = await spelled(base);
      const real = candidate && (await existing(candidate));
      if (candidate && real && !found.has(real)) found.set(real, candidate);
    }
    const matches = [...found.values()];
    if (matches.length > 1) {
      throw new UserInputError(`"${path}" matches more than one file: ${matches.join(', ')}. Pass the full path of the one you mean.`);
    }
    if (matches.length === 1) return matches[0]!;
  }
  const notFound = `Cannot find "${path}" in ${describeFolders(dirs)}.${await unsearchedFolders(dirs)}${await similarFiles(inCwd, dirs)}`;
  throw new UserInputError(`${notFound} If it is somewhere else, pass its full path.`);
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

/** The error about a file outside `dirs`, which says how to have it read all the same. */
function outsideFolders(file: string, dirs: string[], home: string): UserInputError {
  const folder = dirname(file);
  // Allowing the home folder, or one holding it such as /, would let a page Claude reads get any of the user's files posted.
  if (isInside(folder, home)) {
    return new UserInputError(
      `${file} is outside ${describeFolders(dirs)}. Move or copy the file into one of them: allowing ${folder} would let the connector read every file in your home folder.`,
    );
  }
  return new UserInputError(
    `${file} is outside ${describeFolders(dirs)}. Move the file into one of them, or allow its folder by setting ` +
      `"Folders for local files" (LINKEDIN_FILE_DIRS) to ${[...dirs, folder].join(',')}: ` +
      'the setting replaces the folders allowed now rather than adding to them, so this keeps them.',
  );
}

/** Reads up to `maxBytes` from the file a path or file: URL names, if it is in one of `dirs`. */
async function readLocalFile(source: string, maxBytes: number, dirs: string[], options: MediaSourceOptions): Promise<SourceFile> {
  const path = /^file:\/\//i.test(source) ? fileUrlPath(source) : expandHome(source);
  const home = options.home ?? homedir();
  // Not even looked at: whoever wrote what Claude reads could make the computer connect to theirs.
  if (isNetworkPath(path) && !spelledInside(path, dirs)) throw outsideFolders(path, dirs, home);
  const absolute = isAbsolute(path)
    ? await realpath(path).then(() => path, async () => (await lookAlike(path, dirs)) ?? path)
    : await locate(path, dirs, options.cwd ?? process.cwd(), home);
  const lexicallyInside = spelledInside(absolute, dirs);
  try {
    const real = await realpath(absolute);
    // Checked before anything else about the file, so a path outside the folders reveals nothing about it.
    if (!(await inAllowedDir(real, dirs))) {
      if (!lexicallyInside) throw outsideFolders(absolute, dirs, home);
      // Allowing its folder wouldn't help: it is allowed, but the path leads out of it.
      throw new UserInputError(`${absolute} links to a file outside ${describeFolders(dirs)}. Move or copy the file itself into one of them.`);
    }
    const info = await stat(real);
    if (!info.isFile()) throw new UserInputError(`${absolute} is not a file.`);
    if (info.size > maxBytes) throw new UserInputError(`${absolute} is larger than ${maxBytes / MB} MB.`);
    return { data: await readFile(real), filename: basename(absolute), place: dirname(absolute) };
  } catch (error) {
    if (error instanceof UserInputError) throw error;
    // Not even whether it exists.
    if (!lexicallyInside) throw outsideFolders(absolute, dirs, home);
    if (isDenied(error)) throw new UserInputError(`Cannot read ${absolute}: permission denied. ${DENIED_HINT}`);
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT') throw new UserInputError(`Cannot read ${absolute}: ${message}.`);
    throw new UserInputError(`Cannot read ${absolute}: the file does not exist.${await similarFiles(absolute, dirs)}`);
  }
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

const CONVERTIBLE: Record<ConvertibleFormat, { name: string; what: string }> = {
  heic: { name: 'HEIC', what: 'a HEIC image' },
  avif: { name: 'AVIF', what: 'an AVIF image' },
  webp: { name: 'WebP', what: 'a WebP image' },
};

/** The format of an image that LinkedIn doesn't accept, but that can be converted. */
function convertibleFormat(data: Buffer): ConvertibleFormat | undefined {
  const [brand = '', ...compatible] = isoBrands(data);
  // Some files only say that they are an image, and then in which formats it can be read.
  if (AVIF_BRAND.test(brand) || (/^m[is]f1$/.test(brand) && compatible.some((name) => AVIF_BRAND.test(name)))) return 'avif';
  if (HEIC_BRAND.test(brand)) return 'heic';
  return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : undefined;
}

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

/** What people call the formats LinkedIn accepts, and a file in one. */
const FORMATS: Record<string, { name: string; file: string }> = {
  'image/jpeg': { name: 'JPEG', file: 'a JPEG image' },
  'image/png': { name: 'PNG', file: 'a PNG image' },
  'image/gif': { name: 'GIF', file: 'a GIF image' },
  'video/mp4': { name: 'MP4', file: 'a video' },
  'application/x-subrip': { name: 'SRT', file: 'an SRT captions file' },
  'application/pdf': { name: 'PDF', file: 'a PDF' },
  'application/x-ole-storage': { name: 'Office', file: 'an Office document' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { name: 'Word', file: 'a Word document' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { name: 'PowerPoint', file: 'a PowerPoint presentation' },
};

/** What people call the format of media {@link loadMedia} loaded. */
export const formatName = ({ mimeType }: Pick<LoadedMedia, 'mimeType'>): string => FORMATS[mimeType]!.name;

const CONVERT = 'Convert it to JPEG or PNG first (on a Mac, open it in Preview and choose File → Export).';
/** Images that are converted by themselves, given as something else. */
const ATTACH_IMAGE = `Attach it ${KINDS.image.place} instead.`;
const CONVERT_VIDEO = 'Convert or export it to MP4 first.';
const EXPORT_PDF = 'Export it as PDF first.';

/** ISO media files that aren't MP4 videos, by the format they name as their own. */
const HEIC_BRAND = /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/;
const AVIF_BRAND = /^avi[fs]$/;
const OTHER_ISO_FORMATS: Array<{ brand: RegExp; what: string; fix: string }> = [
  { brand: HEIC_BRAND, what: 'a HEIC image', fix: ATTACH_IMAGE },
  { brand: AVIF_BRAND, what: 'an AVIF image', fix: ATTACH_IMAGE },
  { brand: /^qt {2}$/, what: 'a QuickTime (MOV) video', fix: CONVERT_VIDEO },
  { brand: /^3g[p2]/, what: 'a 3GP video', fix: CONVERT_VIDEO },
];
const otherIsoFormat = (brand: string) => OTHER_ISO_FORMATS.find((format) => format.brand.test(brand));

/** Recognizes files people often try to post that LinkedIn won't take, so the error can say what to do instead. */
function identifyUnsupported(data: Buffer): { what: string; fix: string } | undefined {
  if (data.length === 0) return { what: 'an empty file', fix: 'Download or save it again.' };
  // Not what was asked for, or it wouldn't be here: a kind of file given in the wrong place.
  for (const { sniff, place } of Object.values(KINDS)) {
    const type = sniff(data);
    if (type) return { what: FORMATS[type]!.file, fix: `Attach it ${place} instead.` };
  }
  const head = data.subarray(0, 1024).toString('latin1');
  if (/<!doctype html|<html[\s>]/i.test(head)) {
    return {
      what: 'a web page',
      fix: 'Pass a link to the file itself: for a picture on a web page, right-click it and copy the image address. Share links from cloud drives usually lead to a page.',
    };
  }
  const oleFormat = otherOleFormat(data);
  if (oleFormat) return oleFormat;
  if (/^(?:\xef\xbb\xbf)?WEBVTT/.test(head)) return { what: 'a WebVTT captions file', fix: 'Save it as SRT first.' };
  const [brand] = isoBrands(data);
  const isoFormat = brand && otherIsoFormat(brand);
  if (isoFormat) return isoFormat;
  if (head.startsWith('\x1a\x45\xdf\xa3')) return { what: 'a WebM or MKV video', fix: CONVERT_VIDEO };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'AVI ') return { what: 'an AVI video', fix: CONVERT_VIDEO };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return { what: 'a WebP image', fix: ATTACH_IMAGE };
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return { what: 'a TIFF image', fix: CONVERT };
  if (head.startsWith('BM') && data.length >= 6 && data.readUInt32LE(2) === data.length) return { what: 'a BMP image', fix: CONVERT };
  if (/<svg[\s>]/i.test(head)) return { what: 'an SVG image', fix: 'Convert it to PNG first.' };
  if (head.startsWith('PK\x03\x04')) {
    if (data.includes('Index/Document.iwa')) return { what: 'a Keynote, Pages or Numbers file', fix: EXPORT_PDF };
    if (head.slice(30, 38) === 'mimetype' && head.includes('application/vnd.oasis.opendocument')) {
      return { what: 'an OpenDocument file', fix: EXPORT_PDF };
    }
    if (data.includes('[Content_Types].xml') && zipHas(data, 'xl/')) return { what: 'an Excel spreadsheet', fix: EXPORT_PDF };
    return { what: 'a zip archive', fix: 'Extract the file from it first.' };
  }
  return undefined;
}

/**
 * Keeps the start of a long data: URI (its media type) and the end of a long path or URL (the file name), without
 * the half of an emoji that the cut may leave there.
 */
function shorten(source: string): string {
  if (source.length <= 80) return source;
  return /^data:/i.test(source) ? `${source.slice(0, 77)}...` : `...${source.slice(-77).replace(/^[\udc00-\udfff]/, '')}`;
}
