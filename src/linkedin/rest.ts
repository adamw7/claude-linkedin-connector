import { LinkedInApiError } from '../errors.js';
import { errorText } from '../html.js';
import { parseJson } from '../json.js';
import { USER_AGENT } from '../version.js';
import { requestIdFrom } from './request-id.js';
import { retrying } from './retry.js';
import type { ApiVersion } from './versions.js';

export const LINKEDIN_API_BASE = 'https://api.linkedin.com';

export interface RestClientOptions {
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
  /**
   * Gets another access token when LinkedIn rejects this one, for the rejected request, with which nothing was done, and the
   * ones after it. Called once at most. Without one (undefined), the request fails as rejected; if this fails, with that failure.
   */
  renewToken?: () => Promise<string | undefined>;
}

export interface CallOptions {
  body?: unknown;
  versioned?: boolean;
  restliMethod?: string;
  /**
   * Whether the request changes nothing the user would see: it may then stop halfway when the caller gives up, and be
   * sent again when it fails for the moment. Others are sent again only when they can't have reached LinkedIn.
   */
  interruptible?: boolean;
}

const UNREADABLE_ANSWER =
  "LinkedIn's answer could not be read. Something between the connector and LinkedIn, such as a proxy or a Wi-Fi sign-in page, " +
  'may have answered instead: check the internet connection and try again.';

const authHeaders = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT });

/** A failure told by LinkedIn's answer `response`, with the request's ID, which LinkedIn's support asks for. */
export const failed = (response: Response, message: string, details: LinkedInApiError['details'] = {}) =>
  new LinkedInApiError(response.status, message, { ...details, requestId: requestIdFrom(response.headers) });

/**
 * Sends requests to LinkedIn's REST API, and reads its answers: with the member's access token, or another once that is rejected, again after
 * a failure that may pass, and with another API version when LinkedIn no longer has this one. What there is to ask for is in client.ts.
 */
export class RestClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  /** The access token that takes the place of a rejected one, which requests made meanwhile wait for. */
  private renewal: Promise<string | undefined> | undefined;

  constructor(private readonly options: RestClientOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.apiBase = (options.apiBaseUrl ?? LINKEDIN_API_BASE).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /**
   * Like {@link call}, for reads and for registering uploads, whose answer is a JSON object. It is read before the
   * request counts as done: a connection that breaks off halfway through the answer is as good a reason to ask again.
   */
  callForJson<T extends object>(method: string, path: string, options: Omit<CallOptions, 'interruptible'> = {}): Promise<{ status: number; json: T }> {
    const request = async (token: string) => {
      const response = await this.callOnce(method, path, token, { ...options, interruptible: true });
      const json = parseJson(await response.text());
      if (typeof json !== 'object' || json === null) throw failed(response, UNREADABLE_ANSWER);
      return { status: response.status, json: json as T };
    };
    return this.authorized((token) => this.retrying(() => request(token)));
  }

  /** Reads what is at `path`. */
  async get<T extends object>(path: string, options?: Omit<CallOptions, 'interruptible'>): Promise<T> {
    return (await this.callForJson<T>('GET', path, options)).json;
  }

  /** Reads a list, and whether there is more of it, which the answer's links say. */
  async list<Element>(path: string, options?: Omit<CallOptions, 'interruptible'>): Promise<{ elements: Element[]; more: boolean }> {
    const { elements, paging } = await this.get<{ elements?: Element[]; paging?: { links?: Array<{ rel?: string }> } }>(path, options);
    return { elements: elements ?? [], more: paging?.links?.some(({ rel }) => rel === 'next') ?? false };
  }

  /** Runs a request and returns LinkedIn's answer, whose body is the caller's to read. */
  send(method: string, path: string, options: CallOptions): Promise<Response> {
    return this.authorized((token) => this.retrying(() => this.callOnce(method, path, token, options), options.interruptible === true));
  }

  /** Runs a request whose answer's body is not needed. */
  async call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
    const response = await this.send(method, path, options);
    await response.body?.cancel();
    return response;
  }

  private async callOnce(method: string, path: string, token: string, options: CallOptions): Promise<Response> {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const send = async (version: string | undefined) => {
      this.options.signal?.throwIfAborted();
      const headers: Record<string, string> = { ...authHeaders(token), 'X-Restli-Protocol-Version': '2.0.0' };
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
    // A non-JSON error body falls back to its text.
    const parsed = (parseJson(text) ?? {}) as { message?: unknown; code?: unknown; serviceErrorCode?: unknown };
    const message =
      (typeof parsed.message === 'string' && parsed.message.trim()) ||
      [...errorText(text)].slice(0, 500).join('') ||
      response.statusText ||
      `HTTP ${response.status}`;
    throw failed(response, message, {
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      serviceErrorCode: typeof parsed.serviceErrorCode === 'number' ? parsed.serviceErrorCode : undefined,
      retryAfter: response.headers.get('retry-after') || undefined,
    });
  }

  /** Uploads `data` to the address LinkedIn gave for it, which takes the access token. */
  upload(uploadUrl: string, data: Uint8Array): Promise<Response> {
    return this.authorized((token) => this.put(uploadUrl, data, authHeaders(token)));
  }

  /** Like {@link upload}, for an address that is signed: LinkedIn wants no access token there. */
  put(uploadUrl: string, data: Uint8Array, headers: Record<string, string>): Promise<Response> {
    return this.sendFile(uploadUrl, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: data });
  }

  /** Sends a file to the address LinkedIn gave for it, with just what `request` has. */
  sendFile(uploadUrl: string, request: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<Response> {
    return this.retrying(async () => {
      this.options.signal?.throwIfAborted();
      const response = await this.fetchImpl(uploadUrl, { ...request, signal: this.stopAfter(Math.max(this.timeoutMs, 300_000), true) });
      await this.check(response);
      await response.body?.cancel();
      return response;
    });
  }

  /** Runs a request with the access token, again with another one if LinkedIn rejects it. */
  private async authorized<T>(request: (token: string) => Promise<T>): Promise<T> {
    const { accessToken, renewToken } = this.options;
    const { renewal } = this;
    try {
      return await request((await renewal) ?? accessToken);
    } catch (error) {
      if (renewal || !renewToken || !(error instanceof LinkedInApiError) || error.status !== 401) throw error;
      const token = await (this.renewal ??= renewToken());
      if (token === undefined) throw error;
      return request(token);
    }
  }

  /** Runs a request, again if it fails for the moment and, unless it is `repeatable`, can't have reached LinkedIn. */
  private retrying<T>(request: () => Promise<T>, repeatable = true): Promise<T> {
    return retrying(request, { repeatable, sleep: this.options.sleep });
  }

  /** Ends a request after `timeoutMs` and, when it is interruptible, as soon as the caller gives up. */
  private stopAfter(timeoutMs: number, interruptible: boolean | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return interruptible && this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout;
  }
}
