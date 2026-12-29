import { Agent, get } from 'node:http';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { drainServer } from '../src/remote/shutdown.js';
import { serve } from './helpers/http.js';

/** A server whose responses take `delayMs`; once `received` resolves, a request is in flight. */
async function slowServer(delayMs: number) {
  const received = Promise.withResolvers<void>();
  const server = await serve((_req, res) => {
    received.resolve();
    setTimeout(() => res.end('done'), delayMs);
  });
  return { ...server, received: received.promise };
}

describe('drainServer', () => {
  it('lets in-flight requests finish before aborting the rest', async () => {
    const { url, server, received } = await slowServer(100);
    const response = fetch(url).then((r) => r.text());
    await received;
    const abort = vi.fn(async () => {});
    const logger = vi.fn();
    const drop = vi.spyOn(server, 'closeAllConnections');
    const timers = [vi.spyOn(globalThis, 'setInterval'), vi.spyOn(globalThis, 'setTimeout')];
    const cleared = [vi.spyOn(globalThis, 'clearInterval'), vi.spyOn(globalThis, 'clearTimeout')];
    onTestFinished(() => void vi.restoreAllMocks());
    expect(await drainServer(server, abort, 2000, logger)).toBe(true);
    // Neither may keep the process from ending. Node.js sets timers of its own as well.
    const [sweep, timeout] = timers.map((timer, index) => timer.mock.results[timer.mock.calls.findIndex(([, ms]) => ms === [100, 2000][index])]!.value);
    expect(cleared[0]!.mock.calls).toContainEqual([sweep]);
    expect(cleared[1]!.mock.calls).toContainEqual([timeout]);
    expect(drop).not.toHaveBeenCalled();
    expect(await response).toBe('done');
    expect(abort).toHaveBeenCalledOnce();
    expect(logger).not.toHaveBeenCalled();
    expect(server.listening).toBe(false);
  });

  it('gives up after the timeout, aborts and drops remaining connections', async () => {
    const { url, server, received } = await slowServer(5000);
    const response = fetch(url).then(() => 'finished', () => 'dropped');
    await received;
    const abort = vi.fn(async () => {});
    const logger = vi.fn();
    expect(await drainServer(server, abort, 50, logger)).toBe(false);
    expect(abort).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith('warn', 'shutdown_timeout', { timeoutMs: 50, message: 'Aborting requests still in flight.' });
    expect(await response).toBe('dropped');
  });

  it('ends once a keep-alive connection has nothing left to do, without waiting for the client to close it', async () => {
    const { url, server, received } = await slowServer(50);
    const agent = new Agent({ keepAlive: true });
    onTestFinished(() => agent.destroy());
    const answered = new Promise((resolve, reject) => get(url, { agent }, (res) => res.resume().on('end', resolve)).on('error', reject));
    await received;
    const start = performance.now();
    expect(await drainServer(server, async () => {}, 5000, vi.fn())).toBe(true);
    await answered;
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
