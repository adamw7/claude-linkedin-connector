import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import decodeJpeg, { init as initJpegDecoder } from '@jsquash/jpeg/decode.js';
import encodeJpeg, { init as initJpegEncoder } from '@jsquash/jpeg/encode.js';
import decodePng, { init as initPngDecoder } from '@jsquash/png/decode.js';
import encodePng, { init as initPngEncoder } from '@jsquash/png/encode.js';
import resize, { initResize } from '@jsquash/resize';
import decodeWebp, { init as initWebpDecoder } from '@jsquash/webp/decode.js';

// Decodes and encodes one image in a thread of its own, started by images.ts: that takes seconds for a large photo, in which the
// connector would otherwise answer nobody, and all the memory it took is free again when the thread ends. It imports nothing from
// the project, as the tests run it as it is, without what resolves .js to .ts there.

/** What to do with an image: `convert` it to a format LinkedIn takes, or make a `small` JPEG of it for Claude to look at. */
export interface ImageJob {
  data: Uint8Array;
  format: 'webp' | 'heic' | 'jpeg' | 'png';
  /** Refuses images with more pixels, before they fill the memory. */
  maxPixels: number;
  /** The most pixels the longer side of a small copy has; without it, the image is converted in full. */
  longest?: number;
}

export type ImageResult = { data: Uint8Array; mimeType: 'image/jpeg' | 'image/png' } | { tooManyPixels: number } | { failed: string };

/** As browsers have it, for the codecs, which are made for those. */
class Pixels {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly colorSpace = 'srgb';

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}
type Decoded = Pick<Pixels, 'data' | 'width' | 'height'>;
Object.assign(globalThis, { ImageData: Pixels });

/** Where a codec's file is: next to this one in the bundles (scripts/image-worker.mjs), and otherwise in its package. */
function fileOf(path: string): string {
  // Scripts are CommonJS, which Node.js can't tell by .js there, as in their own packages.
  const bundled = join(import.meta.dirname, basename(path).replace(/\.js$/, '.cjs'));
  return existsSync(bundled) ? bundled : createRequire(import.meta.url).resolve(path);
}
/** Node.js has it, but its types don't say so. */
const { compile } = (globalThis as unknown as { WebAssembly: { compile(code: Uint8Array): Promise<object> } }).WebAssembly;
const compiled = async (path: string) => compile(await readFile(fileOf(path)));

class TooManyPixels extends Error {
  readonly pixels: number;

  constructor(pixels: number) {
    super('too many pixels');
    this.pixels = pixels;
  }
}

/** How large a WebP image says it is; undefined when that can't be found, and then it can't be decoded either. */
function webpPixels(data: Uint8Array): number | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const kind = bytes.toString('latin1', 12, 16);
  if (bytes.length < 30) return undefined;
  if (kind === 'VP8X') return (bytes.readUIntLE(24, 3) + 1) * (bytes.readUIntLE(27, 3) + 1);
  if (kind === 'VP8 ') return (bytes.readUInt16LE(26) & 0x3fff) * (bytes.readUInt16LE(28) & 0x3fff);
  if (kind !== 'VP8L') return undefined;
  const size = bytes.readUInt32LE(21);
  return ((size & 0x3fff) + 1) * (((size >>> 14) & 0x3fff) + 1);
}

/** The parts of libheif used here, which comes without types. */
interface HeifImage {
  get_width(): number;
  get_height(): number;
  display(into: Decoded, done: (image: Decoded | null) => void): void;
}
type LibHeif = (options: { wasmBinary: Buffer }) => { HeifDecoder: new () => { decode(data: Uint8Array): HeifImage[] } };

/** libheif is under the LGPL: it stays in files of its own, which can be replaced, and isn't bundled with the rest. */
async function decodeHeic(data: Uint8Array, maxPixels: number): Promise<Decoded> {
  const load = createRequire(import.meta.url)(fileOf('libheif-js/libheif-wasm/libheif.js')) as LibHeif;
  const { HeifDecoder } = load({ wasmBinary: await readFile(fileOf('libheif-js/libheif-wasm/libheif.wasm')) });
  // The first is the photo itself; a live photo or a burst has more.
  const [image] = new HeifDecoder().decode(data);
  if (!image) throw new Error('no image in it');
  const [width, height] = [image.get_width(), image.get_height()];
  if (width * height > maxPixels) throw new TooManyPixels(width * height);
  return new Promise((resolve, reject) => {
    image.display(new Pixels(new Uint8ClampedArray(width * height * 4), width, height), (shown) => (shown ? resolve(shown) : reject(new Error('it is damaged'))));
  });
}

async function decode({ data, format, maxPixels }: ImageJob): Promise<Decoded> {
  if (format === 'heic') return decodeHeic(data, maxPixels);
  // Of these bytes alone: a small file shares its buffer with others.
  const buffer = Uint8Array.from(data).buffer;
  if (format === 'webp') {
    const pixels = webpPixels(data) ?? 0;
    if (pixels > maxPixels) throw new TooManyPixels(pixels);
    await initWebpDecoder(await compiled('@jsquash/webp/codec/dec/webp_dec.wasm'));
    return decodeWebp(buffer);
  }
  // What images.ts has counted the pixels of.
  if (format === 'png') {
    await initPngDecoder(await compiled('@jsquash/png/codec/pkg/squoosh_png_bg.wasm'));
    return decodePng(buffer);
  }
  await initJpegDecoder(await compiled('@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm'));
  return decodeJpeg(buffer, { preserveOrientation: true });
}

function isOpaque({ data }: Decoded): boolean {
  for (let at = 3; at < data.length; at += 4) if (data[at] !== 255) return false;
  return true;
}

/** Puts an image on white, as a JPEG can't be see-through: what is would otherwise come out black. */
function onWhite({ data }: Decoded): void {
  for (let at = 0; at < data.length; at += 4) {
    const alpha = data[at + 3]! / 255;
    if (alpha === 1) continue;
    for (let channel = at; channel < at + 3; channel++) data[channel] = data[channel]! * alpha + 255 * (1 - alpha);
    data[at + 3] = 255;
  }
}

async function shrunk(image: Decoded, longest: number): Promise<Decoded> {
  const scale = longest / Math.max(image.width, image.height);
  if (scale >= 1) return image;
  await initResize(await compiled('@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm'));
  const [width, height] = [image.width, image.height].map((side) => Math.max(1, Math.round(side * scale))) as [number, number];
  return resize(image as Pixels, { width, height, method: 'triangle', linearRGB: false });
}

async function run(job: ImageJob): Promise<ImageResult> {
  const decoded = await decode(job);
  const image = job.longest === undefined ? decoded : await shrunk(decoded, job.longest);
  if (job.longest === undefined && !isOpaque(image)) {
    await initPngEncoder(await compiled('@jsquash/png/codec/pkg/squoosh_png_bg.wasm'));
    return { data: new Uint8Array(await encodePng(image as Pixels)), mimeType: 'image/png' };
  }
  onWhite(image);
  await initJpegEncoder(await compiled('@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'));
  // A progressive one would be a little smaller, but takes twice as long.
  const settings = { quality: job.longest === undefined ? 90 : 70, progressive: false };
  return { data: new Uint8Array(await encodeJpeg(image as Pixels, settings)), mimeType: 'image/jpeg' };
}

const result = await run(workerData as ImageJob).catch((error: unknown): ImageResult =>
  error instanceof TooManyPixels ? { tooManyPixels: error.pixels } : { failed: error instanceof Error ? error.message : String(error) },
);
parentPort!.postMessage(result, 'data' in result ? [result.data.buffer as ArrayBuffer] : []);
