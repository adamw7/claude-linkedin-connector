import { inflateSync } from 'node:zlib';

/** More than an object that is looked at has: the list of a thousand pages is about 10 KB. */
const MAX_OBJECT_BYTES = 64 * 1024;
/** The most that is unpacked of one group of objects. */
const MAX_GROUP_BYTES = 4 * 1024 * 1024;
/** What reading the number of pages may take in all, so that no file can keep a server busy: how many places are looked at, and how much is read. */
const MAX_PLACES = 10_000;
const MAX_READ_BYTES = 64 * 1024 * 1024;
/** What telling a packed object from the others counts as, however little it says: that takes as long as reading about this much. */
const PACKED_OBJECT_BYTES = 128;

/** The places `text` is at in `data`, from the start: one more than are looked at, if there are more. */
function placesOf(data: Buffer, text: string): number[] {
  const places: number[] = [];
  for (let at = data.indexOf(text); at >= 0 && places.length <= MAX_PLACES; at = data.indexOf(text, at + 1)) places.push(at);
  return places;
}

/** Whether a PDF is encrypted: with a password it takes to open it, or one that only keeps people from printing or changing it. */
export function isEncryptedPdf(data: Buffer): boolean {
  // What it points to: an object, or the settings themselves. Not /EncryptMetadata, which is one of those.
  return placesOf(data, '/Encrypt').some((at) => /^\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(data.toString('latin1', at, at + 64)));
}

/**
 * The object the place `at` is in, up to the next `end`: its number, what it says and where that ends; undefined when it is in none.
 * `read` is how much was looked through for that, which is the most when nothing was found.
 */
function objectAround(data: Buffer, at: number, end: 'endobj' | 'stream'): { object?: { number: string; text: string; endsAt: number }; read: number } {
  const from = Math.max(0, at - MAX_OBJECT_BYTES);
  const startsAt = from + data.subarray(from, at).lastIndexOf('obj');
  const length = data.subarray(at, at + MAX_OBJECT_BYTES).indexOf(end);
  const read = at - Math.max(from, startsAt) + (length < 0 ? MAX_OBJECT_BYTES : length);
  const number = /(\d+)\s+\d+\s+$/.exec(data.toString('latin1', Math.max(0, startsAt - 32), startsAt))?.[1];
  if (startsAt < from || length < 0 || number === undefined) return { read };
  return { object: { number, text: data.toString('latin1', startsAt, at + length), endsAt: at + length }, read };
}

/**
 * The objects that a PDF of version 1.5 or later has packed together at `start`, with their numbers; `head` is what the group says about
 * itself. `read` is what that took: all that was unpacked, as the objects needn't have any of it in them, or what it was unpacked from
 * where that is more, as megabytes can come to nothing.
 */
function unpack(data: Buffer, start: number, head: string): { objects: Array<{ number: string; text: string }>; read: number } {
  const [count = 0, first = 0] = [/\/N\s+(\d+)/, /\/First\s+(\d+)/].map((entry) => Number(entry.exec(head)?.[1] ?? 0));
  let content = '';
  let packed = 0;
  try {
    // Packed, no group that is looked at is larger than unpacked. The types don't know what `info` adds: how much it was unpacked from.
    const { buffer, engine } = inflateSync(data.subarray(start, start + MAX_GROUP_BYTES), { maxOutputLength: MAX_GROUP_BYTES, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    content = buffer.toString('latin1');
    packed = engine.bytesWritten;
  } catch {
    // Packed in another way, encrypted, damaged or too large.
  }
  // Starts with the number of each object and where it is. No more of that is looked at than there are objects.
  const index = content.slice(0, first).trim().split(/\s+/, 2 * count + 2);
  const objects = Array.from({ length: Math.min(count, Math.floor(index.length / 2)) }, (_, object) => {
    const next = index[object * 2 + 3];
    return { number: index[object * 2]!, text: content.slice(first + Number(index[object * 2 + 1]), next === undefined ? undefined : first + Number(next)) };
  });
  // What couldn't be unpacked may have taken as long as the largest that could.
  return { objects, read: (Math.max(content.length, packed) || MAX_GROUP_BYTES) + objects.length * PACKED_OBJECT_BYTES };
}

/** How many pages the tree has that `object` is the root of; undefined when it is something else, such as a branch of one. */
function pagesOf(object: string): number | undefined {
  // Not one that only says which object has the number: "/Count 412 0 R".
  const count = /\/Type\s*\/Pages\b/.test(object) && !/\/Parent\s*\d/.test(object) ? /\/Count\s+(\d+)(?!\d|\s+\d+\s+R\b)/.exec(object)?.[1] : undefined;
  return count === undefined ? undefined : Number(count);
}

/**
 * How many pages a PDF has; undefined when it doesn't say so in a way that can be read here. One that was changed may still have in it what
 * it said before: of two objects with one number the later counts, and of several trees the smallest, so that this never says too many.
 */
export function pdfPages(data: Buffer): number | undefined {
  const trees = new Map<string, number>();
  const note = ({ number, text }: { number: string; text: string }) => {
    const pages = pagesOf(text);
    if (pages === undefined) trees.delete(number);
    else trees.set(number, pages);
  };
  const places = [
    ...placesOf(data, '/Pages').map((at) => ({ at, packed: false })),
    ...placesOf(data, '/ObjStm').map((at) => ({ at, packed: true })),
  ];
  if (places.length > MAX_PLACES) return undefined;
  let read = 0;
  for (const { at, packed } of places.sort((a, b) => a.at - b.at)) {
    const around = objectAround(data, at, packed ? 'stream' : 'endobj');
    const { object } = around;
    // Also when there is none, which takes the longest to tell.
    read += around.read;
    if (object && packed) {
      // The line ends after "stream", with one character or two.
      const start = object.endsAt + 'stream'.length;
      const group = unpack(data, start + (data[start] === 0x0d ? 2 : 1), object.text);
      group.objects.forEach(note);
      read += group.read;
    } else if (object) note(object);
    if (read > MAX_READ_BYTES) return undefined;
  }
  // Not Math.min(...), which fails with more of them than fit in one call.
  return trees.size === 0 ? undefined : [...trees.values()].reduce((least, pages) => Math.min(least, pages));
}
