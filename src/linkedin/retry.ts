import { setTimeout as delay } from 'node:timers/promises';
import { LinkedInApiError, LinkedInOAuthError } from '../errors.js';
import { neverSent } from './network-failure.js';

/** Waits before a request that failed for the moment is sent again; after the last, it has failed. */
const RETRY_DELAYS_MS = [500, 2_000];
/** When LinkedIn asks for a longer wait than this (Retry-After), trying again is left to the user. */
const MAX_RETRY_DELAY_MS = 5_000;
/**
 * Connections that weren't made in time, as just after a computer woke up, or that broke. The next may well work, unlike after
 * a refused one or an unknown name.
 */
const MOMENTARY = new Set<string | undefined>(['EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

/** What LinkedIn says, with a 500, of a request that it will never take: "Unsupported video metric type: VIDEO_PLAY for non-video post". */
const FOR_GOOD = /^Unsupported /;

export interface RetryOptions {
  /** Whether the request may reach LinkedIn twice. Otherwise it is only sent again when it can't have reached it. */
  repeatable: boolean;
  /** Waits before the request is sent again (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** How long LinkedIn asks to wait, in milliseconds: its Retry-After header has seconds or a date. 0 when it can't be read. */
function askedDelay(retryAfter = '0'): number {
  const seconds = Number(retryAfter);
  return (Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000) || 0;
}

/** How long to wait before sending a request that failed with `error` again; undefined when that wouldn't help, or could do something twice. */
function retryDelay(error: unknown, usual: number, repeatable: boolean): number | undefined {
  if (error instanceof LinkedInApiError || error instanceof LinkedInOAuthError) {
    if (!repeatable || error.status === undefined || ![500, 502, 503, 504].includes(error.status) || FOR_GOOD.test(error.message)) return undefined;
    const wait = Math.max(usual, askedDelay(error instanceof LinkedInApiError ? error.details.retryAfter : undefined));
    return wait <= MAX_RETRY_DELAY_MS ? wait : undefined;
  }
  if (!(error instanceof TypeError)) return undefined;
  const { code } = (error.cause ?? {}) as NodeJS.ErrnoException;
  return MOMENTARY.has(code) && (repeatable || neverSent(error)) ? usual : undefined;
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
