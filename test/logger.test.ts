import express from 'express';
import { describe, expect, it } from 'vitest';
import { jsonLogger, requestLogger, type Logger } from '../src/remote/logger.js';
import { serve } from './helpers/http.js';

describe('jsonLogger', () => {
  it('writes one JSON object per line, with errors serialized and undefined fields dropped', () => {
    const lines: string[] = [];
    const log = jsonLogger((line) => lines.push(line), () => new Date('2026-10-17T12:00:00Z'));
    log('error', 'boom', { path: '/x', missing: undefined, error: new TypeError('bad') });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith('\n')).toBe(true);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ time: '2026-10-17T12:00:00.000Z', level: 'error', event: 'boom', path: '/x', error: { name: 'TypeError', message: 'bad' } });
    expect(entry.error.stack).toContain('TypeError');
    expect('missing' in entry).toBe(false);
  });

  it("includes an error's code and its causes, which say why a fetch failed", () => {
    const lines: string[] = [];
    const log = jsonLogger((line) => lines.push(line));
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
    log('warn', 'failed', { error: new TypeError('fetch failed', { cause: refused }) });
    log('warn', 'failed', { error: new Error('odd', { cause: { note: 'not an error' } }) });
    const [fetchFailed, odd] = lines.map((line) => JSON.parse(line).error);
    const stack = expect.any(String);
    expect(fetchFailed).toEqual({
      name: 'TypeError',
      message: 'fetch failed',
      stack,
      cause: { name: 'Error', message: 'connect ECONNREFUSED 127.0.0.1:443', code: 'ECONNREFUSED', stack },
    });
    expect(odd).toEqual({ name: 'Error', message: 'odd', stack });
  });

  it('says how each address of a host failed, which the error for all of them leaves out', () => {
    const lines: string[] = [];
    const attempts = [new Error('connect ETIMEDOUT 13.107.42.14:443'), new Error('connect ENETUNREACH 2620:1ec:21::14:443')];
    const all = Object.assign(new AggregateError(attempts), { code: 'ETIMEDOUT' });
    jsonLogger((line) => lines.push(line))('warn', 'failed', { error: new TypeError('fetch failed', { cause: all }) });
    expect(JSON.parse(lines[0]!).error.cause).toEqual({
      name: 'AggregateError',
      message: '',
      code: 'ETIMEDOUT',
      stack: expect.any(String),
      errors: ['Error: connect ETIMEDOUT 13.107.42.14:443', 'Error: connect ENETUNREACH 2620:1ec:21::14:443'],
    });
  });

  it('logs an error that is its own cause, up to five causes deep', () => {
    const lines: string[] = [];
    const error = new Error('loop');
    error.cause = error;
    jsonLogger((line) => lines.push(line))('error', 'boom', { error });
    expect(lines[0]!.match(/"message":"loop"/g)).toHaveLength(6);
  });
});

describe('requestLogger', () => {
  it('logs requests whose client left before the answer was complete', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const logger: Logger = (level, event, fields) => entries.push({ level, event, ...fields });
    const app = express();
    const arrived = Promise.withResolvers<void>();
    app.use(requestLogger(logger));
    app.get('/slow', () => arrived.resolve());
    app.get('/partial', (_req, res) => void res.status(202).write('some'));
    const server = await serve(app);

    const slow = new AbortController();
    const unanswered = fetch(`${server.url}/slow`, { signal: slow.signal });
    await arrived.promise;
    slow.abort();
    await expect(unanswered).rejects.toThrow();
    await expect.poll(() => entries).toHaveLength(1);

    const partial = new AbortController();
    await fetch(`${server.url}/partial`, { signal: partial.signal });
    partial.abort();
    await expect.poll(() => entries).toHaveLength(2);

    const common = { level: 'info', event: 'http_request', method: 'GET', durationMs: expect.any(Number), ip: '127.0.0.1', aborted: true };
    // toEqual ignores undefined fields, as the JSON does: no status was sent for the first one.
    expect(entries).toEqual([
      { ...common, path: '/slow' },
      { ...common, path: '/partial', status: 202 },
    ]);
  });

  it('logs method, path and status without the query string, and skips health checks', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const app = express();
    app.use(requestLogger((level, event, fields) => entries.push({ level, event, ...fields })));
    app.get('/ok', (_req, res) => void res.send('ok'));
    app.get('/fail', (_req, res) => void res.status(503).end());
    app.get('/healthz', (_req, res) => void res.send('ok'));
    const server = await serve(app);
    await (await fetch(`${server.url}/ok?code=secret`)).text();
    await (await fetch(`${server.url}/fail`)).text();
    await (await fetch(`${server.url}/healthz`)).text();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(entries).toEqual([
      expect.objectContaining({ level: 'info', event: 'http_request', method: 'GET', path: '/ok', status: 200, durationMs: expect.any(Number) }),
      expect.objectContaining({ level: 'error', path: '/fail', status: 503 }),
    ]);
    expect(entries.map((entry) => entry.aborted)).toEqual([undefined, undefined]);
    expect(JSON.stringify(entries)).not.toContain('secret');
  });
});
