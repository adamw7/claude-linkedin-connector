import type { Request, RequestHandler, Response } from 'express';
import type { Reservation, MediaBudget } from '../mcp/media-budget.js';

/** Requests up to this size, which all without media in them are, are read at once; many of them fit in little memory. */
export const SMALL_BODY_BYTES = 256 * 1024;

/** The size a request says its body has; undefined when it is sent in chunks or compressed, so that only reading it would tell. */
export function declaredSize({ headers }: Request): number | undefined {
  const { 'content-length': length, 'content-encoding': encoding = 'identity' } = headers;
  return length === undefined || encoding.toLowerCase() !== 'identity' ? undefined : Number(length);
}

export interface LargeBodyOptions {
  /** The largest body the server takes, in bytes. */
  largest: number;
  /** What large bodies may have in memory together; those there is no room for wait. */
  budget: MediaBudget;
  /** The account a request is from. */
  account: (req: Request) => string | undefined;
  /** Answers a request whose account has too many large ones under way. */
  tooMany: (req: Request, res: Response) => void;
  /** Answers a request that waited too long for its turn. */
  busy: (req: Request, res: Response, error: Error) => void;
}

/**
 * Has requests with a large body take turns before it is read, and keep their turn until they are answered: the body,
 * with an image in it, say, stays in memory until then, several times over while it is parsed. One account can have
 * `largest` bytes under way or waiting, so that it can't keep the others from theirs.
 */
export function largeBodies({ largest, budget, account, tooMany, busy }: LargeBodyOptions): RequestHandler {
  const underWay = new Map<string | undefined, number>();
  return async (req, res, next) => {
    const size = declaredSize(req) ?? 0;
    // The body parser refuses those above the largest by themselves, without reading them.
    if (size <= SMALL_BODY_BYTES || size > largest) return next();
    const key = account(req);
    const others = underWay.get(key) ?? 0;
    if (others + size > largest) return tooMany(req, res);
    underWay.set(key, others + size);
    const left = new AbortController();
    let reservation: Reservation | undefined;
    res.once('close', () => {
      const rest = underWay.get(key)! - size;
      if (rest > 0) underWay.set(key, rest);
      else underWay.delete(key);
      left.abort();
      reservation?.release();
    });
    try {
      reservation = await budget.reserve(size, left.signal);
    } catch (error) {
      // Nobody is there to be told once the client has left.
      if (!left.signal.aborted) busy(req, res, error as Error);
      return;
    }
    next();
  };
}
