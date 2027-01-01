import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ImageJob, ImageResult } from './image-worker.js';
import { boxIn } from './mp4.js';

export type ConvertibleFormat = 'webp' | 'heic' | 'avif';

/** An image has more pixels than may be decoded. */
export class TooManyPixelsError extends Error {
  override readonly name = 'TooManyPixelsError';

  constructor(readonly pixels: number) {
    super(`It has ${pixels} pixels.`);
  }
}

/** A photo takes a few seconds; one made to take forever mustn't. */
const TIMEOUT_MS = 30_000;

/** What runs in the thread: compiled, in the tests as it is, and in the Claude Desktop extension, which is CommonJS, as a module all the same. */
const WORKER = ['js', 'ts', 'mjs'].map((extension) => join(import.meta.dirname, `image-worker.${extension}`)).find((path) => existsSync(path));

/**
 * Converting takes much memory for a moment: about 30 bytes for each pixel. So no more is converted at once than one image of the most
 * pixels allowed, or several smaller ones that take as much together, of which there is room for this many.
 */
const ROOM = 4;
let free = ROOM;
/** In the order they came, so that a large one isn't kept waiting by small ones that still fit. */
const waiting: Array<{ room: number; start: () => void }> = [];

function startNext(): void {
  while (waiting[0] && waiting[0].room <= free) {
    const { room, start } = waiting.shift()!;
    free -= room;
    start();
  }
}

function start(job: ImageJob, signal: AbortSignal | undefined): Promise<{ data: Buffer; mimeType: string }> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<ImageResult>();
  // The codecs print what they find wrong with an image, and in local mode stdout is for the MCP protocol alone.
  const worker = new Worker(WORKER!, { workerData: job, stdout: true, stderr: true });
  const timer = setTimeout(() => reject(new Error('it took too long')), TIMEOUT_MS);
  const cancel = () => reject(signal!.reason as Error);
  signal?.addEventListener('abort', cancel, { once: true });
  worker.once('message', resolve);
  worker.once('error', reject);
  return promise
    .then((result) => {
      if ('tooManyPixels' in result) throw new TooManyPixelsError(result.tooManyPixels);
      if ('failed' in result) throw new Error(result.failed);
      const { data, mimeType } = result;
      return { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), mimeType };
    })
    .finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      void worker.terminate();
    });
}

/** Runs a job once there is `room` for it. */
async function run(job: ImageJob, room: number, signal: AbortSignal | undefined): Promise<{ data: Buffer; mimeType: string }> {
  await new Promise<void>((resolve) => {
    waiting.push({ room, start: resolve });
    startNext();
  });
  try {
    return await start(job, signal);
  } finally {
    free += room;
    startNext();
  }
}

const NOTHING = Buffer.alloc(0);

/** How large a WebP image says it is; undefined when that can't be found, and then it can't be decoded either. */
function webpPixels(data: Buffer): number | undefined {
  if (data.length < 30) return undefined;
  const kind = data.toString('latin1', 12, 16);
  if (kind === 'VP8X') return (data.readUIntLE(24, 3) + 1) * (data.readUIntLE(27, 3) + 1);
  if (kind === 'VP8 ') return (data.readUInt16LE(26) & 0x3fff) * (data.readUInt16LE(28) & 0x3fff);
  if (kind !== 'VP8L') return undefined;
  const size = data.readUInt32LE(21);
  return ((size & 0x3fff) + 1) * (((size >>> 14) & 0x3fff) + 1);
}

/**
 * How large the largest of a HEIC or AVIF image and its parts says it is, wherever in the file that stands: it is anyone's, who can put it behind
 * anything else. Undefined when it isn't said there, as in some animated ones.
 */
function isoPixels(data: Buffer): number | undefined {
  // The boxes in `meta` come after its version.
  const properties = boxIn(boxIn(boxIn(data, 'meta')?.subarray(4) ?? NOTHING, 'iprp') ?? NOTHING, 'ipco') ?? NOTHING;
  let largest: number | undefined;
  for (let at = properties.indexOf('ispe'); at >= 0 && at + 16 <= properties.length; at = properties.indexOf('ispe', at + 4)) {
    largest = Math.max(largest ?? 0, properties.readUInt32BE(at + 8) * properties.readUInt32BE(at + 12));
  }
  return largest;
}

/**
 * Converts an image of up to `maxPixels` to a format LinkedIn accepts: a JPEG or, if parts of it are see-through, a PNG. It loses what
 * the file says about where it was taken. Several are converted at once, unless each has to be `alone` to save memory.
 */
export async function convertImage(
  data: Uint8Array,
  format: ConvertibleFormat,
  maxPixels: number,
  { alone = false, signal }: { alone?: boolean; signal?: AbortSignal } = {},
): Promise<{ data: Buffer; mimeType: string }> {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const pixels = format === 'webp' ? webpPixels(bytes) : isoPixels(bytes);
  // Of a HEIC image, the thread finds out for sure before it decodes it. What others say needn't be true, so it also limits the memory that takes.
  if (format !== 'heic' && pixels !== undefined && pixels > maxPixels) throw new TooManyPixelsError(pixels);
  const room = alone || pixels === undefined ? ROOM : Math.min(ROOM, Math.max(1, Math.ceil((ROOM * pixels) / maxPixels)));
  return run({ data, format, maxPixels }, room, signal);
}

/** A small JPEG of a JPEG or PNG, of which the longer side has at most `longest` pixels, for Claude to look at. */
export const smallCopy = (data: Uint8Array, format: 'jpeg' | 'png', longest: number, signal?: AbortSignal) =>
  run({ data, format, maxPixels: Number.POSITIVE_INFINITY, longest }, ROOM, signal);
