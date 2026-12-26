import { setTimeout as delay } from 'node:timers/promises';
import { LinkedInApiError, LinkedInOAuthError } from '../errors.js';

/** Waits before a request that failed for the moment is sent again; after the last, it has failed. */
const RETRY_DELAYS_MS = [500, 2_000];
/** When LinkedIn asks for a longer wait than this (Retry-After), trying again is left to the user. */
const MAX_RETRY_DELAY_MS = 5_000;
/** Connections that weren't made in time, as just after a computer woke up. The next may well be, unlike after a refused one or an unknown name. */
const NOT_CONNECTED = new Set<string | undefined>(['EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/** Connections that broke, perhaps once LinkedIn had the request. */
const BROKEN_CONNECTION = new Set<string | undefined>(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET']);

export interface RetryOptions {
  /** Whether the request may reach LinkedIn twice. Otherwise it is only sent again when it can't have reached it. */
  repeatable: boolean;
  /** Waits before the request is sent again (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** How long to wait before sending a request that failed with `error` again; undefined when that wouldn't help, or could do something twice. */
function retryDelay(error: unknown, usual: number, repeatable: boolean): number | undefined {
  if (error instanceof LinkedInApiError || error instanceof LinkedInOAuthError) {
    if (!repeatable || error.status === undefined || ![500, 502, 503, 504].includes(error.status)) return undefined;
    const retryAfter = error instanceof LinkedInApiError ? error.details.retryAfter : undefined;
    const wait = Math.max(usual, Number(retryAfter ?? 0) * 1000);
    return wait <= MAX_RETRY_DELAY_MS ? wait : undefined;
  }
  if (!(error instanceof TypeError)) return undefined;
  const { code } = (error.cause ?? {}) as NodeJS.ErrnoException;
  return NOT_CONNECTED.has(code) || (repeatable && BROKEN_CONNECTION.has(code)) ? usual : undefined;
}

/** Runs `request`, again if it fails for the moment: one of a video's many parts, say, shouldn't fail the post. */
export async function retrying<T>(request: () => Promise<T>, { repeatable, sleep = delay }: RetryOptions): Promise<T> {
  for (const usual of RETRY_DELAYS_MS) {
    try {
      return await request();
    } catch (error) {
      const wait = retryDelay(error, usual, repeatable);
      if (wait === undefined) throw error;
      await sleep(wait);
    }
  }
  return request();
}
