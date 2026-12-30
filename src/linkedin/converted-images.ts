import { createHash } from 'node:crypto';

export interface ConvertedImage {
  data: Buffer;
  mimeType: string;
}

/** Long enough for the user to look at the preview of a post, and approve it. */
const KEPT_MS = 10 * 60 * 1000;

/**
 * The images converted in the past minutes. Converting one takes seconds, and a post's are needed for its preview, for the question
 * whether to publish it and once that is answered. In memory only.
 */
export class ConvertedImages {
  /** By what they were converted from, the ones used last at the end. */
  private readonly images = new Map<string, ConvertedImage & { forget: NodeJS.Timeout }>();
  private bytes = 0;

  /** Keeps up to `maxBytes`; the ones not used for longest make room. */
  constructor(private readonly maxBytes: number) {}

  /** What `convert` makes of the image `data`, or made of it a while ago. A failure isn't kept. */
  async of(data: Uint8Array, convert: () => Promise<ConvertedImage>): Promise<ConvertedImage> {
    const key = createHash('sha256').update(data).digest('base64url');
    const kept = this.images.get(key);
    const image = kept ?? (await convert());
    this.forget(key);
    // A copy, as whoever gets the image frees its memory once it is uploaded.
    if (image.data.length <= this.maxBytes) this.keep(key, { data: kept?.data ?? Buffer.from(image.data), mimeType: image.mimeType });
    return { data: kept ? Buffer.from(kept.data) : image.data, mimeType: image.mimeType };
  }

  private keep(key: string, image: ConvertedImage): void {
    // Doesn't keep the process from ending.
    this.images.set(key, { ...image, forget: setTimeout(() => this.forget(key), KEPT_MS).unref() });
    this.bytes += image.data.length;
    for (const oldest of this.images.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.forget(oldest);
    }
  }

  private forget(key: string): void {
    const image = this.images.get(key);
    if (!image) return;
    clearTimeout(image.forget);
    this.images.delete(key);
    this.bytes -= image.data.length;
  }
}
