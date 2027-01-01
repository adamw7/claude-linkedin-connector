import type { ConvertibleFormat } from './images.js';
import { markedEncoding } from './text.js';
import { zipPaths } from './zip.js';

// What a file is, by what is in it: its name can say anything.

export type MediaKind = 'image' | 'document' | 'video' | 'captions';

export const MB = 1024 * 1024;
/** `noun` is what messages call a file of that kind, and `place` where a post takes it, for one given in the wrong place. */
export const KINDS: Record<MediaKind, { noun: string; maxBytes: number; sniff: (data: Uint8Array) => string | undefined; expected: string; place: string }> = {
  image: { noun: 'image', maxBytes: 20 * MB, sniff: sniffImage, expected: 'a JPEG, PNG or GIF image', place: 'under images' },
  document: { noun: 'document', maxBytes: 100 * MB, sniff: sniffDocument, expected: 'a PDF, DOC, DOCX, PPT or PPTX document', place: "as the post's document" },
  // LinkedIn takes larger videos, but one is held in memory, and has to be uploaded before Claude gives up on the tool call.
  video: { noun: 'video', maxBytes: 200 * MB, sniff: sniffVideo, expected: 'an MP4 video', place: "as the post's video" },
  // LinkedIn names no limit. Half an hour of speech, the longest video it takes, is well under 100 KB.
  captions: { noun: 'captions file', maxBytes: MB, sniff: sniffCaptions, expected: 'an SRT captions file', place: 'as captions, with the video they are for' },
};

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

/** What people call those formats, and an image in one. */
export const CONVERTIBLE: Record<ConvertibleFormat, { name: string; what: string }> = {
  heic: { name: 'HEIC', what: 'a HEIC image' },
  avif: { name: 'AVIF', what: 'an AVIF image' },
  webp: { name: 'WebP', what: 'a WebP image' },
};

/** The format of an image that LinkedIn doesn't accept, but that can be converted. */
export function convertibleFormat(data: Buffer): ConvertibleFormat | undefined {
  const [brand = '', ...compatible] = isoBrands(data);
  // Some files only say that they are an image, and then in which formats it can be read.
  if (AVIF_BRAND.test(brand) || (/^m[is]f1$/.test(brand) && compatible.some((name) => AVIF_BRAND.test(name)))) return 'avif';
  if (HEIC_BRAND.test(brand)) return 'heic';
  return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : undefined;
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

/** What people call the format of media that LinkedIn takes. */
export const formatName = ({ mimeType }: { mimeType: string }): string => FORMATS[mimeType]!.name;

export const CONVERT = 'Convert it to JPEG or PNG first (on a Mac, open it in Preview and choose File → Export).';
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
export function identifyUnsupported(data: Buffer): { what: string; fix: string } | undefined {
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
