/** URL hostnames (as `URL#hostname` spells them) that always refer to this machine. */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/** A plain http address on this machine. */
export function isLoopbackUrl(url: URL): boolean {
  return url.protocol === 'http:' && isLoopbackHostname(url.hostname);
}

/** Whether nobody on the way can read what is sent to `url`: it is encrypted, or stays on this machine. */
export function isSecureUrl(url: URL): boolean {
  return url.protocol === 'https:' || isLoopbackUrl(url);
}
