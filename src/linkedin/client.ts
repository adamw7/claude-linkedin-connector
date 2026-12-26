import { setTimeout as delay } from 'node:timers/promises';
import { LinkedInApiError, sentence, UserInputError } from '../errors.js';
import { parseJson } from '../json.js';
import { USER_AGENT } from '../version.js';
import { requestIdFrom } from './request-id.js';
import type { ApiVersion } from './versions.js';

export const LINKEDIN_API_BASE = 'https://api.linkedin.com';

/** OpenID Connect userinfo for the authenticated member. */
export interface LinkedInUserInfo {
  sub: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  email?: string;
  email_verified?: boolean;
  locale?: { country?: string; language?: string } | string;
}

export type PostVisibility = 'PUBLIC' | 'CONNECTIONS';

export type PostContent =
  | { article: { source: string; title: string; description?: string; thumbnail?: string } }
  | { media: { id: string; title?: string; altText?: string } }
  | { multiImage: { images: Array<{ id: string; altText?: string }> } }
  | { poll: { question: string; options: Array<{ text: string }>; settings: { duration: PollDuration } } };

export type PollDuration = 'ONE_DAY' | 'THREE_DAYS' | 'SEVEN_DAYS' | 'FOURTEEN_DAYS';

export interface PostRequest {
  author: string;
  commentary: string;
  visibility: PostVisibility;
  content?: PostContent;
  /** The post this one reposts (urn:li:share:… or urn:li:ugcPost:…). */
  reshareContext?: { parent: string };
}

/** Assets uploaded in one request; videos go up in parts. */
export type AssetKind = 'images' | 'documents';

/** A video upload LinkedIn is ready to receive: each part's bytes (both ends included) and where to send them. */
export interface VideoUpload {
  urn: string;
  uploadToken: string;
  parts: Array<{ uploadUrl: string; firstByte: number; lastByte: number }>;
}

/** Reaction types as named by the API (the UI labels differ, see tools). */
export type ReactionType = 'LIKE' | 'PRAISE' | 'APPRECIATION' | 'EMPATHY' | 'INTEREST' | 'ENTERTAINMENT';

export interface LinkedInClientOptions {
  accessToken: string;
  version: ApiVersion;
  fetch?: typeof globalThis.fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  /**
   * Aborted when the caller gives up: no request is sent after that, and reads and uploads under way stop. A request
   * that changes something on LinkedIn runs to its end once sent, as stopping it wouldn't tell whether it took effect.
   */
  signal?: AbortSignal;
  /** Waits before a request is sent again (tests). */
  sleep?: (ms: number) => Promise<void>;
}

interface CallOptions {
  body?: unknown;
  versioned?: boolean;
  restliMethod?: string;
  /**
   * Whether the request changes nothing the user would see: it may then stop halfway when the caller gives up, and be
   * sent again when it fails for the moment.
   */
  interruptible?: boolean;
}

