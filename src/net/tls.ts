import tls, { type SecureVersion } from 'node:tls';
import { ConfigError } from '../errors.js';
import { HOMEPAGE } from '../version.js';

/** The oldest TLS version any outbound connection may use. */
export const MIN_TLS_VERSION = 'TLSv1.3' satisfies SecureVersion;

/**
 * Makes TLS 1.3 the minimum for every TLS connection the process opens without its own `minVersion`,
 * including the global `fetch`, which has no per-request TLS options. Call it once at startup.
 */
export function requireModernTls(): void {
  tls.DEFAULT_MIN_VERSION = MIN_TLS_VERSION;
}

/**
 * Refuses the setting that has Node.js take any certificate, by which whoever is on the way could pass for LinkedIn. Node.js looks
 * for exactly "0", each time it connects.
 */
export function requireCertificateChecks(env: NodeJS.ProcessEnv): void {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED !== '0') return;
  throw new ConfigError(
    'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the check of certificates, so others on the network could read your LinkedIn token and ' +
      'Client Secret. Remove it, then start this again. If your company inspects connections, set NODE_EXTRA_CA_CERTS to the file ' +
      `with its certificate instead: ${HOMEPAGE}#behind-a-company-proxy`,
  );
}

/**
 * Whether a connection failed as the two sides have no TLS version in common, which OpenSSL reports as a line of error codes
 * ("…:tlsv1 alert protocol version:…" or "…:unsupported protocol:…").
 */
export const isTlsVersionRefused = ({ message }: Error): boolean => /alert protocol version|unsupported protocol/i.test(message);
