import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageJob } from '../src/linkedin/image-worker.js';
import { convertImage, smallCopy } from '../src/linkedin/images.js';
import { mp4Box } from './helpers/media.js';

/** Stands for the threads that convert images: says which run, and lets a test end them. */
const threads = vi.hoisted(() => ({ running: [] as Array<{ name: string; end: () => void; fail: () => void }>, terminated: 0 }));
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor(_file: string, { workerData }: { workerData: ImageJob }) {
      super();
      const over = (event: string, value: unknown) => {
        threads.running = threads.running.filter((other) => other !== thread);
        this.emit(event, value);
      };
      const thread = {
        // What the test has called the image, at its end.
        name: Buffer.from(workerData.data).toString('latin1').split('#').at(-1)!,
        end: () => over('message', { data: Buffer.from('converted'), mimeType: 'image/jpeg' }),
        fail: () => over('error', new Error('out of memory')),
      };
      threads.running.push(thread);
    }
    terminate() {
      threads.terminated += 1;
    }
  },
}));

const MEGAPIXEL = 1_000_000;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const running = () => threads.running.map(({ name }) => name);
const thread = (name: string) => threads.running.find((other) => other.name === name)!;

/** The start of a WebP image that says it is `width` by `height`. */
function webp(name: string, width: number, height: number): Buffer {
  const data = Buffer.alloc(30);
  data.write('RIFF????WEBPVP8X', 'latin1');
  data.writeUIntLE(width - 1, 24, 3);
  data.writeUIntLE(height - 1, 27, 3);
  return Buffer.concat([data, Buffer.from(`#${name}`)]);
}

/** A HEIC image with these properties, and `before` them something else. */
const heicWith = (name: string, properties: Buffer, before: Buffer = Buffer.alloc(0)): Buffer =>
  Buffer.concat([
    mp4Box('ftyp', Buffer.from('heic')),
    mp4Box('free', before),
    mp4Box('meta', Buffer.concat([Buffer.alloc(4), mp4Box('iprp', mp4Box('ipco', properties))])),
    Buffer.from(`#${name}`),
  ]);

/** What says how large an image, or a part of it, is. */
function size(width: number, height: number): Buffer {
  const content = Buffer.alloc(12);
  content.writeUInt32BE(width, 4);
  content.writeUInt32BE(height, 8);
  return mp4Box('ispe', content);
}

/** A HEIC image as phones write it: in tiles, each of which says how large it is, as does the whole. */
const heic = (name: string, sizes: Array<[number, number]>, before?: Buffer): Buffer => heicWith(name, Buffer.concat(sizes.map(([width, height]) => size(width, height))), before);

/** Starts converting these, with 50 megapixels allowed, as on the user's computer. */
async function convert(images: Buffer[], options?: { alone?: boolean }): Promise<Array<Promise<unknown>>> {
  const conversions = images.map((image) => convertImage(image, image.includes('ftypheic') ? 'heic' : 'webp', 50 * MEGAPIXEL, options));
  for (const conversion of conversions) conversion.catch(() => {});
  await settled();
  return conversions;
}

/** Ends all threads, and those that start then. */
async function finish(conversions: Array<Promise<unknown>>): Promise<void> {
  while (threads.running.length > 0) {
    threads.running[0]!.end();
    await settled();
  }
  await Promise.allSettled(conversions);
}

