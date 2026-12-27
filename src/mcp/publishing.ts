import { LinkedInApiError, sentence, UnconfirmedError } from '../errors.js';
import { isFetchFailure, isTimeout, neverSent } from '../linkedin/network-failure.js';

/**
 * Why LinkedIn may have published something although the request failed: it didn't answer in time, the connection
 * broke once the request may have reached it, or LinkedIn failed in a way that doesn't say whether it published (500,
 * 502, 504; a 503 or 429 turns the request away). Undefined when the failure shows that nothing was published.
 */
function unconfirmedReason(error: unknown): string | undefined {
  if (error instanceof LinkedInApiError) {
    return [500, 502, 504].includes(error.status) ? `LinkedIn had an internal problem (HTTP ${error.status}): ${sentence(error.message)}` : undefined;
  }
  if (isTimeout(error)) return 'LinkedIn did not answer in time.';
  if (!isFetchFailure(error) || neverSent(error)) return undefined;
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return `The connection to LinkedIn broke${code ? ` (${code})` : ''}.`;
}

/** Whether what a failed {@link publishing} sent may be on LinkedIn all the same; a success without an ID (below 400) surely is. */
export function mayBePublished(error: unknown): boolean {
  return error instanceof UnconfirmedError || (error instanceof LinkedInApiError && error.status < 400);
}

/**
 * Runs a request that publishes something. A failure that doesn't show that nothing was published says so, and
 * where to look (`unconfirmed`), rather than to try again, which could publish it twice.
 */
export async function publishing<T>(operation: () => Promise<T>, unconfirmed: (reason: string) => string): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const reason = unconfirmedReason(error);
    throw reason === undefined ? error : new UnconfirmedError(unconfirmed(reason), { cause: error });
  }
}
