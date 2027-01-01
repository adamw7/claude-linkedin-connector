import http from 'node:http';
import https from 'node:https';
import { USER_AGENT } from '../version.js';
import { MIN_TLS_VERSION } from './tls.js';

/** Older than any version the connector uses itself, but the newest a server that isn't told otherwise takes as well. */
const OLD_TLS_VERSION = 'TLSv1.2';

/** More than any answer the connector itself gives a request without a sign-in. */
const MAX_ANSWER_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;

export interface Probe {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Buffer;
  /** Offers only a TLS version older than the connector uses, to see whether the server takes it. Send nothing secret with it. */
  oldTls?: boolean;
}

export interface ProbeAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * Asks an address the operator of a server gave for their own, and says how it answers, whatever the status. Never for one that Claude or a page
 * gives, for which there is `safeFetch`: this also asks private addresses, as a public name can lead to one within the server's own network.
 */
export function probe(url: URL, { method = 'GET', headers = {}, body, oldTls = false }: Probe = {}): Promise<ProbeAnswer> {
  const transport = url.protocol === 'https:' ? https : http;
  const { promise, resolve, reject } = Promise.withResolvers<ProbeAnswer>();
  const request = transport.request(
    url,
    {
      method,
      // Not `Connection: close`: a server that answers before it has read the whole body would then hang up, which can lose the answer.
      headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity', Connection: 'keep-alive', ...headers },
      // A connection of its own, so that a load balancer can choose another replica each time.
      agent: https.globalAgent.options.proxyEnv ? new transport.Agent({ proxyEnv: https.globalAgent.options.proxyEnv }) : false,
      ...(oldTls ? { minVersion: OLD_TLS_VERSION, maxVersion: OLD_TLS_VERSION } : { minVersion: MIN_TLS_VERSION }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    (response) => {
      const read = async (): Promise<ProbeAnswer> => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
          chunks.push(chunk);
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) break;
        }
        // It isn't needed any more, whatever was left unread.
        request.destroy();
        return { status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') };
      };
      read().then(resolve, reject);
    },
  );
  request.on('error', reject);
  request.end(body);
  return promise;
}
