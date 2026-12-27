/** Codes of errors from connecting to LinkedIn: the request never reached it. */
const NOT_SENT = new Set<string | undefined>([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  // The certificate was refused, as on a network that inspects traffic with one of its own. Nothing is sent before it is checked.
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'CERT_REJECTED', 'CERT_CHAIN_TOO_LONG', 'INVALID_CA', 'INVALID_PURPOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  // No TLS version in common. Other ERR_SSL_* codes can also come once connected.
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_UNSUPPORTED_PROTOCOL',
  // The proxy hung up, or has a certificate for another name, before it had connected to LinkedIn.
  'UND_ERR_PRX_CONN', 'UND_ERR_PRX_TLS',
]);

/** Node's message for a connection that ended during the TLS handshake. Its code, ECONNRESET, is also that of one that broke later. */
const HANDSHAKE_CUT_OFF = 'Client network socket disconnected before secure TLS connection was established';

/** Whether a request was given up on for taking too long (`AbortSignal.timeout`) or aborted. */
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * Whether this is undici's report of a network failure, with the reason in `cause`: a bare "fetch failed", or
 * "terminated" when the connection broke while the answer was being read.
 */
export function isFetchFailure(error: unknown): error is TypeError {
  return error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated');
}

/** The HTTP status with which a proxy refused to connect to LinkedIn, which only the message of the cause's cause has; undefined for other failures. */
function proxyRefusal({ cause }: TypeError): string | undefined {
  const inner = cause instanceof Error ? cause.cause : undefined;
  return inner instanceof Error ? /^Proxy response \((\d+)\)/.exec(inner.message)?.[1] : undefined;
}

/** Whether a failed `fetch` surely never sent the request, as no connection was made. If that can't be told, LinkedIn may have acted on it. */
export function neverSent(error: TypeError): boolean {
  const cause = error.cause as NodeJS.ErrnoException | undefined;
  if (NOT_SENT.has(cause?.code) || cause?.message === HANDSHAKE_CUT_OFF || proxyRefusal(error) !== undefined) return true;
  // When none of a name's addresses could be connected to, each has an error of its own, and the code is the first one's:
  // often ETIMEDOUT, which can also mean that a connection broke.
  const attempts = (cause instanceof AggregateError ? cause.errors : [cause]) as Array<NodeJS.ErrnoException | undefined>;
  return attempts.every((attempt) => attempt?.syscall === 'connect');
}

/** What went wrong and what to do, for the user, when LinkedIn gave no answer; undefined for other errors. */
export function describeNetworkFailure(error: unknown): string | undefined {
  if (isTimeout(error)) return 'LinkedIn did not respond in time. Try again.';
  if (!isFetchFailure(error)) return undefined;
  const status = proxyRefusal(error);
  if (status !== undefined) {
    return (
      `Could not reach LinkedIn: the proxy didn't let the connector through (HTTP ${status}). ` +
      'Check HTTPS_PROXY, and that the proxy allows api.linkedin.com and www.linkedin.com.'
    );
  }
  const cause = error.cause instanceof Error ? error.cause : undefined;
  const reason = (cause as NodeJS.ErrnoException | undefined)?.code ?? cause?.message;
  return `Could not reach LinkedIn${reason ? ` (${reason})` : ''}. Check the internet connection and try again.`;
}
