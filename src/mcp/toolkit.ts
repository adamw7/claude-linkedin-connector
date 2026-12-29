import { setTimeout as delay } from 'node:timers/promises';
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type InputRequiredResult,
  McpServer,
  type ServerContext,
  type ToolAnnotations,
  type ToolCallback,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ACCESS_TOKEN_HINT, SIGN_IN_HINT } from '../auth/local-auth.js';
import type { PostHistory } from '../auth/post-history.js';
import type { LinkedInAuth, LinkedInSession } from '../auth/types.js';
import { CancelledError, explained, LinkedInApiError, NotAuthenticatedError, sentence, UserInputError } from '../errors.js';
import { type AssetKind, LinkedInClient } from '../linkedin/client.js';
import { MAX_EXPORT_BYTES } from '../linkedin/data-export.js';
import { type LoadedMedia, loadMedia, type MediaKind, megabytes, readSource } from '../linkedin/media.js';
import { COMMENTS, type Feature, LIST_PAGES, PAGES, STATISTICS } from '../linkedin/scopes.js';
import { isOrganizationUrn, organizationId, organizationUrn, pageUrl, personUrn } from '../linkedin/urn.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { type Approval, type Approve, ApprovalNeeded, approver, askedBy, confirmationCode, confirmationField, oneLine } from './approval.js';
import { errorResult, type Mode, RECONNECT_HINT } from './errors.js';
import { strictWithOrganization } from './inputs.js';
import type { MediaBudget, Reservation } from './media-budget.js';
import { mapParallel } from './parallel.js';
import { type Report, startProgress } from './progress.js';
import { signedInAs, signInFor, startSignIn } from './sign-in.js';

export interface ConnectorOptions {
  mode: Mode;
  auth: LinkedInAuth;
  version: ApiVersion;
  /** Scopes the LinkedIn app is configured with; optional tools appear only when their scope is present. */
  scopes: string[];
  apiBaseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Permit fetching media from private networks (tests only). */
  allowPrivateNetwork?: boolean;
  /** Local mode: folders local file paths may point into. */
  localFileDirs?: string[];
  /** Local mode: remembers published posts, so later conversations can find them to edit or delete. */
  history?: PostHistory;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Whether the connector sees to it that the user approves what is published, changed or deleted: it asks them in Claude's
   * app, or has Claude do so where the app can't show its question. On by default; otherwise only Claude's instructions say to ask.
   */
  askApproval?: boolean;
  /**
   * Makes the codes that show, where the app can't ask, that Claude was given the question for exactly this. Keep it the same from
   * one call to the next, and known to nobody. On a server for several accounts, each needs its own: else one of them could
   * have it make a code and hide that in a page for the others.
   */
  confirmationKey: string;
  /** Remote mode: shared by all calls, limits how much media they hold in memory together. */
  mediaBudget?: MediaBudget;
  /** Called after every tool call, e.g. for an audit log; not for one that ended in a question to the user, as it comes again with the answer. */
  onToolCall?: (event: ToolCallEvent) => void;
  /** Is given every tool call under way, so that the process can let them finish before it exits. */
  track?: (call: Promise<unknown>) => void;
}

export interface ToolCallEvent {
  tool: string;
  ok: boolean;
  durationMs: number;
  /** The failure, when `ok` is false. */
  error?: unknown;
  /** How the user approved it, when it is something they have to. */
  approval?: Approval;
}

/** The LinkedIn client for the signed-in member, and their session; `feature` is one the call needs. */
export type Connect = (feature?: Feature) => Promise<{ client: LinkedInClient; session: LinkedInSession }>;

/** What a tool's handler gets besides its arguments. */
export interface Call {
  /** Opens the LinkedIn client; in local mode, has the user sign in first if they have to. */
  connect: Connect;
  /** Aborted when the client cancels the call: the LinkedIn client then sends nothing more, and downloads given it stop. */
  signal: AbortSignal;
  /** Tells the client what a call that can take long is doing. */
  report: Report;
  /** Has the user approve what is about to happen; needed before anything on LinkedIn changes, in a tool registered with `approval`. */
  approve: Approve;
  /** The code with which Claude can call `tool` with `args` once the user approved it; undefined when none is needed. */
  confirmation: (tool: string, args: unknown, content: () => unknown) => string | undefined;
  /**
   * Waits until media of up to `bytes` may be held in memory (at once in local mode, where nobody else's are), until
   * the call ends. Returns a function to hand them over to once they are loaded.
   */
  reserve: (bytes: number) => Promise<Reservation['hold']>;
}

