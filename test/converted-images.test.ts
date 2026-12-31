import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConvertedImages } from '../src/linkedin/converted-images.js';
import { KeptMedia } from '../src/linkedin/kept-media.js';

const MINUTE = 60_000;

describe('ConvertedImages', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Converts an image that is called `name`, to one of `size` bytes, and says how often that had to be done. */
  function converter(images: ConvertedImages, size = 10) {
    const done: string[] = [];
    const convert = (name: string) =>
      images.of(Buffer.from(name), async () => {
        done.push(name);
        return { data: Buffer.alloc(size, name), mimeType: `image/${name}` };
      });
    return { done, convert };
  }

  it('converts each image once', async () => {
    const { done, convert } = converter(new ConvertedImages(new KeptMedia(100)));
    const first = await convert('a');
    expect(first).toEqual({ data: Buffer.alloc(10, 'a'), mimeType: 'image/a' });
    expect(await convert('a')).toEqual(first);
    expect((await convert('b')).mimeType).toBe('image/b');
    expect(done).toEqual(['a', 'b']);
  });

  it('gives each call a copy of its own, whose memory it can free', async () => {
    const { done, convert } = converter(new ConvertedImages(new KeptMedia(1_000_000)), 500_000);
    for (let call = 0; call < 3; call++) {
      const { data } = await convert('a');
      expect(data).toEqual(Buffer.alloc(500_000, 'a'));
      (data.buffer as ArrayBuffer).transfer(0);
    }
    expect(done).toEqual(['a']);
  });

  it('forgets an image 10 minutes after it was last used', async () => {
    const { done, convert } = converter(new ConvertedImages(new KeptMedia(100)));
    await convert('a');
    vi.advanceTimersByTime(10 * MINUTE - 1);
    await convert('a');
    vi.advanceTimersByTime(10 * MINUTE - 1);
    await convert('a');
    expect(done).toEqual(['a']);
    vi.advanceTimersByTime(10 * MINUTE);
    // Not only once it is asked for again: until then it would take up memory.
    expect(vi.getTimerCount()).toBe(0);
    await convert('a');
    expect(done).toEqual(['a', 'a']);
  });

  it('makes room for new ones by forgetting those not used for longest', async () => {
    const { done, convert } = converter(new ConvertedImages(new KeptMedia(30)));
    for (const name of ['a', 'b', 'c', 'a', 'd']) await convert(name);
    expect(done).toEqual(['a', 'b', 'c', 'd']);
    // b went for d, and goes for nothing else that is still there.
    for (const name of ['a', 'c', 'd']) await convert(name);
    expect(done).toEqual(['a', 'b', 'c', 'd']);
    await convert('b');
    expect(done).toEqual(['a', 'b', 'c', 'd', 'b']);
    expect(vi.getTimerCount()).toBe(3);
  });

  it('counts anew what those that were forgotten took', async () => {
    const { done, convert } = converter(new ConvertedImages(new KeptMedia(30)));
    for (const name of ['a', 'b', 'c']) await convert(name);
    vi.advanceTimersByTime(10 * MINUTE);
    for (const name of ['d', 'e', 'f', 'd', 'e', 'f']) await convert(name);
    expect(done).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('keeps no image that is larger than all it may keep, nor forgets others for it', async () => {
    const images = new ConvertedImages(new KeptMedia(30));
    const [small, large, most] = [converter(images), converter(images, 31), converter(new ConvertedImages(new KeptMedia(30)), 30)];
    await small.convert('a');
    await large.convert('b');
    await large.convert('b');
    await small.convert('a');
    expect([small.done, large.done]).toEqual([['a'], ['b', 'b']]);
    await most.convert('c');
    await most.convert('c');
    expect(most.done).toEqual(['c']);
  });

  it('keeps no failure', async () => {
    const images = new ConvertedImages(new KeptMedia(100));
    await expect(images.of(Buffer.from('a'), () => Promise.reject(new Error('damaged')))).rejects.toThrow('damaged');
    expect((await converter(images).convert('a')).mimeType).toBe('image/a');
  });

  it('does not keep the process from ending', async () => {
    vi.useRealTimers();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await converter(new ConvertedImages(new KeptMedia(100))).convert('a');
    expect((timers.mock.results.at(-1)!.value as NodeJS.Timeout).hasRef()).toBe(false);
    timers.mockRestore();
  });
});
