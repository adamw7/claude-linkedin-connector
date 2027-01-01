import type { RequestListener } from 'node:http';
import { buffer } from 'node:stream/consumers';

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

/** The same member as LinkedIn tells of them with r_basicprofile, as in its documentation. */
export const BASIC_MEMBER = {
  id: 'abc123',
  firstName: { localized: { en_GB: 'Ada' }, preferredLocale: { country: 'GB', language: 'en' } },
  localizedFirstName: 'Ada',
  lastName: { localized: { en_GB: 'Lovelace' }, preferredLocale: { country: 'GB', language: 'en' } },
  localizedLastName: 'Lovelace',
  headline: { localized: { en_GB: 'Analyst of engines' }, preferredLocale: { country: 'GB', language: 'en' } },
  localizedHeadline: 'Analyst of engines',
  vanityName: 'ada-lovelace',
  profilePicture: { displayImage: 'urn:li:digitalmediaAsset:C4D00AAAAbBCDEFGhiJ' },
};

/** What `fetch` fails with when it can't reach a server, or loses the connection to it: `code` says why. */
export const fetchFailed = (code: string, message = code): TypeError =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What LinkedIn doesn't count by day. */
const NOT_DAILY = ['MEMBERS_REACHED', 'LINK_CLICKS', 'FOLLOWER_GAINED_FROM_CONTENT', 'PROFILE_VIEW_FROM_CONTENT'];

/** The start of each day from `start` until `end`, in milliseconds. */
const daysBetween = (start: number, end: number): number[] => Array.from({ length: (end - start) / DAY_MS }, (_, day) => start + day * DAY_MS);

/**
 * An in-memory stand-in for LinkedIn's OAuth, REST and upload endpoints,
 * used as the `fetch` implementation. It records every request.
 */
export class FakeLinkedIn {
  readonly requests: RecordedRequest[] = [];
  /** The app that signs members in. */
  app = { id: 'test-client', secret: 'test-secret' };
  /** Access tokens LinkedIn considers valid. */
  readonly validTokens = new Set<string>(['li-token']);
  /** API versions LinkedIn accepts. */
  activeVersions = new Set<string>(['202609', '202610']);
  grantedScope = 'email,openid,profile,w_member_social';
  /** Whether the app has the Community Management API, and so none of OpenID Connect. */
  community = false;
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
  /** The numbers of Pages, by what their addresses call them. */
  pageAddresses: Record<string, string> = {};
  allowsBatches = true;
  /** The member's posts that have a video. */
  readonly videoPosts = new Set<string>();
  /** How many follow Pages, by the Page's number. */
  followers: Record<string, number> = {};
  /** How many follow the member. Each day of a period has one new one more than the day before; without its end, it goes on until `today`. */
  ownFollowers: number | undefined;
  today = 0;
  /** What followers of Pages have in common, as LinkedIn has it, and the names of that, by their numbers. */
  audience: Record<string, object[]> = {};
  readonly names: Record<'functions' | 'industries' | 'geo', Record<string, string>> = { functions: {}, industries: {}, geo: {} };
  /** The reactions to posts of Pages and comments on them, by their URN, the latest first. */
  reactions: Record<string, Array<{ reactionType: string; actor: string; time: number }>> = {};
  /** What was counted for the videos of Pages' posts, by the posts' URNs. */
  pageVideos: Record<string, Partial<Record<'VIDEO_VIEW' | 'VIEWER' | 'TIME_WATCHED_FOR_VIDEO_VIEWS', number>>> = {};
  /** Posts of Pages that nobody has seen, which LinkedIn has no statistics of. */
  readonly unseenPosts = new Set<string>();
  /** The posts of Pages, by the Page's number, newest first, and the comments on posts and other comments, by their URN; both as LinkedIn has them. */
  pagePosts: Record<string, object[]> = {};
  comments: Record<string, object[]> = {};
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

    if (url.origin === OAUTH_BASE && path === '/oauth/v2/authorization' && method === 'GET') {
      // The member approves at once.
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.search = new URLSearchParams({ code: 'li-code', state: url.searchParams.get('state')! }).toString();
      return new Response(null, { status: 302, headers: { location: back.href } });
    }