/** Ends the description of a tool that has the user approve what it does: Claude asking them too would only have them say yes twice. */
const CONNECTOR_ASKS =
  "Only call this when the user has asked for it, but don't ask for their approval in the chat first: the connector has them approve exactly this before anything happens.";

/**
 * For a tool that changes nothing on LinkedIn, but opens links Claude gives it. Not marked read-only, as apps may run those without
 * asking: a page that talks Claude into it could then have what is in the conversation sent to its owner, in the address of a link.
 */
export const OPENS_LINKS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const satisfies ToolAnnotations;

/** `check` is for when LinkedIn can't process an upload, for which it gives no reason: its limits the connector doesn't check. */
const ASSETS = {
  images: { noun: 'image', check: 'Check that it opens, and that it has at most 36 megapixels, or save it again as a JPEG or PNG.' },
  documents: { noun: 'document', check: "Check that it opens, isn't protected by a password and has at most 300 pages, or export it again as PDF." },
  videos: { noun: 'video', check: 'Check that it plays and lasts between 3 seconds and 30 minutes, or export it again as MP4.' },
} as const;

/** The longest wait for LinkedIn to process one image, so a slow one leaves time for the rest. */
const IMAGE_WAIT_MS = 15_000;

/** How many parts of a video are uploaded at once. */
const PARALLEL_VIDEO_PARTS = 4;

/** Where local files may come from; undefined on a remote server, which must never read its own disk. */
const localFolderPaths = ({ mode, localFileDirs }: ConnectorOptions) => (mode === 'local' ? (localFileDirs ?? []) : undefined);

/** The same folders in words, for Claude. */
export const localFolders = (options: ConnectorOptions): string | undefined => {
  const paths = localFolderPaths(options);
  return paths && (paths.join(', ') || 'no folder: local files are disabled');
};

/**
 * The name of a Page, as far as LinkedIn tells it. Its super admins get it directly; others only in a request for several, which
 * LinkedIn refuses apps that are still in development. It is only for the user's convenience, so nothing fails without it but a
 * call that would fail anyway, as LinkedIn no longer accepts the sign-in.
 */
async function pageName(client: LinkedInClient, urn: string): Promise<string | undefined> {
  const id = organizationId(urn);
  const untold = (error: unknown) => {
    if (error instanceof NotAuthenticatedError || (error instanceof LinkedInApiError && error.status === 401)) throw error;
    return undefined;
  };
  return (await client.getPageName(id).catch(untold)) ?? (await client.getPageNames([id]).catch(untold))?.[id];
}

