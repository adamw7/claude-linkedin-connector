/** A recorded request made to the fake LinkedIn. */
export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: string | Uint8Array | FormData | undefined;
  json: unknown;
}

type Override = (request: RecordedRequest) => Response | undefined | Promise<Response | undefined>;

export const MEMBER = {
  sub: 'abc123',
  name: 'Ada Lovelace',
  given_name: 'Ada',
  family_name: 'Lovelace',
  email: 'ada@example.com',
  email_verified: true,
  picture: 'https://media.licdn.com/ada.jpg',
  locale: { country: 'GB', language: 'en' },
};

export const API_BASE = 'https://api.linkedin.test';
export const OAUTH_BASE = 'https://www.linkedin.test';
const UPLOAD_BASE = 'https://upload.linkedin.test';

/** What `fetch` fails with when it can't reach a server, or loses the connection to it: `code` says why. */
export const fetchFailed = (code: string, message = code): TypeError =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * An in-memory stand-in for LinkedIn's OAuth, REST and upload endpoints,
 * used as the `fetch` implementation. It records every request.
 */
export class FakeLinkedIn {
  readonly requests: RecordedRequest[] = [];
  /** Access tokens LinkedIn considers valid. */
  readonly validTokens = new Set<string>(['li-token']);
  /** API versions LinkedIn accepts. */
  activeVersions = new Set<string>(['202609', '202610']);
  grantedScope = 'email,openid,profile,w_member_social';
  /** Whether the app is one of those LinkedIn gives refresh tokens. */
  givesRefreshTokens = false;
  /** Refresh tokens LinkedIn takes. */
  readonly validRefreshTokens = new Set<string>(['li-refresh', 'li-refresh-2']);
  assetStatus = 'AVAILABLE';
  /** How many bytes of a video LinkedIn wants per part. */
  videoPartSize = 4 * 1024 * 1024;
  /** The member's roles on Pages, by the Page's number; the names of the Pages, and whether the app may look up several at once. */
  pageRoles: Array<[id: string, role: string]> = [];
  pageNames: Record<string, string> = {};
  allowsBatches = true;
  private overrides: Override[] = [];
  private counter = 0;

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    let body: RecordedRequest['body'];
    if (typeof init?.body === 'string') body = init.body;
    else if (init?.body instanceof FormData) body = init.body;
    else if (init?.body instanceof URLSearchParams) body = init.body.toString();
    else if (init?.body instanceof Uint8Array) body = init.body;
    let parsed: unknown;
    if (typeof body === 'string') {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
    }
    const request: RecordedRequest = { method, url, headers, body, json: parsed };
    this.requests.push(request);
    for (const override of this.overrides) {
      const response = await override(request);
      if (response) return response;
    }
    return this.route(request);
  };

  /**
   * Answers requests with what `answer` returns, if anything, instead of as usual. `which` is a path, after the method if
   * only one is meant: "POST /rest/posts". One that ends in a slash stands for every path that starts with it.
   */
  on(which: string, answer: Override): void {
    const [path, method] = which.split(' ').reverse() as [string, string?];
    this.overrides.push((request) => {
      const { pathname } = request.url;
      if (method !== undefined && request.method !== method) return undefined;
      return pathname === path || (path.endsWith('/') && pathname.startsWith(path)) ? answer(request) : undefined;
    });
  }

  /** Answers as usual again, after {@link on} or {@link refuse}. */
  reset(): void {
    this.overrides = [];
  }

  /** Turns down requests, named as for {@link on}, with `message` as the reason. */
  refuse(which: string, status: number, message: string): void {
    this.on(which, () => json(status, { message }));
  }

  /** The bodies of the posts it was asked to publish. */
  get posts(): Array<Record<string, any>> {
    return this.requests.filter((r) => r.method === 'POST' && r.url.pathname === '/rest/posts').map((r) => r.json as Record<string, any>);
  }

  find(method: string, pathPrefix: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.url.pathname.startsWith(pathPrefix));
  }

  private route(request: RecordedRequest): Response {
    const { method, url, headers } = request;
    const path = url.pathname;

    if (url.origin === OAUTH_BASE && path === '/oauth/v2/accessToken' && method === 'POST') {
      const form = new URLSearchParams(String(request.body));
      if (form.get('client_secret') !== 'test-secret') return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
      if (form.get('grant_type') === 'authorization_code' && form.get('code') === 'li-code') {
        const refresh = this.givesRefreshTokens ? { refresh_token: 'li-refresh', refresh_token_expires_in: 31_536_000 } : {};
        return json(200, { access_token: 'li-token', expires_in: 5_184_000, scope: this.grantedScope, ...refresh });
      }
      if (form.get('grant_type') === 'refresh_token' && this.validRefreshTokens.has(form.get('refresh_token')!)) {
        this.validTokens.add('li-token-refreshed');
        return json(200, { access_token: 'li-token-refreshed', expires_in: 5_184_000, scope: this.grantedScope, refresh_token: 'li-refresh-2', refresh_token_expires_in: 31_536_000 });
      }
      return json(400, { error: 'invalid_grant', error_description: 'Unable to retrieve access token: appid/redirect uri/code verifier does not match authorization code' });
    }

    if (url.origin === OAUTH_BASE && path === '/oauth/v2/introspectToken' && method === 'POST') {
      // LinkedIn looks at the app before the token.
      const form = new URLSearchParams(String(request.body));
      if (form.get('client_id') !== 'test-client') return json(400, { error: 'invalid_client_id', error_description: `The passed in client_id is invalid "${form.get('client_id')}"` });
      if (form.get('client_secret') !== 'test-secret') return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
      return json(200, { active: false });
    }

    if (url.origin === UPLOAD_BASE && path.startsWith('/captions/') && method === 'POST') {
      if (headers.has('authorization')) return json(400, { message: 'Unexpected Authorization header' });
      return new Response(null, { status: request.body instanceof FormData ? 201 : 400 });
    }
    if (url.origin === UPLOAD_BASE && method === 'PUT') {
      if (path.startsWith('/thumbnails/')) {
        return new Response(null, { status: !headers.has('authorization') && headers.get('media-type-family') === 'STILLIMAGE' ? 201 : 400 });
      }
      if (path.startsWith('/videos/')) {
        // Signed URLs, which take no access token.
        if (headers.has('authorization')) return json(400, { message: 'Unexpected Authorization header' });
        return new Response(null, { status: 200, headers: { etag: `etag${path}` } });
      }
      return new Response(null, { status: 201 });
    }

    if (url.origin !== API_BASE) return json(599, { message: `Unexpected request to ${url.href}` });

    const token = headers.get('authorization')?.replace(/^Bearer /, '');
    if (!token || !this.validTokens.has(token)) {
      return json(401, { status: 401, serviceErrorCode: 65601, code: 'REVOKED_ACCESS_TOKEN', message: 'The token used in the request has been revoked by the user' });
    }

    if (path === '/v2/userinfo' && method === 'GET') return json(200, MEMBER);

    const version = headers.get('linkedin-version');
    if (!version || !this.activeVersions.has(version)) {
      return json(426, { status: 426, code: 'NONEXISTENT_VERSION', message: `Requested version ${version}01 is not active` });
    }

    if (path === '/rest/posts' && method === 'POST') {
      const id = `urn:li:share:70000000000000000${++this.counter}`;
      return new Response(null, { status: 201, headers: { 'x-restli-id': id } });
    }
    if (path.startsWith('/rest/posts/') && method === 'DELETE') return new Response(null, { status: 204 });
    if (path.startsWith('/rest/posts/') && method === 'POST' && headers.get('x-restli-method') === 'PARTIAL_UPDATE') {
      return new Response(null, { status: 204 });
    }
    if ((path === '/rest/images' || path === '/rest/documents') && url.searchParams.get('action') === 'initializeUpload') {
      const kind = path === '/rest/images' ? 'image' : 'document';
      const n = ++this.counter;
      return json(200, {
        value: { uploadUrlExpiresAt: Date.now() + 3_600_000, uploadUrl: `${UPLOAD_BASE}/${kind}s/${n}`, [kind]: `urn:li:${kind}:D${n}` },
      });
    }
    if (path === '/rest/videos' && url.searchParams.get('action') === 'initializeUpload') {
      type Announced = { initializeUploadRequest: { fileSizeBytes: number; uploadCaptions: boolean; uploadThumbnail: boolean } };
      const { fileSizeBytes, uploadCaptions, uploadThumbnail } = (request.json as Announced).initializeUploadRequest;
      const n = ++this.counter;
      const uploadInstructions = Array.from({ length: Math.ceil(fileSizeBytes / this.videoPartSize) }, (_, part) => ({
        uploadUrl: `${UPLOAD_BASE}/videos/${n}/${part}`,
        firstByte: part * this.videoPartSize,
        lastByte: Math.min((part + 1) * this.videoPartSize, fileSizeBytes) - 1,
      }));
      const extras = {
        ...(uploadCaptions && { captionsUploadUrl: `${UPLOAD_BASE}/captions/${n}` }),
        ...(uploadThumbnail && { thumbnailUploadUrl: `${UPLOAD_BASE}/thumbnails/${n}` }),
      };
      return json(200, { value: { uploadUrlsExpireAt: Date.now() + 3_600_000, video: `urn:li:video:D${n}`, uploadInstructions, uploadToken: `token${n}`, ...extras } });
    }
    if (path === '/rest/videos' && url.searchParams.get('action') === 'finalizeUpload') return new Response(null, { status: 200 });
    if (/^\/rest\/(images|documents|videos)\//.test(path) && method === 'GET') {
      return json(200, { status: this.assetStatus });
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments$/.test(path) && method === 'POST') {
      const id = `${++this.counter}`;
      return json(201, { id, commentUrn: `urn:li:comment:(urn:li:activity:1,${id})` }, { 'x-restli-id': id });
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments\/\d+$/.test(path) && method === 'POST' && headers.get('x-restli-method') === 'PARTIAL_UPDATE') {
      return json(200, {});
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments\/\d+$/.test(path) && method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/rest/reactions' && method === 'POST') return new Response(null, { status: 201 });
    if (/^\/rest\/reactions\/\(actor:[^,:]+,entity:[^,:]+\)$/.test(path) && method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/rest/memberCreatorPostAnalytics' && method === 'GET') {
      const metricType = url.searchParams.get('queryType')!;
      return json(200, { elements: [{ count: metricType.length, metricType }], paging: { count: 10, start: 0, links: [] } });
    }
    if (path === '/rest/organizationAcls' && method === 'GET') {
      const [start, count] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('count'))];
      const elements = this.pageRoles
        .slice(start, start + count)
        .map(([id, role]) => ({ role, organization: `urn:li:organization:${id}`, roleAssignee: `urn:li:person:${MEMBER.sub}`, state: 'APPROVED' }));
      const links = start + count < this.pageRoles.length ? [{ type: 'application/json', rel: 'next', href: '/rest/organizationAcls' }] : [];
      return json(200, { elements, paging: { count, start, links } });
    }
    const page = /^\/rest\/organizations\/(\d+)$/.exec(path)?.[1];
    if (page && method === 'GET') {
      // Only the Page's super admins get this.
      const allowed = this.pageRoles.some(([id, role]) => id === page && role === 'ADMINISTRATOR');
      return allowed ? json(200, { id: Number(page), localizedName: this.pageNames[page] }) : json(403, { status: 403, message: 'Not an administrator' });
    }
    if (path === '/rest/organizationsLookup' && method === 'GET') {
      if (!this.allowsBatches) return json(403, { status: 403, message: 'Batch requests are not allowed' });
      const ids = /^List\((.*)\)$/.exec(url.searchParams.get('ids')!)![1]!.split(',');
      const results = Object.fromEntries(ids.filter((id) => this.pageNames[id]).map((id) => [id, { id: Number(id), localizedName: this.pageNames[id] }]));
      return json(200, { results, statuses: {}, errors: {} });
    }
    return json(404, { status: 404, message: `No route for ${method} ${path}` });
  }
}