    if (url.origin === OAUTH_BASE && path === '/oauth/v2/accessToken' && method === 'POST') {
      const form = new URLSearchParams(String(request.body));
      if (form.get('client_id') !== this.app.id || form.get('client_secret') !== this.app.secret) return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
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
      if (form.get('client_id') !== this.app.id) return json(400, { error: 'invalid_client_id', error_description: `The passed in client_id is invalid "${form.get('client_id')}"` });
      if (form.get('client_secret') !== this.app.secret) return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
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

    if (path === '/v2/userinfo' && method === 'GET') return this.community ? json(403, { status: 403, message: 'Not enough permissions to access: userinfo.GET' }) : json(200, MEMBER);
    if (path === '/v2/me' && method === 'GET') return this.community ? json(200, BASIC_MEMBER) : json(403, { status: 403, message: 'Not enough permissions to access: me.GET.NO_VERSION' });

    // Reference data, which has no versions.
    const listed = /^List\(([\d,]+)\)$/.exec(url.searchParams.get('ids') ?? '')?.[1]!.split(',');
    const localized = (id: string, name: string) => ({ id: Number(id), name: { localized: { en_US: name } } });
    if (path === '/v2/functions' && method === 'GET') return json(200, { elements: Object.entries(this.names.functions).map(([id, name]) => localized(id, name)) });
    if (path === '/v2/industryTaxonomyVersions/DEFAULT/industries' && listed) {
      return json(200, { statuses: {}, errors: {}, results: Object.fromEntries(listed.flatMap((id) => (this.names.industries[id] ? [[id, localized(id, this.names.industries[id])]] : []))) });
    }
    if (path === '/v2/geo' && listed) {
      const named = (value: string) => ({ defaultLocalizedName: { locale: { country: 'US', language: 'en' }, value } });
      return json(200, { statuses: {}, errors: {}, results: Object.fromEntries(listed.flatMap((id) => (this.names.geo[id] ? [[id, named(this.names.geo[id])]] : []))) });
    }

    const version = headers.get('linkedin-version');
    if (!version || !this.activeVersions.has(version)) {
      return json(426, { status: 426, code: 'NONEXISTENT_VERSION', message: `Requested version ${version}01 is not active` });
    }

    if (path === '/rest/posts' && method === 'POST') {
      const id = `urn:li:share:70000000000000000${++this.counter}`;
      return new Response(null, { status: 201, headers: { 'x-restli-id': id } });
    }
    if (path === '/rest/posts' && method === 'GET' && url.searchParams.get('q') === 'author' && headers.get('x-restli-method') === 'FINDER') {
      const page = /^urn:li:organization:(\d+)$/.exec(url.searchParams.get('author')!)?.[1];
      const allowed = this.pageRoles.some(([id, role]) => id === page && ['ADMINISTRATOR', 'CONTENT_ADMIN'].includes(role));
      if (!allowed) return json(403, { status: 403, message: 'Not enough permissions to access: posts.FINDER-author' });
      const [start, count] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('count'))];
      const all = this.pagePosts[page!] ?? [];
      const links = start + count < all.length ? [{ type: 'application/json', rel: 'next', href: '/rest/posts' }] : [];
      return json(200, { paging: { start, count, links }, elements: all.slice(start, start + count) });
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
    const commented = /^\/rest\/socialActions\/([^/()]+)\/comments$/.exec(path)?.[1];
    if (commented && method === 'GET') {
      const [start, count] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('count'))];
      // As in LinkedIn's examples, without what says whether there are more.
      return json(200, { elements: (this.comments[decodeURIComponent(commented)] ?? []).slice(start, start + count) });
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments$/.test(path) && method === 'POST') {
      const id = `${++this.counter}`;
      return json(201, { id, commentUrn: `urn:li:comment:(urn:li:activity:1,${id})` }, { 'x-restli-id': id });
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments\/\d+$/.test(path) && method === 'POST' && headers.get('x-restli-method') === 'PARTIAL_UPDATE') {
      return json(200, {});
    }
    if (/^\/rest\/socialActions\/[^/]+\/comments\/\d+$/.test(path) && method === 'DELETE') return new Response(null, { status: 204 });
    if (/^\/rest\/socialMetadata\/[^/]+$/.test(path) && method === 'POST' && url.searchParams.has('actor')) return new Response(null, { status: 202 });
    const reactedTo = /^\/rest\/reactions\/\(entity:([^,:()]+)\)$/.exec(path)?.[1];
    if (reactedTo && method === 'GET' && url.searchParams.get('q') === 'entity' && url.searchParams.get('sort') === '(value:REVERSE_CHRONOLOGICAL)') {
      const [start, count] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('count'))];
      const all = this.reactions[decodeURIComponent(reactedTo)] ?? [];
      const elements = all.slice(start, start + count).map(({ reactionType, actor, time }) => ({ id: `urn:li:reaction:(${actor},urn:li:activity:7)`, reactionType, created: { actor, time }, lastModified: { actor, time }, root: 'urn:li:activity:7' }));
      return json(200, { elements, paging: { count, start, total: all.length, links: [] } });
    }
    const summarized = /^\/rest\/socialMetadata\/([^/()]+)$/.exec(path)?.[1];
    if (summarized && method === 'GET') {
      const types = (this.reactions[decodeURIComponent(summarized)] ?? []).map(({ reactionType }) => reactionType);
      const reactionSummaries = Object.fromEntries([...new Set(types)].map((reactionType) => [reactionType, { reactionType, count: types.filter((type) => type === reactionType).length }]));
      return json(200, { reactionSummaries, commentsState: 'OPEN', commentSummary: { count: 0, topLevelCount: 0 }, entity: 'urn:li:activity:7' });
    }
    if (path === '/rest/videoAnalytics' && method === 'GET') {
      const [entity, type] = [url.searchParams.get('entity')!, url.searchParams.get('type')!];
      if (url.searchParams.get('q') !== 'entity' || !entity.startsWith('urn:li:ugcPost:') || url.searchParams.get('aggregation') !== 'ALL') return json(400, { status: 400, message: 'Invalid query parameters passed to request' });
      const value = this.pageVideos[entity]?.[type as 'VIEWER'];
      return json(200, { elements: value === undefined ? [] : [{ entity, statisticsType: type, value }], paging: { count: 10, start: 0, links: [] } });
    }
    if (path === '/rest/organizationPageStatistics' && method === 'GET' && url.searchParams.get('q') === 'organization') {
      const organization = url.searchParams.get('organization')!;
      if (!this.pageRoles.some(([id, role]) => role === 'ADMINISTRATOR' && organization === `urn:li:organization:${id}`)) return json(403, { status: 403, message: 'Not an administrator' });
      const [, start, end] = /^\(timeRange:\(start:(\d+),end:(\d+)\),timeGranularityType:DAY\)$/.exec(url.searchParams.get('timeIntervals')!)!;
      const elements = daysBetween(Number(start), Number(end)).map((day, index) => ({
        organization,
        timeRange: { start: day, end: day + DAY_MS },
        totalPageStatistics: { clicks: { desktopCustomButtonClickCounts: [], mobileCustomButtonClickCounts: [] }, views: { overviewPageViews: { pageViews: 1 }, allPageViews: { uniquePageViews: index + 1, pageViews: 10 * (index + 1) } } },
      }));
      return json(200, { elements, paging: { count: 10, start: 0 } });
    }
    if (path === '/rest/reactions' && method === 'POST') return new Response(null, { status: 201 });
    if (/^\/rest\/reactions\/\(actor:[^,:]+,entity:[^,:]+\)$/.test(path) && method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/rest/memberCreatorPostAnalytics' && method === 'GET') {
      const metricType = url.searchParams.get('queryType')!;
      const paging = { count: 10, start: 0, links: [] };
      if (url.searchParams.get('aggregation') !== 'DAILY') return json(200, { elements: [{ count: metricType.length, metricType }], paging });
      if (NOT_DAILY.includes(metricType) || (metricType === 'IMPRESSION' && url.searchParams.get('q') === 'entity')) {
        return json(400, { status: 400, message: `Unsupported query type DAILY for metric type ${metricType}.` });
      }
      const [start, end] = [...url.searchParams.get('dateRange')!.matchAll(/day:(\d+),month:(\d+),year:(\d+)/g)].map(([, day, month, year]) => Date.UTC(Number(year), Number(month) - 1, Number(day)));
      const date = (time: number) => ({ year: new Date(time).getUTCFullYear(), month: new Date(time).getUTCMonth() + 1, day: new Date(time).getUTCDate() });
      const elements = daysBetween(start!, end!).map((day) => ({ count: metricType.length, metricType, dateRange: { start: date(day), end: date(day + DAY_MS) } }));
      return json(200, { elements, paging });
    }
    if (path === '/rest/memberCreatorVideoAnalytics' && method === 'GET') {
      const [metricType, daily, dateRange] = [url.searchParams.get('queryType')!, url.searchParams.get('aggregation') === 'DAILY', url.searchParams.get('dateRange')];
      const [, kind, urn] = /^\((share|ugc):(urn:li:(?:share|ugcPost):\d+)\)$/.exec(url.searchParams.get('entity') ?? '') ?? [];
      if (url.searchParams.get('q') !== 'entity' || urn === undefined) return json(400, { status: 400, message: 'Invalid query parameters passed to request' });
      if (!this.videoPosts.has(urn)) return json(500, { status: 500, message: `Unsupported video metric type: ${metricType} for non-video post` });
      if (metricType !== 'VIDEO_PLAY' && (daily || dateRange !== null)) return json(400, { status: 400, message: `Unsupported aggregation for metric type ${metricType}` });
      const element = { metricType, targetEntity: { [kind!]: urn }, count: metricType === 'VIDEO_WATCH_TIME' ? 90_400 : metricType.length };
      // As on 2024-05-04 and the day after, in LinkedIn's example.
      const day = (n: number) => ({ day: n, month: 5, year: 2024 });
      const elements = daily ? [4, 5].map((n) => ({ ...element, dateRange: { start: day(n), end: day(n + 1) } })) : [element];
      return json(200, { elements, paging: { count: 10, start: 0, links: [] } });
    }
    if (path === '/rest/memberFollowersCount' && method === 'GET') {
      const paging = { count: 10, start: 0, links: [] };
      if (url.searchParams.get('q') === 'me') return json(200, { elements: [{ memberFollowersCount: this.ownFollowers }], paging });
      if (url.searchParams.get('q') !== 'dateRange') return json(400, { status: 400, message: 'Invalid query parameters passed to request' });
      const [start, end = this.today] = [...url.searchParams.get('dateRange')!.matchAll(/day:(\d+),month:(\d+),year:(\d+)/g)].map(([, day, month, year]) => Date.UTC(Number(year), Number(month) - 1, Number(day)));
      const date = (time: number) => ({ year: new Date(time).getUTCFullYear(), month: new Date(time).getUTCMonth() + 1, day: new Date(time).getUTCDate() });
      return json(200, { elements: daysBetween(start!, end).map((day, index) => ({ memberFollowersCount: index + 1, dateRange: { start: date(day), end: date(day + DAY_MS) } })), paging });
    }
    const followed = /^\/rest\/networkSizes\/(.+)$/.exec(path)?.[1];
    if (followed && method === 'GET' && url.searchParams.get('edgeType') === 'COMPANY_FOLLOWED_BY_MEMBER') {
      return json(200, { firstDegreeSize: this.followers[decodeURIComponent(followed).split(':')[3]!] });
    }
    if (path === '/rest/organizationalEntityFollowerStatistics' && method === 'GET') {
      const organizationalEntity = url.searchParams.get('organizationalEntity')!;
      if (!this.pageRoles.some(([id, role]) => role === 'ADMINISTRATOR' && organizationalEntity === `urn:li:organization:${id}`)) {
        return json(403, { status: 403, message: 'Not an administrator' });
      }
      if (!url.searchParams.has('timeIntervals')) return json(200, { elements: [{ ...this.audience, organizationalEntity }], paging: { count: 10, start: 0 } });
      const [, start, end] = /^\(timeRange:\(start:(\d+),end:(\d+)\),timeGranularityType:DAY\)$/.exec(url.searchParams.get('timeIntervals')!)!;
      const elements = daysBetween(Number(start), Number(end)).map((day, index) => ({
        organizationalEntity,
        timeRange: { start: day, end: day + DAY_MS },
        followerGains: { organicFollowerGain: index + 1, paidFollowerGain: 2 },
      }));
      return json(200, { elements, paging: { count: 10, start: 0 } });
    }
    if (path === '/rest/organizationalEntityShareStatistics' && method === 'GET') {
      const organizationalEntity = url.searchParams.get('organizationalEntity')!;
      const other = [...url.searchParams.keys()].find((key) => /[[.]/.test(key));
      if (other) return json(403, { status: 403, message: `Unpermitted fields present in PARAMETER: Data Processing Exception while processing fields [/${other}]` });
      if (!this.pageRoles.some(([id, role]) => role === 'ADMINISTRATOR' && organizationalEntity === `urn:li:organization:${id}`)) {
        return json(403, { status: 403, message: 'Not an administrator' });
      }
      const counts = { clickCount: 9, commentCount: 2, engagement: 0.2, impressionCount: 80, likeCount: 5, shareCount: 1 };
      const [param, urns] = ['shares', 'ugcPosts'].flatMap((name) => (url.searchParams.has(name) ? [name, /^List\((.+)\)$/.exec(url.searchParams.get(name)!)![1]!.split(',')] as const : [])) as [string?, string[]?];
      if (param) {
        const elements = urns!.filter((urn) => !this.unseenPosts.has(urn)).map((urn) => ({ organizationalEntity, [param.slice(0, -1)]: urn, totalShareStatistics: counts }));
        return json(200, { elements, paging: { count: 10, links: [], start: 0 } });
      }
      const [, start, end] = /^\(timeRange:\((?:start:(\d+))?,?(?:end:(\d+))?\),timeGranularityType:DAY\)$/.exec(url.searchParams.get('timeIntervals') ?? '') ?? [];
      if (!url.searchParams.has('timeIntervals')) {
        return json(200, { elements: [{ organizationalEntity, totalShareStatistics: { ...counts, uniqueImpressionsCount: 60 } }], paging: { count: 10, start: 0 } });
      }
      const elements = daysBetween(Number(start), Number(end)).map((day) => ({
        organizationalEntity,
        timeRange: { start: day, end: day + DAY_MS },
        // Spelled as in LinkedIn's example.
        totalShareStatistics: { ...counts, uniqueImpressionsCounts: 60 },
      }));
      return json(200, { elements, paging: { count: 10, start: 0 } });
    }
    if (path === '/rest/organizationAcls' && method === 'GET') {
      const [start, count] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('count'))];
      const elements = this.pageRoles
        .slice(start, start + count)
        .map(([id, role]) => ({ role, organization: `urn:li:organization:${id}`, roleAssignee: `urn:li:person:${MEMBER.sub}`, state: 'APPROVED' }));
      const links = start + count < this.pageRoles.length ? [{ type: 'application/json', rel: 'next', href: '/rest/organizationAcls' }] : [];
      return json(200, { elements, paging: { count, start, links } });
    }
    if (path === '/rest/organizations' && method === 'GET' && url.searchParams.get('q') === 'vanityName') {
      const id = this.pageAddresses[url.searchParams.get('vanityName')!];
      return json(200, { elements: id === undefined ? [] : [{ id: Number(id), vanityName: url.searchParams.get('vanityName'), localizedName: this.pageNames[id] }] });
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

/** Serves `linkedin` over HTTP, all of its hosts at one address, for a connector that runs as a process of its own. */
export const overHttp = (linkedin: FakeLinkedIn): RequestListener => async (req, res) => {
  const origins: Record<string, string> = { oauth: OAUTH_BASE, rest: API_BASE, v2: API_BASE };
  const origin = origins[req.url!.split('/')[1]!] ?? UPLOAD_BASE;
  const data = await buffer(req);
  const body = data.length === 0 ? undefined : origin === UPLOAD_BASE ? data : data.toString();
  const answer = await linkedin.fetch(origin + req.url, { method: req.method, headers: req.headers as Record<string, string>, body });
  res.writeHead(answer.status, Object.fromEntries(answer.headers)).end((await answer.text()).replaceAll(UPLOAD_BASE, `http://${req.headers.host}`));
};