/** Waits before a request that failed for the moment is sent again; after the last, it has failed. */
const RETRY_DELAYS_MS = [500, 2_000];
/** When LinkedIn asks for a longer wait than this (Retry-After), trying again is left to the user. */
const MAX_RETRY_DELAY_MS = 5_000;
/** Connections that broke or weren't made in time. The next may well work, unlike after a refused one or an unknown name. */
const BROKEN_CONNECTION = new Set<string | undefined>(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

const UNREADABLE_ANSWER =
  "LinkedIn's answer could not be read. Something between the connector and LinkedIn, such as a proxy or a Wi-Fi sign-in page, " +
  'may have answered instead: check the internet connection and try again.';

/** How long to wait before sending a request that failed with `error` again; undefined when that wouldn't help. */
function retryDelay(error: unknown, usual: number): number | undefined {
  if (error instanceof LinkedInApiError) {
    if (![500, 502, 503, 504].includes(error.status)) return undefined;
    const wait = Math.max(usual, Number(error.details.retryAfter ?? 0) * 1000);
    return wait <= MAX_RETRY_DELAY_MS ? wait : undefined;
  }
  const { code } = ((error as Error).cause ?? {}) as NodeJS.ErrnoException;
  return error instanceof TypeError && BROKEN_CONNECTION.has(code) ? usual : undefined;
}

/** Thin client for the LinkedIn REST endpoints the connector uses. */
export class LinkedInClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBase: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: LinkedInClientOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.apiBase = (options.apiBaseUrl ?? LINKEDIN_API_BASE).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async getUserInfo(): Promise<LinkedInUserInfo> {
    const { json } = await this.callForJson<LinkedInUserInfo>('GET', '/v2/userinfo', { versioned: false });
    return json;
  }

  /** Publishes a post and returns its URN (urn:li:share:… or urn:li:ugcPost:…). */
  async createPost(post: PostRequest): Promise<string> {
    const body = {
      ...post,
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    const response = await this.callAndDiscard('POST', '/rest/posts', { body });
    const id = response.headers.get('x-restli-id') ?? response.headers.get('x-linkedin-id');
    if (!id) {
      throw new LinkedInApiError(
        response.status,
        'LinkedIn accepted the post but did not return its ID, so it has probably been published. Look for it on LinkedIn before trying again, so it is not published twice.',
        { requestId: requestIdFrom(response.headers) },
      );
    }
    return id;
  }

  /** Replaces a post's text (Rest.li partial update). */
  async updatePostText(postUrn: string, commentary: string): Promise<void> {
    await this.callAndDiscard('POST', `/rest/posts/${encodeURIComponent(postUrn)}`, {
      body: { patch: { $set: { commentary } } },
      restliMethod: 'PARTIAL_UPDATE',
    });
  }

  async deletePost(postUrn: string): Promise<void> {
    await this.callAndDiscard('DELETE', `/rest/posts/${encodeURIComponent(postUrn)}`, { restliMethod: 'DELETE' });
  }

  /** Registers an upload and returns the URL to PUT the bytes to plus the asset URN. */
  async initializeUpload(kind: AssetKind, owner: string): Promise<{ uploadUrl: string; urn: string }> {
    const { status, json } = await this.callForJson<{ value?: { uploadUrl?: string; image?: string; document?: string } }>(
      'POST',
      `/rest/${kind}?action=initializeUpload`,
      { body: { initializeUploadRequest: { owner } } },
    );
    const uploadUrl = json.value?.uploadUrl;
    const urn = kind === 'images' ? json.value?.image : json.value?.document;
    if (!uploadUrl || !urn) {
      throw new LinkedInApiError(status, `LinkedIn returned an unexpected ${kind} upload response.`);
    }
    return { uploadUrl, urn };
  }

  async upload(uploadUrl: string, data: Uint8Array): Promise<void> {
    await this.put(uploadUrl, data, this.authHeaders());
  }

  /** Registers a video of `size` bytes; LinkedIn decides how to split it. */
  async initializeVideoUpload(owner: string, size: number): Promise<VideoUpload> {
    const { status, json } = await this.callForJson<{ value?: { video?: string; uploadToken?: string; uploadInstructions?: VideoUpload['parts'] } }>(
      'POST',
      '/rest/videos?action=initializeUpload',
      { body: { initializeUploadRequest: { owner, fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false } } },
    );
    const { value } = json;
    if (!value?.video || !value.uploadInstructions?.length) {
      throw new LinkedInApiError(status, 'LinkedIn returned an unexpected videos upload response.');
    }
    return { urn: value.video, uploadToken: value.uploadToken ?? '', parts: value.uploadInstructions };
  }

  /** Uploads one part of a video and returns its ID, which finishing the upload needs. */
  async uploadVideoPart(uploadUrl: string, data: Uint8Array): Promise<string> {
    // Unlike the other uploads, LinkedIn wants no access token here: the URL is signed.
    // So a refusal, such as of a URL that has expired (401), says nothing about the token or the member's rights.
    const response = await this.put(uploadUrl, data, { 'User-Agent': USER_AGENT }).catch((error: unknown) => {
      if (!(error instanceof LinkedInApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw new UserInputError(
        `LinkedIn refused a part of the video (HTTP ${error.status}): ${sentence(error.message)} Nothing was published. Try again, which uploads the video anew.`,
        { cause: error },
      );
    });
    const id = response.headers.get('etag');
    if (!id) {
      throw new LinkedInApiError(response.status, 'LinkedIn accepted a part of the video but did not return its ID.', { requestId: requestIdFrom(response.headers) });
    }
    return id;
  }

  /** Puts a video's parts together; `partIds` are in the order of the upload's parts. */
  async finalizeVideoUpload({ urn, uploadToken }: VideoUpload, partIds: string[]): Promise<void> {
    await this.callAndDiscard('POST', '/rest/videos?action=finalizeUpload', {
      body: { finalizeUploadRequest: { video: urn, uploadToken, uploadedPartIds: partIds } },
      interruptible: true,
    });
  }

  private put(uploadUrl: string, data: Uint8Array, headers: Record<string, string>): Promise<Response> {
    return this.retrying(async () => {
      this.options.signal?.throwIfAborted();
      const response = await this.fetchImpl(uploadUrl, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: data,
        signal: this.stopAfter(Math.max(this.timeoutMs, 300_000), true),
      });
      await this.check(response);
      await response.body?.cancel();
      return response;
    });
  }

  /** Runs a request that is safe to repeat, again if it fails for the moment: one of a video's many parts shouldn't fail the post. */
  private async retrying<T>(request: () => Promise<T>): Promise<T> {
    for (const usual of RETRY_DELAYS_MS) {
      try {
        return await request();
      } catch (error) {
        const wait = retryDelay(error, usual);
        if (wait === undefined) throw error;
        await (this.options.sleep ?? delay)(wait);
      }
    }
    return request();
  }

  /** Processing status of an uploaded asset, e.g. PROCESSING or AVAILABLE. */
  async getAssetStatus(kind: AssetKind | 'videos', urn: string): Promise<string | undefined> {
    const { json } = await this.callForJson<{ status?: string }>('GET', `/rest/${kind}/${encodeURIComponent(urn)}`);
    return json.status;
  }

  /** Comments on a post (or replies to a comment) and returns the comment ID if LinkedIn provides one. */
  async createComment(target: string, actor: string, text: string): Promise<string | undefined> {
    const response = await this.callAndDiscard('POST', `/rest/socialActions/${encodeURIComponent(target)}/comments`, {
      body: { actor, object: target, message: { text } },
    });
    return response.headers.get('x-restli-id') ?? undefined;
  }

  async createReaction(target: string, actor: string, reactionType: ReactionType): Promise<void> {
    await this.callAndDiscard('POST', `/rest/reactions?actor=${encodeURIComponent(actor)}`, { body: { root: target, reactionType } });
  }

  /** Takes back a comment, by its number; LinkedIn wants the actor only when it is a Page. */
  async deleteComment(target: string, commentId: string, organization?: string): Promise<void> {
    const actor = organization ? `?actor=${encodeURIComponent(organization)}` : '';
    await this.callAndDiscard('DELETE', `/rest/socialActions/${encodeURIComponent(target)}/comments/${commentId}${actor}`);
  }

  async deleteReaction(target: string, actor: string): Promise<void> {
    await this.callAndDiscard('DELETE', `/rest/reactions/(actor:${encodeURIComponent(actor)},entity:${encodeURIComponent(target)})`);
  }

  /**
   * Like {@link call}, for reads and for registering uploads, whose answer is a JSON object. It is read before the
   * request counts as done: a connection that breaks off halfway through the answer is as good a reason to ask again.
   */
  private callForJson<T extends object>(method: string, path: string, options: Omit<CallOptions, 'interruptible'> = {}): Promise<{ status: number; json: T }> {
    return this.retrying(async () => {
      const response = await this.callOnce(method, path, { ...options, interruptible: true });
      const json = parseJson(await response.text());
      if (typeof json !== 'object' || json === null) {
        throw new LinkedInApiError(response.status, UNREADABLE_ANSWER, { requestId: requestIdFrom(response.headers) });
      }
      return { status: response.status, json: json as T };
    });
  }

  /** Like {@link call}, for responses whose body is not needed. */
  private async callAndDiscard(...args: Parameters<LinkedInClient['call']>): Promise<Response> {
    const response = await this.call(...args);
    await response.body?.cancel();
    return response;
  }

  private authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.options.accessToken}`, 'User-Agent': USER_AGENT };
  }

  /** Ends a request after `timeoutMs` and, when it is interruptible, as soon as the caller gives up. */
  private stopAfter(timeoutMs: number, interruptible: boolean | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return interruptible && this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout;
  }

  private call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
    const request = () => this.callOnce(method, path, options);
    return options.interruptible ? this.retrying(request) : request();
  }

  private async callOnce(method: string, path: string, options: CallOptions): Promise<Response> {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const send = async (version: string | undefined) => {
      this.options.signal?.throwIfAborted();
      const headers: Record<string, string> = { ...this.authHeaders(), 'X-Restli-Protocol-Version': '2.0.0' };
      if (version) headers['LinkedIn-Version'] = version;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (options.restliMethod) headers['X-RestLi-Method'] = options.restliMethod;
      return this.fetchImpl(this.apiBase + path, { method, headers, body, signal: this.stopAfter(this.timeoutMs, options.interruptible) });
    };
    if (options.versioned === false) return this.check(await send(undefined));
    const version = this.options.version.value;
    let response = await send(version);
    if (response.status === 426) {
      const recovered = await this.options.version.recover(version, send);
      if (recovered) {
        await response.body?.cancel();
        response = recovered;
      }
    }
    return this.check(response);
  }

  private async check(response: Response): Promise<Response> {
    if (response.ok) return response;
    const text = await response.text().catch(() => '');
    // A non-JSON error body falls back to the raw text.
    const parsed = (parseJson(text) ?? {}) as { message?: unknown; code?: unknown; serviceErrorCode?: unknown };
    const message =
      (typeof parsed.message === 'string' && parsed.message) ||
      [...text].slice(0, 500).join('') ||
      response.statusText ||
      `HTTP ${response.status}`;
    throw new LinkedInApiError(response.status, message, {
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      serviceErrorCode: typeof parsed.serviceErrorCode === 'number' ? parsed.serviceErrorCode : undefined,
      retryAfter: response.headers.get('retry-after') || undefined,
      requestId: requestIdFrom(response.headers),
    });
  }
}
