import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ImageJob, ImageResult } from '../src/linkedin/image-worker.js';
import { AVIF, HEIC, LARGE_AVIF, LARGE_WEBP, MIRRORED_AVIF, SEE_THROUGH_AVIF, SEE_THROUGH_WEBP, TURNED_AVIF, WEBP } from './helpers/images.js';

// Runs the thread's code in the test's own, where the coverage and the mutation tests see what it does; test/images.test.ts has it in a thread.

const threads = vi.hoisted(() => ({ workerData: undefined as unknown, parentPort: { postMessage: (_result: unknown, _transferred: unknown[]) => {} } }));
vi.mock('node:worker_threads', () => threads);
afterEach(() => void vi.restoreAllMocks());

/** What the thread posts for a job. */
async function work(job: Partial<ImageJob> & Pick<ImageJob, 'data' | 'format'>): Promise<{ result: ImageResult; transferred: unknown[] }> {
  const posted = vi.spyOn(threads.parentPort, 'postMessage').mockImplementation(() => {});
  threads.workerData = { maxPixels: 1_000_000, ...job } satisfies ImageJob;
  vi.resetModules();
  await import('../src/linkedin/image-worker.js');
  expect(posted).toHaveBeenCalledTimes(1);
  const [result, transferred] = posted.mock.lastCall as [ImageResult, unknown[]];
  posted.mockRestore();
  return { result, transferred };
}

/** An image of `width` by `height`, with the colour that `at` gives for each place. */
interface Picture {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}
function picture(width: number, height: number, at: (x: number, y: number) => [red: number, green: number, blue: number, alpha: number]): Picture {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(at(x, y), (y * width + x) * 4);
  return { data, width, height };
}

let codec: Record<'jpegIn' | 'jpegOut' | 'pngIn' | 'pngOut' | 'webpOut', (image: unknown, options?: object) => Promise<any>>;
beforeAll(async () => {
  Object.assign(globalThis, { ImageData: class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} } });
  const { resolve } = createRequire(import.meta.url);
  const { compile } = (globalThis as unknown as { WebAssembly: { compile: (code: Uint8Array) => Promise<never> } }).WebAssembly;
  const load = async (path: string, wasm: string) => {
    const { default: run, init } = await import(/* @vite-ignore */ resolve(path));
    await init(await compile(await readFile(resolve(wasm))));
    return run;
  };
  codec = {
    jpegIn: await load('@jsquash/jpeg/decode.js', '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm'),
    jpegOut: await load('@jsquash/jpeg/encode.js', '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'),
    pngIn: await load('@jsquash/png/decode.js', '@jsquash/png/codec/pkg/squoosh_png_bg.wasm'),
    pngOut: await load('@jsquash/png/encode.js', '@jsquash/png/codec/pkg/squoosh_png_bg.wasm'),
    webpOut: await load('@jsquash/webp/encode.js', '@jsquash/webp/codec/enc/webp_enc.wasm'),
  };
});

const decoded = async (result: ImageResult): Promise<Picture> => {
  if (!('data' in result)) throw new Error(JSON.stringify(result));
  const { data, mimeType } = result;
  return (mimeType === 'image/png' ? codec.pngIn : codec.jpegIn)(Uint8Array.from(data).buffer);
};
/** The colour at a place, near enough for a JPEG. */
const near = ({ data, width }: Picture, x: number, y: number) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)].map((value) => Math.round(value / 32));
const RED = [8, 0, 0, 8];
const BLUE = [0, 0, 8, 8];
const WHITE = [8, 8, 8, 8];
/** Those of the images in helpers/images.ts. */
const [SOFT_RED, SOFT_BLUE] = [[6, 1, 1, 8], [1, 2, 6, 8]];

