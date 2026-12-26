import { request, type ClientRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaBudget } from '../src/mcp/media-budget.js';
import { largeBodies, SMALL_BODY_BYTES } from '../src/remote/large-bodies.js';

const LARGEST = 1024 * 1024;
const closing: Array<() => void> = [];
afterEach(() => closing.splice(0).forEach((close) => close()));

/** A server whose handler answers a request only once `finish` is called with its name. */
async function start(maxWaitMs = 10_000) {
  const started: string[] = [];
  const waiting = new Map<string, () => void>();
  const app = express();
  app.use(
    largeBodies({
      largest: LARGEST,
      budget: new MediaBudget(LARGEST, maxWaitMs),
      account: (req) => req.get('x-account'),
      tooMany: (_req, res) => void res.status(429).send('too many'),
      busy: (_req, res, error) => void res.status(503).send(error.message),
    }),
    (req, res) => {
      const name = req.get('x-name')!;
      started.push(name);
      waiting.set(name, () => void res.send('done'));
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  closing.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const requests = new Map<string, ClientRequest>();
  /** Sends the headers of a request from `account`; its answer is "<status> <body>". */
  const send = (name: string, account: string, headers: Record<string, string | number>) =>
    new Promise<string>((resolve) => {
      const sent = request({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', method: 'POST', headers: { 'X-Name': name, 'X-Account': account, ...headers } }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(`${res.statusCode} ${body}`));
        res.on('error', () => {});
      });
      sent.on('error', () => resolve('hung up'));
      sent.flushHeaders();
      requests.set(name, sent);
    });
  return {
    send,
    started,
    /** Waits until the handler has the request, then answers it. */
    finish: async (name: string) => {
      await vi.waitFor(() => expect(started).toContain(name));
      waiting.get(name)!();
    },
    leave: (name: string) => requests.get(name)!.destroy(),
  };
}

const size = (bytes: number) => ({ 'Content-Length': bytes });
const soon = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('requests with a large body', () => {
  it('take turns, from whichever account they are, until each is answered', async () => {
    const { send, started, finish } = await start();
    const first = send('first', 'ada', size(LARGEST));
    await vi.waitFor(() => expect(started).toEqual(['first']));
    const second = send('second', 'bob', size(LARGEST));
    await soon();
    expect(started).toEqual(['first']);
    await finish('first');
    expect(await first).toBe('200 done');
    await finish('second');
    expect(await second).toBe('200 done');
  });

  it('go ahead together while they fit', async () => {
    const { send, started } = await start();
    void send('first', 'ada', size(LARGEST / 2));
    void send('second', 'ada', size(LARGEST / 2));
    await vi.waitFor(() => expect(started).toHaveLength(2));
  });

  it('are refused when their account already has as much under way, until that is answered', async () => {
    const { send, finish, started } = await start();
    const first = send('first', 'ada', size(LARGEST / 2));
    const second = send('second', 'ada', size(LARGEST / 2));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(await send('third', 'ada', size(LARGEST / 2))).toBe('429 too many');
    await finish('first');
    await first;
    const fourth = send('fourth', 'ada', size(LARGEST / 2));
    await finish('fourth');
    expect(await fourth).toBe('200 done');
    // The one that was refused didn't count, nor did it take the second's place.
    expect(await send('fifth', 'ada', size(LARGEST / 2 + 1))).toBe('429 too many');
    await finish('second');
    await second;
    const sixth = send('sixth', 'ada', size(LARGEST));
    await finish('sixth');
    expect(await sixth).toBe('200 done');
  });

  it('are told when it takes too long, and leave their place', async () => {
    const { send, finish } = await start(30);
    const first = send('first', 'ada', size(LARGEST));
    expect(await send('second', 'bob', size(LARGEST))).toBe('503 The connector is busy with other images, documents and videos. Nothing was published: try again in a minute.');
    await finish('first');
    await first;
    const third = send('third', 'bob', size(LARGEST));
    await finish('third');
    expect(await third).toBe('200 done');
  });

  it.each(['first', 'second'])('give their place to the next when their client leaves (%s)', async (leaving) => {
    const { send, started, finish, leave } = await start();
    const answers = [send('first', 'ada', size(LARGEST)), send('second', 'bob', size(LARGEST))];
    await vi.waitFor(() => expect(started).toEqual(['first']));
    await soon();
    leave(leaving);
    expect(await answers[leaving === 'first' ? 0 : 1]).toBe('hung up');
    if (leaving === 'first') await finish('second');
    else {
      await soon();
      expect(started).toEqual(['first']);
      const third = send('third', 'bob', size(LARGEST));
      await finish('first');
      await finish('third');
      expect(await third).toBe('200 done');
    }
  });

  it('hold up neither small ones nor those whose size the body parser has to judge', async () => {
    const { send, started } = await start();
    void send('large', 'ada', size(LARGEST));
    await vi.waitFor(() => expect(started).toEqual(['large']));
    void send('small', 'ada', size(SMALL_BODY_BYTES));
    void send('too large', 'ada', size(LARGEST + 1));
    void send('chunked', 'ada', { 'Transfer-Encoding': 'chunked' });
    void send('compressed', 'ada', { ...size(LARGEST), 'Content-Encoding': 'gzip' });
    void send('none', 'ada', size(0));
    await vi.waitFor(() => expect(started).toHaveLength(6));
    expect(await send('one byte more', 'ada', size(SMALL_BODY_BYTES + 1))).toBe('429 too many');
    // Named, but no compression.
    expect(await send('identity', 'ada', { ...size(LARGEST), 'Content-Encoding': 'Identity' })).toBe('429 too many');
  });
});
