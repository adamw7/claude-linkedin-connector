import type { CallToolResult } from '@modelcontextprotocol/server';
import { smallCopy } from '../linkedin/images.js';
import { imagePixels } from '../linkedin/formats.js';
import type { LoadedMedia } from '../linkedin/media.js';
import { imageName } from './attachments.js';
import type { Call } from './call.js';

/** The longer side of the pictures: enough to say what one shows, in about 800 tokens. Of several, smaller ones do. */
const LONGEST = 768;
const LONGEST_OF_SEVERAL = 512;
const SEVERAL = 4;

/** Clients take answers of up to about 1 MB, and wait about a minute for one. A large photo takes a second. */
const MAX_PICTURES = 10;
const MAX_WAIT_MS = 15_000;
/** Pictures that need no copy, such as small ones in a format there is no decoder for. */
const MAX_BYTES_AS_IS = 60_000;
/** Decoding takes about 25 bytes of memory for each pixel. */
const MAX_PIXELS = 40_000_000;
const MAX_REMOTE_PIXELS = 6_000_000;

const FORMATS: Record<string, 'jpeg' | 'png'> = { 'image/jpeg': 'jpeg', 'image/png': 'png' };

/**
 * A post's images for Claude to look at, each after its name. Without them it would have to describe an image to screen readers
 * by its file name. Only a help, so one that can't be shown is left out.
 */
export async function picturesOf(images: LoadedMedia[], remote: boolean, { signal, report }: Pick<Call, 'signal' | 'report'>, now: () => number): Promise<CallToolResult['content']> {
  const until = now() + MAX_WAIT_MS;
  const longest = images.length > SEVERAL ? LONGEST_OF_SEVERAL : LONGEST;
  const pictures: CallToolResult['content'] = [];
  report('Looking at the images');
  for (const [index, { data, mimeType, uploaded }] of images.slice(0, MAX_PICTURES).entries()) {
    if (now() > until) break;
    // It is on LinkedIn, and no longer here.
    if (uploaded) continue;
    const format = FORMATS[mimeType];
    const shown =
      data.length <= MAX_BYTES_AS_IS
        ? { data, mimeType }
        : format && (imagePixels(data) ?? Number.POSITIVE_INFINITY) <= (remote ? MAX_REMOTE_PIXELS : MAX_PIXELS)
          ? await smallCopy(data, format, longest, signal).catch(() => undefined)
          : undefined;
    signal.throwIfAborted();
    if (shown) pictures.push({ type: 'text', text: `${imageName(index, images.length)}:` }, { type: 'image', data: shown.data.toString('base64'), mimeType: shown.mimeType });
  }
  return pictures;
}
