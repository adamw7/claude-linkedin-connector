import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import decodeAvif, { init as initAvifDecoder } from '@jsquash/avif/decode.js';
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
  format: 'webp' | 'heic' | 'avif' | 'jpeg' | 'png';
  /** Refuses HEIC images with more pixels, before they fill the memory: how many one has only shows here for sure. */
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
/** The memory of a codec, which grows by `pages` of 64 KB. */
interface CodecMemory {
  readonly buffer: ArrayBuffer;
  grow(pages: number): number;
}
/** Node.js has it, but its types don't say so. */
const { compile, Memory } = (globalThis as unknown as { WebAssembly: { compile(code: Uint8Array): Promise<object>; Memory: { prototype: CodecMemory } } }).WebAssembly;
const compiled = async (path: string) => compile(await readFile(fileOf(path)));

class TooManyPixels extends Error {
  readonly pixels: number;

  constructor(pixels: number) {
    super('too many pixels');
    this.pixels = pixels;
  }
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

/** The pixels of an image in another order: the one at (x, y) of the new image is the one `from` gives the place of. */
function rearranged({ data }: Decoded, width: number, height: number, from: (x: number, y: number) => number): Decoded {
  const [before, after] = [new Uint32Array(data.buffer, data.byteOffset, data.length / 4), new Uint32Array(width * height)];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) after[y * width + x] = before[from(x, y)]!;
  return new Pixels(new Uint8ClampedArray(after.buffer), width, height);
}

/** Turns an AVIF image the way up that the file says, which its decoder, unlike that for HEIC, leaves to others: first anticlockwise, then as in a mirror. */
function upright(image: Decoded, file: Uint8Array): Decoded {
  const said = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  // What the file says comes before the picture itself, in which these letters could turn up by chance.
  const head = said.subarray(0, said.indexOf('mdat'));
  /** The byte with the setting in the box of this name; `otherwise` without one, as in most files. */
  const setting = (box: string, otherwise: number) => (head.includes(box) ? head[head.indexOf(box) + 4]! : otherwise);
  let shown = image;
  for (let quarters = setting('irot', 0) & 3; quarters > 0; quarters--) {
    const { width, height } = shown;
    shown = rearranged(shown, height, width, (x, y) => x * width + (width - 1 - y));
  }
  const { width, height } = shown;
  const mirror = setting('imir', 2);
  if (mirror === 0) return rearranged(shown, width, height, (x, y) => (height - 1 - y) * width + x);
  return mirror === 1 ? rearranged(shown, width, height, (x, y) => y * width + (width - 1 - x)) : shown;
}

/**
 * The most memory a codec gets for an image of up to `maxPixels`. AVIF takes up to 75 bytes for each, when it is see-through and has all its colors,
 * and the others up to 24; each also takes some for an image of any size.
 */
const memoryFor = ({ format, maxPixels }: ImageJob): number => 32 * 1024 * 1024 + maxPixels * (format === 'avif' ? 80 : 40);

/**
 * Runs `decoding` with codecs that get `most` bytes of memory each. An image can have more pixels than it says, or not say how many, which a codec finds out
 * only once it has made room for them: a file of a few hundred bytes would otherwise take gigabytes, and a remote server down with them.
 */
async function withMemory<T>(most: number, decoding: () => Promise<T>): Promise<T> {
  const { grow } = Memory.prototype;
  let refused = false;
  Memory.prototype.grow = function (pages) {
    // They first ask for more than they need, and then for less.
    refused = this.buffer.byteLength + pages * 65_536 > most;
    if (refused) throw new RangeError('too much memory');
    return grow.call(this, pages);
  };
  try {
    return await decoding();
  } catch (error) {
    throw refused ? new Error('it takes too much memory') : error;
  } finally {
    Memory.prototype.grow = grow;
  }
}

async function decode({ data, format, maxPixels }: ImageJob): Promise<Decoded> {
  if (format === 'heic') return decodeHeic(data, maxPixels);
  // Of these bytes alone: a small file shares its buffer with others.
  const buffer = Uint8Array.from(data).buffer;
  // What images.ts has counted the pixels of, as of all but HEIC.
  if (format === 'webp') {
    await initWebpDecoder(await compiled('@jsquash/webp/codec/dec/webp_dec.wasm'));
    return decodeWebp(buffer);
  }
  if (format === 'avif') {
    await initAvifDecoder(await compiled('@jsquash/avif/codec/dec/avif_dec.wasm'));
    const image = await decodeAvif(buffer);
    if (!image) throw new Error('Decoding error');
    return upright(image, data);
  }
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
  const decoded = await withMemory(memoryFor(job), () => decode(job));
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
