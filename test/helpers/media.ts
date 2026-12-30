import { deflateSync } from 'node:zlib';

/** What a PDF says about the pages of a tree with `count` of them. */
export const pagesNode = (count: number) => `<< /Type /Pages /Kids [ 3 0 R ] /Count ${count} >>`;

/** A PDF of these objects, numbered from 1 unless they say otherwise, with `trailer` for what is said about all of it. */
export function pdfOf(objects: Array<string | { number: number; object: string | Buffer }>, trailer = ''): Buffer {
  const written = objects.flatMap((given, index) => {
    const { number, object } = typeof given === 'string' ? { number: index + 1, object: given } : given;
    return [Buffer.from(`${number} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')];
  });
  return Buffer.concat([Buffer.from('%PDF-1.7\n'), ...written, Buffer.from(`trailer\n<< /Root 1 0 R ${trailer}>>\n%%EOF\n`)]);
}

/** A PDF with `count` pages, as most programs write one. */
export const pdfWithPages = (count: number, trailer?: string) => pdfOf(['<< /Type /Catalog /Pages 2 0 R >>', pagesNode(count)], trailer);

/** Objects packed together, as PDF 1.5 has them; `end` is what the line before the packed ones ends with. */
export function packedObjects(objects: Array<[number: number, object: string]>, end = '\n'): Buffer {
  let at = 0;
  const index = objects.map(([number, object]) => {
    const place = `${number} ${at}`;
    at += object.length + 1;
    return place;
  });
  const head = `${index.join(' ')}\n`;
  const content = deflateSync(head + objects.map(([, object]) => object).join('\n'));
  return Buffer.concat([
    Buffer.from(`<< /Type /ObjStm /N ${objects.length} /First ${head.length} /Length ${content.length} /Filter /FlateDecode >>\nstream${end}`),
    content,
    Buffer.from('\nendstream'),
  ]);
}

/** A part of an MP4; `size` is what it says its size is, if not that. */
export function mp4Box(type: string, content: Buffer = Buffer.alloc(0), size = content.length + 8): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, content]);
}

/** The part that says how long an MP4 plays: `duration` in parts of a second, of which there are `scale`. */
export function movieHeader(duration: number | bigint, scale = 1000): Buffer {
  const long = typeof duration === 'bigint';
  const content = Buffer.alloc(long ? 32 : 20);
  content[0] = long ? 1 : 0;
  content.writeUInt32BE(scale, long ? 20 : 12);
  if (long) content.writeBigUInt64BE(duration, 24);
  else content.writeUInt32BE(duration, 16);
  return mp4Box('mvhd', content);
}

export const FTYP = mp4Box('ftyp', Buffer.from('isom\0\0\0\0isom'));

/** An MP4 that plays for `seconds`. */
export const mp4Lasting = (seconds: number) => Buffer.concat([FTYP, mp4Box('mdat', Buffer.from('frames')), mp4Box('moov', movieHeader(seconds * 1000))]);

/** A file in the format of Office up to 2003, with files of these names in it. */
export function oleFile(...names: string[]): Buffer {
  const entries = names.map((name) => {
    const entry = Buffer.alloc(128);
    entry.write(name, 'utf16le');
    return entry;
  });
  return Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504), ...entries]);
}
