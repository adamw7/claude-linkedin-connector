import express, { type Request, type Response, Router } from 'express';
import { decodePercent } from '../html.js';
import { LinkedInClient } from '../linkedin/client.js';
import { checkMedia, imagePixels, type LoadedMedia, MAX_IMAGE_PIXELS, maxMediaBytes, megabytes } from '../linkedin/media.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { describeError, errorKind } from '../mcp/errors.js';
import type { MediaBudget } from '../mcp/media-budget.js';
import { type UploadKind, UPLOADS, type UploadPage } from '../mcp/upload-page.js';
import { createUploads } from '../mcp/uploads.js';
import { UserInputError } from '../errors.js';
import type { Sealer } from './crypto.js';
import { declaredSize } from './large-bodies.js';
import type { Logger } from './logger.js';
import type { PageWording } from '../mcp/wording/types.js';
import type { LinkedInGrant, OAuthServer } from './oauth-server.js';
import { pageWords, sendUploadPage } from './pages.js';

/** How long the link works: long enough to look for a photo, and for a second one that was forgotten. */
const TICKET_TTL_MS = 30 * 60 * 1000;
/** How long LinkedIn gets to process a file before the page says that it is done all the same: publishing waits for that again. */
const PROCESSING_MS = 20_000;

/** What the link to the page carries, encrypted: the server keeps nothing itself, so any replica can take the file. */
interface Ticket {
  /** Whose connection made it. */
  account: string;
  kind: UploadKind;
  /** The URN of who will publish the file: LinkedIn lets nobody else. */
  owner: string;
  /** The LinkedIn access token. */
  at: string;
  /** The connection it was made over, and the member: the link works only as long as both count. */
  connection: string;
  sub?: string;
  email?: string;
  /** Epoch milliseconds. */
  exp: number;
}

const TICKET = 'upload-ticket';
/** Binds a receipt to the account the file was uploaded for. */
const receiptUse = (account: string) => `upload-receipt ${account}`;

export interface UploadPageOptions {
  sealer: Sealer;
  publicUrl: URL;
  /** Stands for the account whose request is served. */
  account: string;
  /** Stands for the connection it comes over, and what that has of LinkedIn. */
  connection: string;
  grant: LinkedInGrant;
  now?: () => number;
}

/** Links to the upload page for one account, and the receipts it gives for the files. */
export function uploadPageFor({ sealer, publicUrl, account, connection, grant: { at, sub, email }, now = Date.now }: UploadPageOptions): UploadPage {
  return {
    link(kind, owner, count) {
      const ticket: Ticket = { account, kind, owner, at, connection, sub, email, exp: now() + TICKET_TTL_MS };
      const url = new URL('/upload', publicUrl);
      url.searchParams.set('kind', kind);
      if (count > 1) url.searchParams.set('count', String(count));
      // Browsers don't send what follows the #, so the ticket is in no log on the way. The page's script sends it in a header.
      url.hash = sealer.seal(TICKET, ticket);
      return { url: url.href, expiresInMinutes: TICKET_TTL_MS / 60_000 };
    },
    open(receipt) {
      const at = receipt.lastIndexOf('/');
      const [claim, mac] = [receipt.slice(0, at), receipt.slice(at + 1)];
      if (at < 0 || !sealer.macMatches(receiptUse(account), claim, mac)) return undefined;
      const [urn, owner, size, mimeType, name] = claim.split('/').map((part) => decodePercent(part)!) as [string, string, string, string, string];
      return { urn, owner, size: Number(size), mimeType, filename: name || undefined };
    },
  };
}

/** What the user brings back to Claude for an uploaded file: LinkedIn's name for it, and what the question whether to publish it says about it. Signed, so that nobody can make one up. */
function receiptFor(sealer: Sealer, { account, owner }: Ticket, urn: string, { data, mimeType, filename = '' }: LoadedMedia): string {
  const claim = [urn, owner, String(data.length), mimeType, filename].map((part) => encodeURIComponent(part).replaceAll('%3A', ':')).join('/');
  return `${claim}/${sealer.mac(receiptUse(account), claim)}`;
}

/** Why the server doesn't take a file, by what the page says of it in the user's language; what else goes wrong it has in English only. */
type Reason = keyof Pick<PageWording['upload'], 'ended' | 'noSize' | 'empty' | 'tooLarge' | 'tooManyPixels'>;
class Unsuitable extends UserInputError {
  /** `detail` is what the page fills in. */
  constructor(
    message: string,
    readonly reason: Reason,
    readonly detail?: number,
  ) {
    super(message);
  }
}

