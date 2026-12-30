import { describe, expect, it } from 'vitest';
import { mp4Seconds } from '../src/linkedin/mp4.js';
import { MP4 } from './helpers/http.js';
import { FTYP, movieHeader, mp4Box, mp4Lasting } from './helpers/media.js';

/** An MP4 whose header is `header`. */
const withHeader = (header: Buffer) => Buffer.concat([FTYP, mp4Box('moov', header)]);

describe('mp4Seconds', () => {
  it('finds how long a video plays', () => {
    expect(mp4Seconds(mp4Lasting(75))).toBe(75);
    expect(mp4Seconds(withHeader(movieHeader(45_045, 30_000)))).toBe(1.5015);
    expect(mp4Seconds(withHeader(movieHeader(7_200_000n)))).toBe(7200);
    // What comes before it in the same part.
    expect(mp4Seconds(withHeader(Buffer.concat([mp4Box('udta', Buffer.from('mvhd')), movieHeader(5000)])))).toBe(5);
  });

  it('steps over parts of any size', () => {
    const long = Buffer.concat([mp4Box('mdat', Buffer.alloc(8), 1), Buffer.from('frames')]);
    long.writeBigUInt64BE(BigInt(long.length), 8);
    expect(mp4Seconds(Buffer.concat([FTYP, long, mp4Box('moov', movieHeader(5000))]))).toBe(5);
    // One with nothing in it.
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('free'), mp4Box('moov', movieHeader(5000))]))).toBe(5);
    // One that goes on to the end.
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('moov', movieHeader(5000), 0)]))).toBe(5);
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('mdat', Buffer.alloc(8), 0), mp4Box('moov', movieHeader(5000))]))).toBeUndefined();
  });

  it("says nothing about a video it can't tell that of", () => {
    expect(mp4Seconds(MP4)).toBeUndefined();
    expect(mp4Seconds(Buffer.alloc(0))).toBeUndefined();
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('moov', mp4Box('trak'))]))).toBeUndefined();
    // Unknown, as in one made for streaming.
    for (const header of [movieHeader(0), movieHeader(0n), movieHeader(0xffffffff), movieHeader(0xffff_ffff_ffff_ffffn), movieHeader(5000, 0)]) expect(mp4Seconds(withHeader(header))).toBeUndefined();
    // Cut off, or with a size that can't be.
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('mdat', Buffer.alloc(0), 1)]))).toBeUndefined();
    expect(mp4Seconds(Buffer.concat([FTYP, mp4Box('mdat', Buffer.alloc(7), 1)]))).toBeUndefined();
    expect(mp4Seconds(withHeader(movieHeader(5000).subarray(0, 27)))).toBeUndefined();
    expect(mp4Seconds(withHeader(movieHeader(5000n).subarray(0, 39)))).toBeUndefined();
    expect(mp4Seconds(Buffer.concat([mp4Box('free', Buffer.alloc(0), 7), mp4Box('moov', movieHeader(5000))]))).toBeUndefined();
    expect(mp4Seconds(Buffer.concat([mp4Box('free', Buffer.alloc(8), 1), mp4Box('moov', movieHeader(5000))]))).toBeUndefined();
  });
});