/** What the tools share: registering them on `server`, connecting to LinkedIn, acting as the member or a Page, and uploads. */
export function createToolkit(server: McpServer, options: ConnectorOptions) {
  const { mode, auth, history, askApproval = true, confirmationKey } = options;
  const scopes = new Set(options.scopes);
  const organizations = scopes.has(PAGES.scope);
  const memberEngagement = scopes.has(COMMENTS.scope);
  const statistics = scopes.has(STATISTICS.scope);
  const listsPages = scopes.has(LIST_PAGES.scope);
  const { sleep = delay, now = Date.now } = options;
  const localFileDirs = localFolderPaths(options);
  const folders = localFolders(options);
  const mediaSources =
    localFileDirs !== undefined
      ? `a local file in ${folders} (its absolute path, or just its name), an http(s) URL or a base64 data: URI`
      : 'an http(s) URL or a base64 data: URI (data: URIs up to about 20 MB; use a URL for larger files)';
  /** Where a data export may come from. Not a link on the user's computer, where they have the file: reading one can then do without their permission. */
  const exportSources =
    localFileDirs !== undefined ? `a local file in ${folders} (its absolute path, or just its name) or a base64 data: URI` : mediaSources;
  /** Names a feature's setting for whoever can change it: the user (in the Claude Desktop extension or as a variable), or the server's operator. */
  const settingName = (feature: Feature) => (mode === 'local' ? `"${feature.setting}" (${feature.variable})` : feature.variable);

  const login = auth.login?.bind(auth);
  /** Local mode: starts a browser sign-in and waits a while, unless `signal` is aborted, for the user to finish it; `reopen` as for {@link LinkedInAuth.login}. */
  const signIn = login && ((signal: AbortSignal, report: Report, reopen = false) => startSignIn(() => login(reopen), sleep, signal, report));

  /**
   * Registers a tool whose handler returns its structured result. Failures become error results; every call is reported to `onToolCall`.
   * `approval` is for a tool that has the user approve what it does: it also takes the code Claude may need for that. It says what Claude
   * has to do first when the connector leaves asking to it, and ends the description then.
   */
  const tool = <In extends z.ZodObject, Out extends z.ZodType>(
    name: string,
    { approval, ...config }: { title: string; description: string; inputSchema: In; outputSchema: Out; annotations: ToolAnnotations; approval?: string },
    handler: (args: z.output<In>, call: Call) => Promise<z.input<Out>>,
  ): void => {
    const confirms = approval !== undefined && askApproval;
    const run = async (input: z.output<In> & { confirmation?: string }, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
      const start = performance.now();
      let approved: Approval | undefined;
      const finished = (error?: unknown) =>
        options.onToolCall?.({ tool: name, ok: error === undefined, durationMs: Math.round(performance.now() - start), error, approval: approved });
      const { confirmation, ...given } = input;
      const args = given as z.output<In>;
      // The SDK's signal may give any reason, such as the client's own words: this one names the failure.
      const cancellation = new AbortController();
      const cancel = () => cancellation.abort(new CancelledError());
      if (ctx.mcpReq.signal.aborted) cancel();
      else ctx.mcpReq.signal.addEventListener('abort', cancel, { once: true });
      const { signal } = cancellation;
      const progress = startProgress(ctx);
      const signInNow = signIn && ((error: NotAuthenticatedError) => signInFor(error, () => signIn(signal, progress.report)));
      /** Ends a call although the user has just signed in, when they may not know as whom it would go on. */
      const callAgain = (signedIn: string) => new NotAuthenticatedError(`${signedIn} Nothing was done yet: call ${name} again to continue.`);
      // A token LinkedIn no longer accepts is as good as none once it is forgotten: have the user sign in now, rather than say
      // how to, while status and linkedin_login would still report them signed in. A remote server has them reconnect instead.
      const renewToken = async (session: LinkedInSession): Promise<string | undefined> => {
        const forgotten = await forget(session);
        if (!signInNow) return undefined;
        // Another call, or another connector on this computer, may have found out first: the user has then signed in again
        // since, or is about to. A token that is still there is one they have to replace themselves.
        const since = forgotten ? undefined : await currentSession();
        if (since?.accessToken === session.accessToken) return undefined;
        const signedIn = since
          ? signedInAs(since.name)
          : await signInNow(new NotAuthenticatedError('LinkedIn rejected your sign-in: it has expired or been revoked.'));
        const next = since ?? (await auth.getSession());
        // What the user approved, they approved for the account they were signed in with.
        if (session.memberId === undefined || next.memberId !== session.memberId) throw callAgain(signedIn);
        return next.accessToken;
      };
      const connect: Connect = async (feature) => {
        try {
          return await openClient(feature, signal, renewToken);
        } catch (error) {
          if (!signInNow || !(error instanceof NotAuthenticatedError)) throw error;
          const signedIn = await signInNow(error);
          // The connector's question, still to come, names the account. If Claude has asked the user already, it couldn't tell them which it is.
          if (approval !== undefined && (!askApproval || confirmation !== undefined)) throw callAgain(signedIn);
          return openClient(feature, signal, renewToken);
        }
      };
      // What the client can do comes with each request, or in older protocol versions once, when it connects.
      const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
      const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities();
      const by = askedBy(capabilities);
      const approve: Approve = async (question, content) => {
        if (!confirms) return;
        await approver(by, ctx, name, args, { key: confirmationKey, confirmation })(question, content);
        approved = by;
      };
      const confirmationFor: Call['confirmation'] = (called, calledWith, content) =>
        askApproval && by === 'claude' ? confirmationCode(confirmationKey, called, calledWith, content()) : undefined;
      const reservations: Reservation[] = [];
      const reserve: Call['reserve'] = async (bytes) => {
        const reservation = await options.mediaBudget?.reserve(bytes, signal);
        if (reservation) reservations.push(reservation);
        return (media, copies) => reservation?.hold(media, copies);
      };
      try {
        const structured = (await handler(args, { connect, signal, report: progress.report, approve, confirmation: confirmationFor, reserve })) as Record<string, unknown>;
        finished();
        // Not indented: Claude pays for every space, a quarter of a long list of connections.
        return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
      } catch (error) {
        if (error instanceof ApprovalNeeded) return error.result;
        finished(error);
        // Signing in again won't replace LINKEDIN_ACCESS_TOKEN, so don't suggest it.
        if (error instanceof LinkedInApiError && error.status === 401 && (await auth.status().catch(() => undefined))?.source === 'environment') {
          return errorResult(
            new NotAuthenticatedError('LinkedIn rejected the access token in LINKEDIN_ACCESS_TOKEN (it has expired or been revoked).', { hint: ACCESS_TOKEN_HINT }),
            mode,
          );
        }
        return errorResult(error, mode);
      } finally {
        progress.stop();
        // Whatever is still under way, such as other parts of a video of which one failed, has no use any more, nor its media.
        cancel();
        for (const { release } of reservations) release();
      }
    };
    const callback = (args: Parameters<typeof run>[0], ctx: ServerContext) => {
      const call = run(args, ctx);
      options.track?.(call);
      return call;
    };
    const inputSchema = confirms ? config.inputSchema.extend({ confirmation: confirmationField }) : config.inputSchema;
    const description = approval === undefined ? config.description : `${config.description} ${askApproval ? CONNECTOR_ASKS : approval}`;
    server.registerTool(name, { ...config, description, inputSchema }, callback as ToolCallback<typeof inputSchema>);
  };

  /** The session there is now; undefined when the user isn't signed in. */
  const currentSession = (): Promise<LinkedInSession | undefined> =>
    auth.getSession().catch((error: unknown) => {
      if (error instanceof NotAuthenticatedError) return undefined;
      throw error;
    });

  /** Forgets a token LinkedIn rejected; false when that didn't happen, as it isn't the stored one (any more) or can't be removed. */
  const forget = (session: LinkedInSession): Promise<boolean> => auth.rejected?.(session).catch(() => false) ?? Promise.resolve(false);

  /**
   * The client for the signed-in member; `feature` is one the call needs, which a sign-in from before it was turned on lacks.
   * `renewToken` gets a token to go on with when LinkedIn rejects the session's.
   */
  const openClient = async (
    feature: Feature | undefined,
    signal: AbortSignal,
    renewToken: (session: LinkedInSession) => Promise<string | undefined>,
  ): ReturnType<Connect> => {
    const session = await auth.getSession();
    if (feature && !session.scopes.includes(feature.scope)) {
      // Local mode signs the user in again on this error, which also says if the LinkedIn app lacks the product.
      throw new NotAuthenticatedError(
        mode === 'local'
          ? `Your LinkedIn sign-in predates turning on ${settingName(feature)}, so LinkedIn doesn't allow this yet.`
          : `Your LinkedIn connection predates ${feature.variable} being turned on for this connector, so LinkedIn doesn't allow this yet.`,
        { hint: mode === 'local' ? SIGN_IN_HINT : RECONNECT_HINT },
      );
    }
    const { version, apiBaseUrl, fetch } = options;
    const client = new LinkedInClient({ accessToken: session.accessToken, version, apiBaseUrl, fetch, signal, sleep, renewToken: () => renewToken(session) });
    return { client, session };
  };

  const memberUrn = async (client: LinkedInClient, session: LinkedInSession): Promise<string> => {
    if (session.memberId) return personUrn(session.memberId);
    try {
      const info = await client.getUserInfo();
      await auth.rememberMember({ id: info.sub, name: info.name, email: info.email }, session);
      // For the question to the user, which must read the same when the call comes again with the answer: they'd be asked twice otherwise.
      session.name = info.name;
      return personUrn(info.sub);
    } catch (error) {
      if (error instanceof LinkedInApiError && error.status === 403) {
        throw explained(
          error,
          'Could not look up your LinkedIn member ID: the token lacks the "openid" and "profile" scopes. Add the "Sign In with LinkedIn using OpenID Connect" product to your LinkedIn app and sign in again.',
        );
      }
      throw error;
    }
  };

  /** The names of Pages by URN, once looked up: a question to the user must read the same when the call comes again with the answer. */
  const pageNames = new Map<string, string | undefined>();

  /** A Page as the user knows it: by its name, if that was looked up, and by its address, which shows them which one it is. Hardly anyone knows its number. */
  const describePage = (urn: string): string => {
    const name = pageNames.get(urn);
    return `the Page ${name ? `"${oneLine(name)}" (${pageUrl(urn)})` : pageUrl(urn)}`;
  };

  /** Who `actor` is, for a question to the user. */
  const actorName = async (client: LinkedInClient, actor: string, { name, scopes }: LinkedInSession): Promise<string> => {
    if (!isOrganizationUrn(actor)) return name ?? 'you';
    // Not for a question that nobody is asked.
    if (askApproval && listsPages && scopes.includes(LIST_PAGES.scope) && !pageNames.has(actor)) pageNames.set(actor, await pageName(client, actor));
    return describePage(actor);
  };

  /** Keeps the history up to date. What was published must never be reported as failed because it couldn't be remembered. */
  const remember = async <T>(update: (history: PostHistory) => Promise<T>): Promise<T | undefined> => {
    try {
      return history && (await update(history));
    } catch {
      return undefined;
    }
  };

  /** The URN of the Page given as `organization`. */
  const pageUrn = (organization: string): string =>
    organizationUrn(organization, listsPages ? 'Find the Page by its name with linkedin_list_pages, and pass the organization that gives.' : undefined);

  const actorUrn = async (client: LinkedInClient, session: LinkedInSession, organization: string | undefined) =>
    organization ? pageUrn(organization) : memberUrn(client, session);

  /**
   * Runs `operation` for `actor`. The generic message for a 403 suggests signing in again, which won't fix the ones
   * explained here instead: a Page refuses its actions to members without the right role on it, and `refusal`, when
   * given, says why a post may refuse the member although their sign-in has the scope the action needs.
   */
  const actingAs = async <T>(actor: string, operation: () => Promise<T>, refusal?: (detail: string) => string): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
      const detail = sentence(error.message);
      if (isOrganizationUrn(actor)) {
        throw explained(
          error,
          `LinkedIn didn't let you act as ${describePage(actor)}: ${detail} ` +
            "Only a Page's super admins and content admins can post, comment and react as it: check your role on the Page, and that it is the right Page.",
        );
      }
      throw refusal ? explained(error, refusal(detail)) : error;
    }
  };

  const sources = { localFileDirs, allowPrivateNetwork: options.allowPrivateNetwork };
  const load = (source: string, kind: MediaKind, signal: AbortSignal): Promise<LoadedMedia> => loadMedia(source, kind, { ...sources, signal });
  /** The content of one of LinkedIn's data exports, or of a file from one. */
  const loadExport = async (source: string, signal: AbortSignal, maxBytes = MAX_EXPORT_BYTES): Promise<Buffer> => {
    if (localFileDirs !== undefined && /^\s*https?:/i.test(source)) {
      throw new UserInputError(`This doesn't open links. Have the user save the file in one of the folders local files may come from (${folders}), and pass its name or path.`);
    }
    return (await readSource(source, maxBytes, 'file', { ...sources, signal })).data;
  };

  /** Uploads an image or document, then waits a while (until `deadline` at the latest) for LinkedIn to process it. */
  const upload = async (client: LinkedInClient, kind: AssetKind, owner: string, media: LoadedMedia, deadline: number): Promise<string> => {
    const { uploadUrl, urn } = await client.initializeUpload(kind, owner);
    await client.upload(uploadUrl, media.data);
    await processed(client, kind, urn, kind === 'images' ? Math.min(deadline, now() + IMAGE_WAIT_MS) : deadline);
    return urn;
  };

  /**
   * Uploads a video part by part, and what goes with it, then waits like {@link upload}. `ready` is false when LinkedIn was
   * still processing it.
   */
  const uploadVideo = async (
    client: LinkedInClient,
    owner: string,
    { media, captions, thumbnail }: { media: LoadedMedia; captions?: LoadedMedia; thumbnail?: LoadedMedia },
    deadline: number,
    report: Report,
  ): Promise<{ urn: string; ready: boolean }> => {
    let uploaded = 0;
    const uploading = () => report(`Uploading the video: ${megabytes(uploaded)} of ${megabytes(media.data.length)} MB`);
    uploading();
    const video = await client.initializeVideoUpload(owner, media.data.length, { captions: captions !== undefined, thumbnail: thumbnail !== undefined });
    const partIds = await mapParallel(video.parts, PARALLEL_VIDEO_PARTS, async ({ uploadUrl, firstByte, lastByte }) => {
      const partId = await client.uploadVideoPart(uploadUrl, media.data.subarray(firstByte, lastByte + 1));
      uploaded += lastByte + 1 - firstByte;
      uploading();
      return partId;
    });
    if (captions) await client.uploadVideoCaptions(video.captionsUrl!, captions.data);
    if (thumbnail) await client.uploadVideoThumbnail(video.thumbnailUrl!, thumbnail.data);
    report('Waiting for LinkedIn to process the video');
    await client.finalizeVideoUpload(video, partIds);
    return { urn: video.urn, ready: await processed(client, 'videos', video.urn, deadline) };
  };

  /** Waits until LinkedIn has processed an upload, or can't say; false when it was still at it at `until`. */
  const processed = async (client: LinkedInClient, kind: keyof typeof ASSETS, urn: string, until: number): Promise<boolean> => {
    for (let wait = 500; ; wait = Math.min(wait * 2, 4_000)) {
      // Status lookups are best effort; LinkedIn validates the asset when posting.
      const status = await client.getAssetStatus(kind, urn).catch(() => undefined);
      if (status === undefined || status === 'AVAILABLE') return true;
      if (status === 'PROCESSING_FAILED') {
        const { noun, check } = ASSETS[kind];
        throw new UserInputError(`LinkedIn could not process the uploaded ${noun}, so nothing was published. ${check}`);
      }
      if (now() + wait > until) return false;
      await sleep(wait);
    }
  };

  const organizationField = z.string().optional().describe(
    "Act as this LinkedIn Page instead of as the member: its organization ID (the number in the address of the Page's admin view, " +
      'linkedin.com/company/<ID>/admin/), that address, or urn:li:organization:<ID>. The user must be a super admin or content admin of the Page.' +
      (listsPages ? ' linkedin_list_pages finds it by the name of the Page.' : ''),
  );
  // Strict, nested objects too, because these tools publish: an argument dropped silently (a mistyped key, or
  // `organization` without Pages) would publish something other than what the user approved, or as someone else.
  const pagesOff = `Acting as a Page needs ${settingName(PAGES)} turned on for this connector (Community Management API). Leave out "organization" to act as yourself.`;
  const withOrganization = <T extends z.ZodRawShape>(shape: T) => strictWithOrganization(shape, organizationField, organizations ? undefined : pagesOff);

  return {
    mode,
    auth,
    history,
    askApproval,
    organizations,
    memberEngagement,
    statistics,
    listsPages,
    now,
    localFileDirs,
    mediaSources,
    exportSources,
    settingName,
    signIn,
    tool,
    pageNames,
    pageUrn,
    describePage,
    actorUrn,
    actorName,
    actingAs,
    sources,
    load,
    loadExport,
    upload,
    uploadVideo,
    withOrganization,
    remember,
  };
}

export type Toolkit = ReturnType<typeof createToolkit>;
