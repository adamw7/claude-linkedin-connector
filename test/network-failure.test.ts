import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { describeNetworkFailure, neverSent } from '../src/linkedin/network-failure.js';

const failure = (cause?: unknown) => new TypeError('fetch failed', { cause });
const coded = (code: string, message = code, syscall?: string) => Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}) });
/** What Node gives when it couldn't connect to any of a name's addresses: the code is the first one's. */
const attempts = (...errors: Array<Error & { code: string }>) => Object.assign(new AggregateError(errors), { code: errors[0]!.code });
/** What undici gives when a proxy refuses to connect: only the message of the cause's cause has the status. */
const refusedByProxy = (status: number) =>
  Object.assign(new DOMException('Request was cancelled.'), { cause: coded('UND_ERR_ABORTED', `Proxy response (${status}) !== 200 when HTTP Tunneling`) });

describe('neverSent', () => {
  it.each<[string, unknown]>([
    ['an unknown name', coded('ENOTFOUND')],
    ['a slow connection', coded('UND_ERR_CONNECT_TIMEOUT')],
    ['a connection that timed out while it was made', coded('ETIMEDOUT', 'connect ETIMEDOUT 192.0.2.1:443', 'connect')],
    // A network without IPv6 on which connecting over IPv4 takes longer than Node waits before it tries the next address.
    ['several addresses', attempts(coded('ETIMEDOUT', 'connect', 'connect'), coded('EAFNOSUPPORT', 'connect', 'connect'))],
    ['a proxy that hung up', coded('UND_ERR_PRX_CONN')],
    ['a proxy with a certificate for another name', coded('UND_ERR_PRX_TLS')],
    ['a proxy that refused', refusedByProxy(403)],
  ])('is certain after %s', (_label, cause) => {
    expect(neverSent(failure(cause))).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a connection that broke', coded('ECONNRESET', 'read ECONNRESET', 'read')],
    ['a connection that timed out once made', coded('ETIMEDOUT', 'read ETIMEDOUT', 'read')],
    ['a server that hung up', coded('UND_ERR_SOCKET', 'other side closed')],
    ['several failures of which one came later', attempts(coded('ETIMEDOUT', 'connect', 'connect'), coded('ECONNRESET', 'read', 'read'))],
    ['a cancelled request', new DOMException('Request was cancelled.')],
    ['a cancelled request with another cause', Object.assign(new DOMException('Request was cancelled.'), { cause: coded('UND_ERR_ABORTED', 'Request aborted') })],
    ['an unknown cause', undefined],
    ['a cancelled request whose reason only quotes a proxy', Object.assign(new DOMException('Request was cancelled.'), { cause: new Error('Not a Proxy response (403)') })],
  ])('is not after %s', (_label, cause) => {
    expect(neverSent(failure(cause))).toBe(false);
  });

  it('is certain when the server hangs up during the TLS handshake, which only the message of the error tells', async () => {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end());
    });
    onTestFinished(() => void server.close());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const error = await fetch(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'fetch failed', cause: { code: 'ECONNRESET' } });
    expect(neverSent(error as TypeError)).toBe(true);
  });
});

describe('describeNetworkFailure', () => {
  it('says what failed, and what to check', () => {
    expect(describeNetworkFailure(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toBe('LinkedIn did not respond in time. Try again.');
    expect(describeNetworkFailure(failure(coded('ECONNRESET')))).toBe('Could not reach LinkedIn (ECONNRESET). Check the internet connection and try again.');
    expect(describeNetworkFailure(failure(new Error('no route')))).toBe('Could not reach LinkedIn (no route). Check the internet connection and try again.');
    expect(describeNetworkFailure(failure())).toBe('Could not reach LinkedIn. Check the internet connection and try again.');
  });

  it("names the proxy when that refused, as the internet connection isn't what to check", () => {
    expect(describeNetworkFailure(failure(refusedByProxy(403)))).toBe(
      "Could not reach LinkedIn: the proxy didn't let the connector through (HTTP 403). Check HTTPS_PROXY, and that the proxy allows api.linkedin.com and www.linkedin.com.",
    );
  });

  it('leaves other errors to others', () => {
    expect(describeNetworkFailure(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBeUndefined();
    expect(describeNetworkFailure(new Error('fetch failed'))).toBeUndefined();
    expect(describeNetworkFailure('fetch failed')).toBeUndefined();
  });
});