describe('images to convert', () => {
  beforeEach(() => void Object.assign(threads, { running: [], terminated: 0 }));
  afterEach(() => void vi.useRealTimers());

  it('are converted four at once, as photos of 12 megapixels, and the next when one is done', async () => {
    const conversions = await convert(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => webp(name, 4000, 3000)));
    expect(running()).toEqual(['a', 'b', 'c', 'd']);
    thread('b').end();
    await settled();
    expect(running()).toEqual(['a', 'c', 'd', 'e']);
    // Also after one that failed.
    thread('a').fail();
    await settled();
    expect(running()).toEqual(['c', 'd', 'e', 'f']);
    await expect(conversions[0]).rejects.toThrow('out of memory');
    expect(await conversions[1]).toEqual({ data: Buffer.from('converted'), mimeType: 'image/jpeg' });
    await finish(conversions);
  });

  it.each<[string, number, number]>([
    ['1 pixel', 1, 4],
    ['12.5 megapixels', 12.5 * MEGAPIXEL, 4],
    ['a pixel more', 12.5 * MEGAPIXEL + 1, 2],
    ['25 megapixels', 25 * MEGAPIXEL, 2],
    ['26 megapixels', 26 * MEGAPIXEL, 1],
    ['50 megapixels', 50 * MEGAPIXEL, 1],
  ])('take turns by how large they are: %s', async (_size, pixels, atOnce) => {
    // Not as WebP, which is no wider than 16 million pixels.
    const conversions = await convert(Array.from({ length: 5 }, (_, index) => heic(String(index), [[pixels, 1]])));
    expect(running()).toHaveLength(atOnce);
    await finish(conversions);
  });

  it('come in the order they were given, so that none is kept waiting for long', async () => {
    const conversions = await convert([webp('small', 100, 100), webp('large', 10_000, 5000), webp('last', 100, 100)]);
    expect(running()).toEqual(['small']);
    thread('small').end();
    await settled();
    expect(running()).toEqual(['large']);
    await finish(conversions);
  });

  it('count by the largest size a HEIC image gives', async () => {
    const tiles = (name: string) => heic(name, [[512, 512], [8000, 6000], [320, 240]]);
    const conversions = await convert([tiles('a'), tiles('b')]);
    expect(running()).toEqual(['a']);
    await finish(conversions);
  });

  it('count by that wherever in the file it is', async () => {
    const conversions = await convert(['a', 'b', 'c'].map((name) => heic(name, [[5000, 5000]], Buffer.alloc(100_000))));
    expect(running()).toEqual(['a', 'b']);
    await finish(conversions);
  });

  it('are converted alone when they do not say how large they are', async () => {
    const small = webp('last', 1, 1);
    // Nowhere, only where it means nothing, or cut off.
    for (const unknown of [heic('unknown', []), heic('unknown', [], size(1, 1)), heicWith('unknown', size(1, 1).subarray(0, 19)), Buffer.from('ftypheic#unknown ispe'), webp('unknown', 1, 1).fill('?', 12, 16), Buffer.from('RIFF#unknown')]) {
      const conversions = await convert([unknown, small]);
      expect(running()).toHaveLength(1);
      expect(running()[0]).toContain('unknown');
      await finish(conversions);
    }
  });

  it('are given up after 30 seconds, when the next one gets its turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const [stuck, next] = await convert([webp('stuck', 1, 1), webp('next', 1, 1)], { alone: true });
    vi.advanceTimersByTime(29_999);
    await settled();
    expect(running()).toEqual(['stuck']);
    vi.advanceTimersByTime(1);
    await expect(stuck).rejects.toThrow('it took too long');
    await settled();
    expect([running(), threads.terminated]).toEqual([['stuck', 'next'], 1]);
    thread('next').end();
    expect(await next).toMatchObject({ mimeType: 'image/jpeg' });
    // Nothing is left behind that would hold up the process, or the memory.
    expect([vi.getTimerCount(), threads.terminated]).toEqual([0, 2]);
  });

  it('leave nothing on the signal of the call they were converted for', async () => {
    const { signal } = new AbortController();
    const listening = [vi.spyOn(signal, 'addEventListener'), vi.spyOn(signal, 'removeEventListener')];
    const conversion = convertImage(webp('a', 1, 1), 'webp', MEGAPIXEL, { signal });
    await settled();
    thread('a').end();
    await conversion;
    const [added, removed] = listening.map(({ mock }) => mock.calls.map(([event, listener]) => [event, listener]));
    expect(added).toEqual([['abort', expect.any(Function)]]);
    expect(removed).toEqual(added);
  });

  it('are converted one at a time where memory is short, as are the small copies', async () => {
    const conversions = await convert([webp('a', 1, 1), webp('b', 1, 1)], { alone: true });
    expect(running()).toEqual(['a']);
    await finish(conversions);
    const copies = ['c', 'd'].map((name) => smallCopy(Buffer.from(`#${name}`), 'jpeg', 512));
    await settled();
    expect(running()).toEqual(['c']);
    await finish(copies);
  });
});
