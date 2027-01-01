import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { convertImage, smallCopy, TooManyPixelsError } from '../src/linkedin/images.js';
import { formatName, imagePixels } from '../src/linkedin/formats.js';
import { loadMedia } from '../src/linkedin/media.js';
import { dataUri, PNG } from './helpers/http.js';
import { AVIF, HEIC, LARGE_AVIF, SEE_THROUGH_AVIF, SEE_THROUGH_WEBP, WEBP } from './helpers/images.js';
import { mp4Box } from './helpers/media.js';

const LIMIT = 1_000_000;

afterEach(() => vi.restoreAllMocks());

/** Where a JPEG or PNG says how large it is, width first. */
function sizeOf(data: Buffer): [number, number] {
  if (data[0] === 0x89) return [data.readUInt32BE(16), data.readUInt32BE(20)];
  for (let at = 2; ; at += 2 + data.readUInt16BE(at + 2)) {
    if (data[at + 1] === 0xc0 || data[at + 1] === 0xc2) return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
  }
}

describe('converting images', () => {
  it.each([
    ['HEIC', 'heic', HEIC],
    ['WebP', 'webp', WEBP],
    ['AVIF', 'avif', AVIF],
  ] as const)('makes a JPEG of a %s image, as large as that', async (_name, format, data) => {
    const { data: jpeg, mimeType } = await convertImage(data, format, LIMIT);
    expect(mimeType).toBe('image/jpeg');
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(sizeOf(jpeg)).toEqual([64, 48]);
    // The question to the user stands for the file, so the same one has to come out the same.
    expect((await convertImage(data, format, LIMIT)).data.equals(jpeg)).toBe(true);
  });

  it('makes a PNG of an image that is see-through in places, which a JPEG cannot be', async () => {
    for (const [format, image] of [['webp', SEE_THROUGH_WEBP], ['avif', SEE_THROUGH_AVIF]] as const) {
      const { data, mimeType } = await convertImage(image, format, LIMIT);
      expect(mimeType).toBe('image/png');
      expect(sizeOf(data)).toEqual([64, 48]);
      // RGBA.
      expect(data[25]).toBe(6);
    }
  });

  it.each([
    ['heic', HEIC],
    ['webp', WEBP],
    ['avif', AVIF],
  ] as const)('refuses a %s image with more pixels than allowed', async (format, data) => {
    await expect(convertImage(data, format, 64 * 48 - 1)).rejects.toThrow(new TooManyPixelsError(64 * 48));
    expect((await convertImage(data, format, 64 * 48)).mimeType).toBe('image/jpeg');
  });

  it('refuses an AVIF image with more pixels than allowed wherever in the file it says how many', async () => {
    const start = AVIF.readUInt32BE(0);
    const far = Buffer.concat([AVIF.subarray(0, start), mp4Box('free', Buffer.alloc(100_000)), AVIF.subarray(start)]);
    await expect(convertImage(far, 'avif', 64 * 48 - 1)).rejects.toThrow(new TooManyPixelsError(64 * 48));
  });

  it('refuses an AVIF image that takes far more memory than one of the size it says', async () => {
    const lying = Buffer.from(LARGE_AVIF);
    for (let at = lying.indexOf('ispe'); at >= 0; at = lying.indexOf('ispe', at + 4)) lying.writeUInt32BE(1, at + 8);
    await expect(convertImage(lying, 'avif', 1250)).rejects.toThrow('it takes too much memory');
    expect((await convertImage(AVIF, 'avif', LIMIT)).mimeType).toBe('image/jpeg');
  });

  it('tells how large a WebP image is from each way to write one, before it starts to decode it', async () => {
    const saying = (kind: string, write: (data: Buffer) => void) => {
      const data = Buffer.alloc(30);
      data.write(`RIFF????WEBP${kind}`, 'latin1');
      write(data);
      return convertImage(data, 'webp', 1);
    };
    const refused = (pixels: number) => new TooManyPixelsError(pixels);
    expect(refused(5)).toMatchObject({ name: 'TooManyPixelsError', message: 'It has 5 pixels.', pixels: 5 });
    // With and without see-through or animated parts, and without loss. The bits above the size mean something else.
    await expect(saying('VP8X', (data) => void (data.writeUIntLE(4999, 24, 3), data.writeUIntLE(69_999, 27, 3)))).rejects.toThrow(refused(5000 * 70_000));
    await expect(saying('VP8 ', (data) => void (data.writeUInt16LE(5000 | 0x4000, 26), data.writeUInt16LE(3000 | 0x8000, 28)))).rejects.toThrow(refused(5000 * 3000));
    await expect(saying('VP8L', (data) => void data.writeUInt32LE((4999 | (2999 << 14) | (1 << 28)) >>> 0, 21))).rejects.toThrow(refused(5000 * 3000));
  });

  it.each([
    ['heic', HEIC.subarray(0, 60)],
    ['webp', WEBP.subarray(0, 24)],
    ['webp', Buffer.concat([WEBP.subarray(0, 32), Buffer.alloc(20)])],
    ['avif', AVIF.subarray(0, 200)],
  ] as const)('fails for a damaged %s image, and goes on with the next', async (format, data) => {
    await expect(convertImage(data, format, LIMIT)).rejects.toThrow();
    expect((await convertImage(WEBP, 'webp', LIMIT)).mimeType).toBe('image/jpeg');
  });

  it('keeps what the codecs print about a damaged image off stdout, where it would break the MCP protocol', async () => {
    const written = [process.stdout, process.stderr].map((stream) => vi.spyOn(stream, 'write'));
    await expect(convertImage(HEIC.subarray(0, 60), 'heic', LIMIT)).rejects.toThrow('no image in it');
    for (const write of written) expect(write).not.toHaveBeenCalled();
  });

  it('stops when the call is cancelled, before and during a conversion', async () => {
    const reason = new Error('cancelled');
    await expect(convertImage(HEIC, 'heic', LIMIT, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    const cancellation = new AbortController();
    const conversion = convertImage(HEIC, 'heic', LIMIT, { signal: cancellation.signal });
    setImmediate(() => cancellation.abort(reason));
    await expect(conversion).rejects.toBe(reason);
  });

  it('makes small copies for Claude to look at, never larger than the image', async () => {
    const { data: jpeg } = await convertImage(WEBP, 'webp', LIMIT);
    const { data: png } = await convertImage(SEE_THROUGH_WEBP, 'webp', LIMIT);
    for (const [data, format] of [[jpeg, 'jpeg'], [png, 'png']] as const) {
      const small = await smallCopy(data, format, 32);
      expect([small.mimeType, ...sizeOf(small.data)]).toEqual(['image/jpeg', 32, 24]);
      expect(sizeOf((await smallCopy(data, format, 500)).data)).toEqual([64, 48]);
    }
  });
});

describe('loading images LinkedIn does not take', () => {
  it.each([
    ['HEIC', 'image/heic', HEIC, 'image/jpeg', 'JPEG'],
    ['WebP', 'image/webp', WEBP, 'image/jpeg', 'JPEG'],
    ['WebP', 'image/webp', SEE_THROUGH_WEBP, 'image/png', 'PNG'],
    ['AVIF', 'image/avif', AVIF, 'image/jpeg', 'JPEG'],
    ['AVIF', 'image/avif', SEE_THROUGH_AVIF, 'image/png', 'PNG'],
  ])('converts a %s image', async (from, type, data, mimeType, format) => {
    const media = await loadMedia(dataUri(type, data), 'image', {});
    expect(media).toMatchObject({ mimeType, convertedFrom: from });
    expect(formatName(media)).toBe(format);
    expect(imagePixels(media.data)).toBe(64 * 48);
  });

  it('tells AVIF from HEIC in a file that only says it is an image, by the formats it can be read as', async () => {
    const saying = (...brands: string[]) => {
      const image = Buffer.from(AVIF);
      image.write(brands.join(''), 8, 'latin1');
      return loadMedia(dataUri('image/avif', image), 'image', {}).then(({ convertedFrom }) => convertedFrom, (error: Error) => /is an? (\w+) image, which LinkedIn doesn't take/.exec(error.message)?.[1]);
    };
    // The four bytes after the first brand are a version.
    expect(await saying('mif1', '\0\0\0\0', 'miaf', 'avif')).toBe('AVIF');
    expect(await saying('msf1', '\0\0\0\0', 'avis', 'miaf')).toBe('AVIF');
    expect(await saying('avis', '\0\0\0\0', 'msf1', 'miaf')).toBe('AVIF');
    expect(await saying('mif1', '\0\0\0\0', 'miaf', 'heic')).toBe('HEIC');
    // What one that names its own format can be read as besides doesn't count.
    expect(await saying('heic', '\0\0\0\0', 'mif1', 'avif')).toBe('HEIC');
  });

  it('leaves the ones LinkedIn takes as they are', async () => {
    expect(await loadMedia(dataUri('image/png', PNG), 'image', {})).toEqual({ data: PNG, mimeType: 'image/png' });
  });

  it('says what to do about one that is damaged or too large', async () => {
    const damaged = dataUri('image/webp', WEBP.subarray(0, 24));
    await expect(loadMedia(damaged, 'image', {})).rejects.toThrow(
      new UserInputError(
        `"${damaged}" is a WebP image, which LinkedIn doesn't take. It couldn't be converted (Decoding error). Convert it to JPEG or PNG first (on a Mac, open it in Preview and choose File → Export).`,
      ),
    );
    // Says that it has 8000 by 6000 pixels.
    const large = Buffer.from(WEBP);
    large.writeUInt32LE(((7999 | (5999 << 14)) >>> 0), 21);
    await expect(loadMedia(dataUri('image/webp', large), 'image', {})).rejects.toThrow('It has 48 megapixels, and the connector converts images of up to 12. Convert it to JPEG or PNG first');
    // AVIF takes more memory, so a remote server converts smaller ones only.
    const avif = Buffer.from(AVIF);
    avif.writeUInt32BE(4000, avif.indexOf('ispe') + 8);
    avif.writeUInt32BE(3000, avif.indexOf('ispe') + 12);
    await expect(loadMedia(dataUri('image/avif', avif), 'image', {})).rejects.toThrow('It has 12 megapixels, and the connector converts images of up to 8. Convert it to JPEG or PNG first');
    await expect(loadMedia(dataUri('image/avif', avif), 'image', { localFileDirs: [] })).rejects.toThrow("couldn't be converted");
    // As far as the user's own computer is concerned, that is fine.
    await expect(loadMedia(dataUri('image/webp', large), 'image', { localFileDirs: [] })).rejects.toThrow("couldn't be converted");
  });
});
