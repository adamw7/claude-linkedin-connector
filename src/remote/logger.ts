import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { REQUEST_ID } from '../linkedin/request-id.js';

export type LogLevel = 'info' | 'warn' | 'error';

/** Writes one event; `fields` must never contain tokens, codes or other secrets. */
export type Logger = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export const silentLogger: Logger = () => {};

/** Causes logged below an error; enough for any real chain, and an end to one that loops. */
const MAX_CAUSES = 5;

/**
 * Errors have no enumerable fields, so JSON would show them as `{}`. The code and cause matter most for network
 * failures, whose own message is a bare "fetch failed". When a host has several addresses, as LinkedIn has, the cause says
 * nothing either: only its `errors` tell which address failed, and how.
 */
function serialize(value: unknown, causes = MAX_CAUSES): unknown {
  if (!(value instanceof Error)) return value;
  const { name, message, code, stack, cause } = value as NodeJS.ErrnoException;
  return {
    name,
    message,
    code,
    stack,
    errors: value instanceof AggregateError ? value.errors.map(String) : undefined,
    cause: cause instanceof Error && causes > 0 ? serialize(cause, causes - 1) : undefined,
  };
}

/** Logs one JSON object per line (stderr by default), the format log collectors ingest without parsing rules. */
export function jsonLogger(write: (line: string) => void = (line) => process.stderr.write(line), now: () => Date = () => new Date()): Logger {
  return (level, event, fields = {}) => {
    const entry: Record<string, unknown> = { time: now().toISOString(), level, event };
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) entry[key] = serialize(value);
    write(`${JSON.stringify(entry)}\n`);
  };
}

/** The request path without the query string; unlike `req.path`, unaffected by mounted middleware. */
export function pathOf(req: Request): string {
  return req.originalUrl.split('?', 1)[0]!;
}

/**
 * Tags each request with an ID: the one a proxy in front sent as `X-Request-Id`, or a new UUID. It is
 * echoed in the response and logged with the request, its tool calls and errors, so they can be matched up.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get('x-request-id');
  const id = incoming !== undefined && REQUEST_ID.test(incoming) ? incoming : randomUUID();
  // Kept on the request headers so the MCP handler, which only sees a copy of the request, can read it too.
  req.headers['x-request-id'] = id;
  res.set('X-Request-Id', id);
  next();
};

/**
 * Logs each request once it is over, including those whose client left before the answer was complete
 * (`aborted`), e.g. as a tool call took longer than it waits. Only the path is logged: OAuth query strings
 * carry codes and state, and bodies carry tokens and post text. `memberOf` says who sent a request, once it is over: Claude's
 * all come from the same few addresses, so the client IP doesn't.
 */
export function requestLogger(
  logger: Logger,
  memberOf: (req: Request) => string | undefined = () => undefined,
  now: () => number = performance.now.bind(performance),
): RequestHandler {
  return (req, res, next) => {
    const start = now();
    // Read now: once the client is gone, so is its address.
    const { ip } = req;
    // Not `finish`, which never comes for a request whose client left.
    res.once('close', () => {
      const path = pathOf(req);
      if (path === '/healthz') return;
      // Until the headers are sent, the status code is a mere default, 200.
      const status = res.headersSent ? res.statusCode : undefined;
      logger(res.statusCode >= 500 ? 'error' : 'info', 'http_request', {
        method: req.method,
        path,
        status,
        aborted: res.writableFinished ? undefined : true,
        durationMs: Math.round(now() - start),
        ip,
        member: memberOf(req),
        requestId: req.get('x-request-id'),
      });
    });
    next();
  };
}