describe('the thread that converts images', () => {
  it.each([['heic', HEIC], ['webp', WEBP], ['avif', AVIF]] as const)('makes a JPEG of %s, which shows the same', async (format, data) => {
    const { result, transferred } = await work({ data, format });
    expect(result).toMatchObject({ mimeType: 'image/jpeg' });
    // Handed over rather than copied.
    expect(transferred).toEqual([(result as { data: Uint8Array }).data.buffer]);
    // Not a progressive one, which takes twice as long to make.
    const bytes = Buffer.from((result as { data: Uint8Array }).data);
    expect([bytes.includes('ffc0', 0, 'hex'), bytes.includes('ffc2', 0, 'hex')]).toEqual([true, false]);
    const image = await decoded(result);
    expect([image.width, image.height]).toEqual([64, 48]);
    expect([near(image, 8, 8), near(image, 56, 40)]).toEqual([SOFT_BLUE, SOFT_RED]);
  });

  it('keeps what is see-through, in a PNG', async () => {
    const { result } = await work({ data: SEE_THROUGH_WEBP, format: 'webp' });
    expect(result).toMatchObject({ mimeType: 'image/png' });
    const image = await decoded(result);
    expect([image.width, image.height]).toEqual([64, 48]);
    expect(near(image, 8, 8)).toEqual(SOFT_BLUE);
    expect(image.data.at(-1)).toBe(0);
    // Also when it is only the last pixel.
    const last = await codec.webpOut(picture(16, 16, (x, y) => [200, 0, 0, x === 15 && y === 15 ? 0 : 255]), { lossless: 1, exact: 1 });
    expect((await work({ data: new Uint8Array(last), format: 'webp' })).result).toMatchObject({ mimeType: 'image/png' });
  });

  it('turns an AVIF image the way up that it says, and keeps what is see-through in one', async () => {
    const turned = await decoded((await work({ data: TURNED_AVIF, format: 'avif' })).result);
    expect([turned.width, turned.height]).toEqual([48, 64]);
    // Its upper left quarter goes to the upper right, and from there to the lower right.
    expect([[8, 8], [40, 8], [8, 56], [40, 56]].map(([x, y]) => near(turned, x!, y!))).toEqual([SOFT_RED, SOFT_RED, SOFT_RED, SOFT_BLUE]);
    const mirrored = await decoded((await work({ data: MIRRORED_AVIF, format: 'avif' })).result);
    expect([mirrored.width, mirrored.height]).toEqual([64, 48]);
    expect([[8, 8], [56, 8], [8, 40], [56, 40]].map(([x, y]) => near(mirrored, x!, y!))).toEqual([SOFT_RED, SOFT_BLUE, SOFT_RED, SOFT_RED]);
    const { result } = await work({ data: SEE_THROUGH_AVIF, format: 'avif' });
    expect(result).toMatchObject({ mimeType: 'image/png' });
    const image = await decoded(result);
    expect([near(image, 8, 8), image.data.at(-1)]).toEqual([SOFT_BLUE, 0]);
  });

  it('takes nothing in the picture itself for what the file says about which way up it is', async () => {
    const data = Buffer.concat([AVIF, Buffer.from('irot\x01imir\x01')]);
    const image = await decoded((await work({ data, format: 'avif' })).result);
    expect([image.width, image.height, near(image, 8, 8)]).toEqual([64, 48, SOFT_BLUE]);
  });

  it('makes small copies, of which the longer side has as many pixels as asked for', async () => {
    const wide = new Uint8Array(await codec.jpegOut(picture(200, 100, (x) => (x < 100 ? [255, 0, 0, 255] : [0, 0, 255, 255])), { quality: 90 }));
    const high = new Uint8Array(await codec.pngOut(picture(30, 300, (_x, y) => (y < 150 ? [255, 0, 0, 255] : [0, 0, 255, 255]))));
    const copy = async (data: Uint8Array, format: 'jpeg' | 'png', longest: number) => decoded((await work({ data, format, longest, maxPixels: Number.POSITIVE_INFINITY })).result);
    const small = await copy(wide, 'jpeg', 50);
    expect([small.width, small.height, near(small, 5, 12), near(small, 45, 12)]).toEqual([50, 25, RED, BLUE]);
    const narrow = await copy(high, 'png', 100);
    expect([narrow.width, narrow.height, near(narrow, 5, 5), near(narrow, 5, 95)]).toEqual([10, 100, RED, BLUE]);
    // Never none at all, nor more than there are.
    const line = new Uint8Array(await codec.pngOut(picture(300, 1, () => [255, 0, 0, 255])));
    expect(await copy(line, 'png', 30)).toMatchObject({ width: 30, height: 1 });
    for (const longest of [200, 1000]) expect(await copy(wide, 'jpeg', longest)).toMatchObject({ width: 200, height: 100 });
  });

  it('puts what is see-through on white in a small copy, which is always a JPEG', async () => {
    const image = picture(40, 40, (x) => (x < 20 ? [255, 0, 0, 255] : x < 30 ? [255, 0, 0, 0] : [0, 0, 0, 128]));
    const { result } = await work({ data: new Uint8Array(await codec.pngOut(image)), format: 'png', longest: 40 });
    expect(result).toMatchObject({ mimeType: 'image/jpeg' });
    const copy = await decoded(result);
    expect([near(copy, 5, 5), near(copy, 25, 20)]).toEqual([RED, WHITE]);
    // Half black, half white.
    expect(near(copy, 36, 20)).toEqual([4, 4, 4, 8]);
  });

  it('turns a photo the way up that it says', async () => {
    const onItsSide = Buffer.from(await codec.jpegOut(picture(64, 32, (x) => (x < 32 ? [255, 0, 0, 255] : [0, 0, 255, 255])), { quality: 90 }));
    // Its orientation is 6: the camera was held on its side.
    const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex');
    const { result } = await work({ data: Buffer.concat([onItsSide.subarray(0, 2), exif, onItsSide.subarray(2)]), format: 'jpeg', longest: 64 });
    const upright = await decoded(result);
    expect([upright.width, upright.height, near(upright, 16, 8), near(upright, 16, 56)]).toEqual([32, 64, RED, BLUE]);
  });

  it('takes a small copy that is smaller as a file, and a full one that is better', async () => {
    const noise = new Uint8Array(await codec.pngOut(picture(100, 100, (x, y) => [(x * 37 + y * 91) % 256, (x * 53) % 256, (y * 71) % 256, 255])));
    const webp = new Uint8Array(await codec.webpOut(await codec.pngIn(Uint8Array.from(noise).buffer), { lossless: 1 }));
    const size = ({ result }: { result: ImageResult }) => (result as { data: Uint8Array }).data.length;
    const [copy, full] = [size(await work({ data: noise, format: 'png', longest: 100 })), size(await work({ data: webp, format: 'webp' }))];
    expect(full).toBeGreaterThan(copy * 1.3);
  });

  it('says how many pixels a HEIC image has when those are too many', async () => {
    expect(await work({ data: HEIC, format: 'heic', maxPixels: 64 * 48 - 1 })).toEqual({ result: { tooManyPixels: 64 * 48 }, transferred: [] });
    expect((await work({ data: HEIC, format: 'heic', maxPixels: 64 * 48 })).result).toMatchObject({ mimeType: 'image/jpeg' });
  });

  it('gives a codec only the memory that an image of the most pixels takes, as one can have more than it says', async () => {
    const { prototype } = (globalThis as unknown as { WebAssembly: { Memory: { prototype: { grow: unknown } } } }).WebAssembly.Memory;
    const { grow } = prototype;
    // What it asks for counts, not only what it has already: that is less than the limit here.
    expect(await work({ data: LARGE_AVIF, format: 'avif', maxPixels: 500_000 })).toEqual({ result: { failed: 'it takes too much memory' }, transferred: [] });
    expect(prototype.grow).toBe(grow);
    // AVIF takes up to 75 bytes for each pixel, and this image about 38.
    const { result } = await work({ data: LARGE_AVIF, format: 'avif', maxPixels: 600_000 });
    expect(result).toMatchObject({ mimeType: 'image/png' });
    expect(prototype.grow).toBe(grow);
    const image = await decoded(result);
    expect([image.width, image.height]).toEqual([1600, 1250]);
    // The others need less for each, so they get less: this one would do with what AVIF gets.
    expect((await work({ data: LARGE_WEBP, format: 'webp', maxPixels: 1_000_000 })).result).toEqual({ failed: 'it takes too much memory' });
  });

  it('says why it could not', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await work({ data: HEIC.subarray(0, 60), format: 'heic' })).toEqual({ result: { failed: 'no image in it' }, transferred: [] });
    expect((await work({ data: WEBP.subarray(0, 24), format: 'webp' })).result).toEqual({ failed: 'Decoding error' });
    expect((await work({ data: AVIF.subarray(0, 200), format: 'avif' })).result).toEqual({ failed: 'Decoding error' });
  });
});
