import type { RequestHandler } from 'express';
import { VERSION } from '../version.js';
import type { Sealer } from './crypto.js';

/** Where the server says how it sees a request, to whoever has its secret: only `doctor`, run with the server's own settings. */
export const REPORT_PATH = '/doctor';
export const REPORT_HEADER = 'x-connector-doctor';
const PURPOSE = 'doctor';
const VALID_MS = 60_000;

/** What the server says about itself, and about the request, as its proxies passed it on. */
export interface SelfReport {
  version: string;
  /** The address it takes the client to be at, by TRUST_PROXY. */
  ip: string;
  /** Who made the connection to it. */
  peer: string;
  /** The X-Forwarded-For header as it came. */
  forwarded?: string;
}

/** The header's value that has the server answer. */
export const reportTicket = (sealer: Sealer, now = Date.now()): string => sealer.seal(PURPOSE, { exp: now + VALID_MS });

/** Answers `doctor`; for anybody else, there is nothing here. */
export const selfReport = (sealer: Sealer): RequestHandler => (req, res, next) => {
  const ticket = sealer.unseal<{ exp: number }>(PURPOSE, req.get(REPORT_HEADER) ?? '');
  if (!ticket || ticket.exp < Date.now()) return next();
  // Neither is there once the client has gone, who then needs no answer.
  const { ip = '', socket: { remoteAddress: peer = '' } } = req;
  const report: SelfReport = { version: VERSION, ip, peer, forwarded: req.get('x-forwarded-for') };
  res.set('Cache-Control', 'no-store').json(report);
};
