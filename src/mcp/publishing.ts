import { LinkedInApiError, sentence, UnconfirmedError } from '../errors.js';
import { isFetchFailure, isTimeout } from './errors.js';

/** Errors from connecting to LinkedIn: the request never reached it. */
const NOT_SENT = new Set<string | undefined>([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  // The certificate was refused, as on a network that inspects traffic with one of its own. Nothing is sent before it is checked.
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'CERT_REJECTED', 'CERT_CHAIN_TOO_LONG', 'INVALID_CA', 'INVALID_PURPOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  // No TLS version in common. Other ERR_SSL_* codes can also come once connected.
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_UNSUPPORTED_PROTOCOL',
]);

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
  if (!isFetchFailure(error)) return undefined;
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (NOT_SENT.has(code)) return undefined;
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
