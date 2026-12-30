import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ImageJob, ImageResult } from './image-worker.js';

export type ConvertibleFormat = 'webp' | 'heic';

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

/** The last job, which the next one waits for: each takes much memory for a moment. */
let last: Promise<unknown> = Promise.resolve();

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

/** Runs a job once those before it are done. */
function run(job: ImageJob, signal: AbortSignal | undefined): Promise<{ data: Buffer; mimeType: string }> {
  const result = last.then(() => start(job, signal));
  last = result.catch(() => {});
  return result;
}

/** Converts an image to a format LinkedIn accepts: a JPEG or, if parts of it are see-through, a PNG. It loses what the file says about where it was taken. */
export const convertImage = (data: Uint8Array, format: ConvertibleFormat, maxPixels: number, signal?: AbortSignal) => run({ data, format, maxPixels }, signal);

/** A small JPEG of a JPEG or PNG, of which the longer side has at most `longest` pixels, for Claude to look at. */
export const smallCopy = (data: Uint8Array, format: 'jpeg' | 'png', longest: number, signal?: AbortSignal) =>
  run({ data, format, maxPixels: Number.POSITIVE_INFINITY, longest }, signal);
