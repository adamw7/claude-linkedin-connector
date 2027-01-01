/**
 * The content of the first box of this type among those that `data` is made of, as MP4, HEIC and AVIF files are; undefined when it has none, or ends
 * before that.
 */
export function boxIn(data: Buffer, type: string): Buffer | undefined {
  const wanted = Buffer.from(type).readUInt32BE();
  for (let at = 0; at + 8 <= data.length; ) {
    const short = data.readUInt32BE(at);
    // 1 says that the size follows, as it takes more room, and 0 that the box goes on to the end.
    const long = short === 1 && at + 16 <= data.length;
    const size = long ? Number(data.readBigUInt64BE(at + 8)) : short === 0 ? data.length - at : short;
    const header = long ? 16 : 8;
    if (size < header) return undefined;
    if (data.readUInt32BE(at + 4) === wanted) return data.subarray(at + header, at + size);
    at += size;
  }
  return undefined;
}

/** How many seconds an MP4 plays; undefined when it doesn't say, as one made for streaming needn't. */
export function mp4Seconds(data: Buffer): number | undefined {
  const header = boxIn(boxIn(data, 'moov') ?? Buffer.alloc(0), 'mvhd');
  // Version 1 has longer times.
  const long = header?.[0] === 1;
  if (!header || header.length < (long ? 32 : 20)) return undefined;
  const [scale, duration, unknown] = long
    ? [header.readUInt32BE(20), header.readBigUInt64BE(24), 0xffff_ffff_ffff_ffffn]
    : [header.readUInt32BE(12), BigInt(header.readUInt32BE(16)), 0xffff_ffffn];
  return scale === 0 || duration === 0n || duration === unknown ? undefined : Number(duration) / scale;
}
