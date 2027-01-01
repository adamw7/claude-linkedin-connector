import type { Request, RequestHandler, Response } from 'express';
import { MediaBudget, type Reservation } from '../mcp/media-budget.js';

/** Requests up to this size, which all without media in them are, are read at once; many of them fit in little memory. */
export const SMALL_BODY_BYTES = 256 * 1024;

/** The size a request says its body has; undefined when it is sent in chunks or compressed, so that only reading it would tell. */
export function declaredSize({ headers }: Request): number | undefined {
  const { 'content-length': length, 'content-encoding': encoding = 'identity' } = headers;
  return length === undefined || encoding.toLowerCase() !== 'identity' ? undefined : Number(length);
}

/**
 * Memory for what people send, which is taken before it comes in and so for as long as their connection takes: minutes, for a video from a
 * phone. One account can have `largest` bytes of it under way or waiting, so that there are always `spare` more for the others.
 */
export class Room {
  private readonly budget: MediaBudget;
  private readonly underWay = new Map<string | undefined, number>();

  /** Those there is no room for wait, `maxWaitMs` at most. */
  constructor(private readonly largest: number, spare: number, maxWaitMs?: number) {
    this.budget = new MediaBudget(largest + spare, maxWaitMs);
  }

  /** Takes room for `bytes` from `account`, until it is released, once; fails as {@link MediaBudget.reserve} does. Undefined when the account has too much under way. */
  take(account: string | undefined, bytes: number, signal: AbortSignal): Promise<Reservation> | undefined {
    const others = this.underWay.get(account) ?? 0;
    if (others + bytes > this.largest) return undefined;
    this.underWay.set(account, others + bytes);
    const leave = () => {
      const rest = this.underWay.get(account)! - bytes;
      if (rest > 0) this.underWay.set(account, rest);
      else this.underWay.delete(account);
    };
    return this.budget.reserve(bytes, signal).then(
      ({ hold, release }) => ({
        hold,
        release: () => {
          release();
          leave();
        },
      }),
      (error: unknown) => {
        leave();
        throw error;
      },
    );
  }
}

export interface LargeBodyOptions {
  /** The largest body the server takes, in bytes. */
  largest: number;
  /** What large bodies may have in memory together; those there is no room for wait. */
  room: Room;
  /** The account a request is from. */
  account: (req: Request) => string | undefined;
  /** Answers a request whose account has too many large ones under way. */
  tooMany: (req: Request, res: Response) => void;
  /** Answers a request that waited too long for its turn. */
  busy: (req: Request, res: Response, error: Error) => void;
}

/**
 * Has requests with a large body take turns before it is read, and keep their turn until they are answered: the body,
 * with an image in it, say, stays in memory until then, several times over while it is parsed.
 */
export function largeBodies({ largest, room, account, tooMany, busy }: LargeBodyOptions): RequestHandler {
  return async (req, res, next) => {
    const size = declaredSize(req) ?? 0;
    // The body parser refuses those above the largest by themselves, without reading them.
    if (size <= SMALL_BODY_BYTES || size > largest) return next();
    const left = new AbortController();
    const turn = room.take(account(req), size, left.signal);
    if (!turn) return tooMany(req, res);
    let reservation: Reservation | undefined;
    res.once('close', () => {
      left.abort();
      reservation?.release();
    });
    try {
      reservation = await turn;
    } catch (error) {
      // Nobody is there to be told once the client has left.
      if (!left.signal.aborted) busy(req, res, error as Error);
      return;
    }
    next();
  };
}
