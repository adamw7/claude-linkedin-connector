/** Long enough for the user to look at the preview of a post, and approve it. */
const KEPT_MS = 10 * 60 * 1000;

/**
 * Files, and images that were converted, of the past minutes: a post's are needed for its preview, for the question whether to publish it and once
 * that is answered. In memory only.
 */
export class KeptMedia {
  /** The ones used last at the end. */
  private readonly media = new Map<string, { item: { data: Buffer }; forget: NodeJS.Timeout }>();
  private bytes = 0;

  /**
   * Keeps up to `maxBytes`; the ones not used for longest make room. With `copies`, whoever keeps or gets one has a copy of its own, for a server that
   * frees the memory of what it has uploaded.
   */
  constructor(
    private readonly maxBytes: number,
    private readonly copies = true,
  ) {}

  /** What is kept as `key`, if it still is; it is then kept for longer. */
  get<T extends { data: Buffer }>(key: string): T | undefined {
    const item = this.media.get(key)?.item as T | undefined;
    if (!item) return undefined;
    this.forget(key);
    this.hold(key, item);
    return this.own(item);
  }

  keep(key: string, item: { data: Buffer }): void {
    this.forget(key);
    if (item.data.length <= this.maxBytes) this.hold(key, this.own(item));
  }

  forget(key: string): void {
    const kept = this.media.get(key);
    if (!kept) return;
    clearTimeout(kept.forget);
    this.media.delete(key);
    this.bytes -= kept.item.data.length;
  }

  private own<T extends { data: Buffer }>(item: T): T {
    return this.copies ? { ...item, data: Buffer.from(item.data) } : item;
  }

  private hold(key: string, item: { data: Buffer }): void {
    // Doesn't keep the process from ending.
    this.media.set(key, { item, forget: setTimeout(() => this.forget(key), KEPT_MS).unref() });
    this.bytes += item.data.length;
    for (const oldest of this.media.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.forget(oldest);
    }
  }
}
