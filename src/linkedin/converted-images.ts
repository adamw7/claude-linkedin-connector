import { createHash } from 'node:crypto';
import type { KeptMedia } from './kept-media.js';

export interface ConvertedImage {
  data: Buffer;
  mimeType: string;
}

/** The images converted in the past minutes: converting one takes seconds. */
export class ConvertedImages {
  constructor(private readonly kept: KeptMedia) {}

  /** What `convert` makes of the image `data`, or made of it a while ago. A failure isn't kept. */
  async of(data: Uint8Array, convert: () => Promise<ConvertedImage>): Promise<ConvertedImage> {
    const key = `converted ${createHash('sha256').update(data).digest('base64url')}`;
    const kept = this.kept.get<ConvertedImage>(key);
    if (kept) return kept;
    const image = await convert();
    this.kept.keep(key, image);
    return image;
  }
}
