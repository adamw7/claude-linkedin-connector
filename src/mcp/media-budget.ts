import { UserInputError } from '../errors.js';

/** How long a call waits for its turn: MCP clients often give up on one after 60 seconds, and it still has to upload. */
const MAX_WAIT_MS = 20_000;

/** Memory set aside for one call's media. */
export interface Reservation {
  /** Hands over the `media` once they are loaded, and gives back what they and the `copies` made to send them don't need. */
  hold: (media: Buffer[], copies: number) => void;
  /** Frees the media, which can't be used any more. */
  release: () => void;
}

/**
 * Frees a file's memory now. The garbage collector would do so only much later: it goes by the memory JavaScript objects
 * take, of which a file has next to none.
 */
function free({ buffer, byteLength }: Buffer): void {
  // Small ones share their memory with others, and one file can be given twice.
  if (buffer instanceof ArrayBuffer && !buffer.detached && buffer.byteLength === byteLength) buffer.transfer(0);
}

/**
 * How much media a remote server holds in memory at once, for everyone it serves. A call sets aside the most its media
 * can have before loading them, and calls take turns when that is more than is left. Each asks once, for all of its
 * media, so calls never wait for each other in a circle.
 */
export class MediaBudget {
  private free: number;
  private readonly waiting: Array<{ bytes: number; start: () => void }> = [];

  constructor(private readonly total: number, private readonly maxWaitMs = MAX_WAIT_MS) {
    this.free = total;
  }

  /** Rejects when it takes too long, or with the reason of `signal` once that is aborted. */
  async reserve(bytes: number, signal: AbortSignal): Promise<Reservation> {
    let held = Math.min(bytes, this.total);
    const holding: Buffer[] = [];
    const shrink = (needed: number) => {
      if (needed >= held) return;
      this.free += held - needed;
      held = needed;
      this.startNext();
    };
    await this.turn(held, signal);
    // Aborted since its turn came, as when the clients of two calls leave at once: nobody would release the memory.
    if (signal.aborted) {
      shrink(0);
      throw signal.reason;
    }
    return {
      hold: (media, copies) => {
        holding.push(...media);
        shrink(media.reduce((sum, { length }) => sum + length, 0) * (1 + copies));
      },
      release: () => {
        holding.splice(0).forEach(free);
        shrink(0);
      },
    };
  }

  private turn(bytes: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const giveUp = (reason: Error) => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        settle();
        reject(reason);
        // It may have held up smaller ones behind it.
        this.startNext();
      };
      const busy = () => giveUp(new UserInputError('The connector is busy with other images, documents and videos. Nothing was published: try again in a minute.'));
      const abort = () => giveUp(signal.reason as Error);
      const timer = setTimeout(busy, this.maxWaitMs);
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const entry = {
        bytes,
        start: () => {
          settle();
          resolve();
        },
      };
      signal.addEventListener('abort', abort);
      this.waiting.push(entry);
      if (signal.aborted) abort();
      else this.startNext();
    });
  }

  /** In the order they came, so that a large one isn't kept waiting by small ones that still fit. */
  private startNext(): void {
    while (this.waiting[0] && this.waiting[0].bytes <= this.free) {
      const { bytes, start } = this.waiting.shift()!;
      this.free -= bytes;
      start();
    }
  }
}