export interface UploadRouterOptions extends Pick<OAuthServer, 'counts'> {
  sealer: Sealer;
  version: ApiVersion;
  apiBaseUrl: string;
  fetch?: typeof globalThis.fetch;
  mediaBudget: MediaBudget;
  logger: Logger;
  /** The language of the page, instead of the browser's. */
  language?: string;
  now?: () => number;
}

/** Whether the `kind` or `count` of a link is one that can be; anything else says that the link was damaged. */
const kindOf = (value: unknown): UploadKind | undefined => (typeof value === 'string' && Object.hasOwn(UPLOADS, value) ? (value as UploadKind) : undefined);

/**
 * The page behind the link Claude gives out where files attached to the chat can't be passed on, as on a phone: the user picks them there,
 * and they go straight on to LinkedIn, one request for each. Nothing is published, and nothing is kept here.
 */
export function uploadRouter({ sealer, counts, version, apiBaseUrl, fetch, mediaBudget, logger, language, now = Date.now }: UploadRouterOptions): Router {
  const router = Router();
  const { upload, uploadVideo } = createUploads({ now });

  router.get('/upload', (req, res) => {
    const kind = kindOf(req.query.kind) ?? 'image';
    sendUploadPage(res, pageWords(req, language), { kind, count: Number(req.query.count) > 1 ? UPLOADS[kind].most : 1 });
  });

  /** Reads the file and passes it on; resolves with its receipt. */
  const accept = async (req: Request, res: Response, ticket: Ticket, size: number, signal: AbortSignal): Promise<string> => {
    const { kind, owner, at } = ticket;
    const limit = maxMediaBytes(kind, {});
    if (size > limit) throw new Unsuitable(`This ${UPLOADS[kind].noun} is larger than ${megabytes(limit)} MB. Choose a smaller one.`, 'tooLarge', megabytes(limit));
    const reservation = await mediaBudget.reserve(size * 2, signal);
    try {
      await new Promise<void>((resolve, reject) => express.raw({ type: () => true, limit, inflate: false })(req, res, (error?: unknown) => (error ? reject(error as Error) : resolve())));
      const filename = decodePercent(req.get('x-file-name') ?? '') || undefined;
      const media = await checkMedia({ data: req.body as Buffer, filename }, filename ?? `This ${UPLOADS[kind].noun}`, kind, { signal });
      if (kind === 'image' && (imagePixels(media.data) ?? 0) >= MAX_IMAGE_PIXELS) throw new Unsuitable('This image has more than 36 megapixels, which LinkedIn may refuse. Choose a smaller copy.', 'tooManyPixels');
      reservation.hold([media.data], 1);
      const client = new LinkedInClient({ accessToken: at, version, apiBaseUrl, fetch, signal });
      const until = now() + PROCESSING_MS;
      const urn =
        kind === 'video' ? (await uploadVideo(client, owner, { media }, until, () => {})).urn : await upload(client, kind === 'image' ? 'images' : 'documents', owner, media, until);
      return receiptFor(sealer, ticket, urn, media);
    } finally {
      reservation.release();
    }
  };

  router.post('/upload', async (req, res) => {
    const refuse = (status: number, error: string, reason?: Reason, detail?: number) => void res.status(status).set('Cache-Control', 'no-store').json({ error, reason, detail });
    const ticket = sealer.unseal<Ticket>(TICKET, req.get('x-upload-ticket') ?? '');
    if (!ticket || ticket.exp <= now() || !counts(ticket.connection, ticket)) return refuse(403, 'This link no longer works. Ask Claude for a new one.', 'ended');
    const size = declaredSize(req);
    if (size === undefined) return refuse(411, 'Your browser did not say how large the file is. Try another one.', 'noSize');
    if (size === 0) return refuse(400, 'This file is empty. Choose another one.', 'empty');
    const left = new AbortController();
    res.once('close', () => left.abort());
    const requestId = req.get('x-request-id');
    const { kind, sub: member } = ticket;
    try {
      const receipt = await accept(req, res, ticket, size, left.signal);
      logger('info', 'file_uploaded', { kind, member, bytes: size, requestId });
      res.set('Cache-Control', 'no-store').json({ receipt });
    } catch (error) {
      if (left.signal.aborted) return;
      logger('warn', 'upload_failed', { kind, member, bytes: size, requestId, error: errorKind(error) });
      const { reason, detail } = error instanceof Unsuitable ? error : {};
      refuse(400, describeError(error, 'remote'), reason, detail);
    }
  });

  return router;
}
