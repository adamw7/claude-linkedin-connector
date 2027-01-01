import { type Request, Router } from 'express';
import { decodePercent } from '../html.js';
import { LinkedInClient } from '../linkedin/client.js';
import { imagePixels, MAX_IMAGE_PIXELS } from '../linkedin/formats.js';
import { checkMedia, type LoadedMedia, maxMediaBytes, megabytes } from '../linkedin/media.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { COPIES } from '../mcp/attachments.js';
import { describeError, errorKind } from '../mcp/errors.js';
import type { MediaBudget } from '../mcp/media-budget.js';
import { type UploadKind, UPLOADS, type UploadPage } from '../mcp/upload-page.js';
import { createUploads } from '../mcp/uploads.js';
import { UserInputError } from '../errors.js';
import type { Sealer } from './crypto.js';
import { declaredSize, Room } from './large-bodies.js';
import type { Logger } from './logger.js';
import type { PageWording } from '../mcp/wording/types.js';
import type { LinkedInGrant } from './oauth-context.js';
import type { Tokens } from './oauth-tokens.js';
import { pageWords, sendUploadPage } from './pages.js';

/** How long the link works: long enough to look for a photo, and for a second one that was forgotten. */
const TICKET_TTL_MS = 30 * 60 * 1000;
/** How long LinkedIn gets to process a file before the page says that it is done all the same: publishing waits for that again. */
const PROCESSING_MS = 20_000;
/** How long nothing of a file may come before it is given up: then the connection was lost, and its room is of use to others. */
const STALLED_MS = 30_000;
/** The size of the largest file of any kind. */
const LARGEST = Math.max(...(Object.keys(UPLOADS) as UploadKind[]).map((kind) => maxMediaBytes(kind, {})));
/** What is left for the files of others while somebody sends the largest. */
const SPARE_BYTES = 50 * 1024 * 1024;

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

export interface UploadRouterOptions extends Pick<Tokens, 'counts'> {
  sealer: Sealer;
  version: ApiVersion;
  apiBaseUrl: string;
  fetch?: typeof globalThis.fetch;
  /** For the copies made to send a file on, as for those of a post. */
  mediaBudget: MediaBudget;
  logger: Logger;
  /** The language of the page, instead of the browser's. */
  language?: string;
  now?: () => number;
}

/** Whether the `kind` or `count` of a link is one that can be; anything else says that the link was damaged. */
const kindOf = (value: unknown): UploadKind | undefined => (typeof value === 'string' && Object.hasOwn(UPLOADS, value) ? (value as UploadKind) : undefined);

/** Reads a request's body into `file`, which has its size, however slowly it comes. Joining its parts at the end would take twice the memory. */
async function receive(req: Request, file: Buffer): Promise<void> {
  const stalled = setTimeout(() => req.destroy(), STALLED_MS);
  try {
    let at = 0;
    // Node's parser never hands on more than the size says, and fails when it ends before that.
    for await (const part of req as AsyncIterable<Buffer>) {
      at += part.copy(file, at);
      stalled.refresh();
    }
  } finally {
    clearTimeout(stalled);
  }
}

/**
 * The page behind the link Claude gives out where files attached to the chat can't be passed on, as on a phone: the user picks them there,
 * and they go straight on to LinkedIn, one request for each. Nothing is published, and nothing is kept here.
 */
export function uploadRouter({ sealer, counts, version, apiBaseUrl, fetch, mediaBudget, logger, language, now = Date.now }: UploadRouterOptions): Router {
  const router = Router();
  const { upload, uploadVideo } = createUploads({ now });
  // Apart from the media of posts, for which nobody should have to wait until someone else's file has come in. Those never wait for room
  // here, so a file that has it can wait for them.
  const room = new Room(LARGEST, SPARE_BYTES);

  router.get('/upload', (req, res) => {
    const kind = kindOf(req.query.kind) ?? 'image';
    sendUploadPage(res, pageWords(req, language), { kind, count: Number(req.query.count) > 1 ? UPLOADS[kind].most : 1 });
  });

  /** Reads the file and passes it on; resolves with its receipt. */
  const accept = async (req: Request, ticket: Ticket, size: number, signal: AbortSignal): Promise<string> => {
    const { account, kind, owner, at } = ticket;
    const limit = maxMediaBytes(kind, {});
    if (size > limit) throw new Unsuitable(`This ${UPLOADS[kind].noun} is larger than ${megabytes(limit)} MB. Choose a smaller one.`, 'tooLarge', megabytes(limit));
    const place = await room.take(account, size, signal);
    if (!place) throw new UserInputError('Other files of yours are still on their way. Choose this one again once they are done, or in a minute if the connection was lost.');
    const reservations = [place];
    try {
      const data = Buffer.allocUnsafeSlow(size);
      // Right away, so that its memory is free again whatever becomes of it.
      place.hold([data], 0);
      await receive(req, data);
      const filename = decodePercent(req.get('x-file-name') ?? '') || undefined;
      const media = await checkMedia({ data, filename }, filename ?? `This ${UPLOADS[kind].noun}`, kind, { signal });
      if (kind === 'image' && (imagePixels(media.data) ?? 0) >= MAX_IMAGE_PIXELS) throw new Unsuitable('This image has more than 36 megapixels, which LinkedIn may refuse. Choose a smaller copy.', 'tooManyPixels');
      // With what it was converted to, if it was.
      place.hold([data, media.data], 0);
      // Only now, as sending it on takes the server moments. A video, which takes the longest to come in, has none to wait for.
      if (COPIES[kind] > 0) reservations.push(await mediaBudget.reserve(media.data.length * COPIES[kind], signal));
      const client = new LinkedInClient({ accessToken: at, version, apiBaseUrl, fetch, signal });
      const until = now() + PROCESSING_MS;
      const urn =
        kind === 'video' ? (await uploadVideo(client, owner, { media }, until, () => {})).urn : await upload(client, kind === 'image' ? 'images' : 'documents', owner, media, until);
      return receiptFor(sealer, ticket, urn, media);
    } finally {
      for (const { release } of reservations) release();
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
      const receipt = await accept(req, ticket, size, left.signal);
      logger('info', 'file_uploaded', { kind, member, bytes: size, requestId });
      res.set('Cache-Control', 'no-store').json({ receipt });
    } catch (error) {
      // Nobody is there to be told once the browser has left, which reading the file may notice before the response does.
      if (req.socket.destroyed) return;
      logger('warn', 'upload_failed', { kind, member, bytes: size, requestId, error: errorKind(error) });
      const { reason, detail } = error instanceof Unsuitable ? error : {};
      refuse(400, describeError(error, 'remote'), reason, detail);
    }
  });

  return router;
}
