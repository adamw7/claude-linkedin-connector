import { explained, LinkedInApiError, sentence } from '../errors.js';
import { errorText } from '../html.js';
import { parseJson } from '../json.js';
import { USER_AGENT } from '../version.js';
import { requestIdFrom } from './request-id.js';
import { retrying } from './retry.js';
import { encodeKey } from './urn.js';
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
  /** Keeps others from reposting it, which can't be changed once it is published. */
  isReshareDisabledByAuthor?: boolean;
}

/** Assets uploaded in one request; videos go up in parts. */
export type AssetKind = 'images' | 'documents';

/** A video upload LinkedIn is ready to receive: each part's bytes (both ends included) and where to send them. */
export interface VideoUpload {
  urn: string;
  uploadToken: string;
  parts: Array<{ uploadUrl: string; firstByte: number; lastByte: number }>;
  /** Where to send what goes with the video, if it was announced. */
  captionsUrl?: string;
  thumbnailUrl?: string;
}

/** What LinkedIn wants to know about captions. It takes them in English only. */
const CAPTIONS_METADATA = {
  format: 'SRT',
  formattedForEasyReader: true,
  largeText: true,
  source: 'USER_PROVIDED',
  locale: { variant: 'AMERICAN', country: 'US', language: 'EN' },
  transcriptType: 'CLOSED_CAPTION',
};

/** Reaction types as named by the API (the UI labels differ, see tools). */
export type ReactionType = 'LIKE' | 'PRAISE' | 'APPRECIATION' | 'EMPATHY' | 'INTEREST' | 'ENTERTAINMENT';

/** What LinkedIn counts for a post, as named by the API. */
export type PostMetric =
  | 'IMPRESSION'
  | 'MEMBERS_REACHED'
  | 'REACTION'
  | 'COMMENT'
  | 'RESHARE'
  | 'POST_SAVE'
  | 'POST_SEND'
  | 'LINK_CLICKS'
  | 'PREMIUM_CTA_CLICKS'
  | 'FOLLOWER_GAINED_FROM_CONTENT'
  | 'PROFILE_VIEW_FROM_CONTENT'
  | VideoMetric;

/** What it counts for a post with a video only; the time is in milliseconds. */
type VideoMetric = 'VIDEO_PLAY' | 'VIDEO_VIEWER' | 'VIDEO_WATCH_TIME';

/** What it counts for the video of a Page's post, for six months; the time is in milliseconds, and as linkedin.com shows it. */
export type PageVideoMetric = 'VIDEO_VIEW' | 'VIEWER' | 'TIME_WATCHED_FOR_VIDEO_VIEWS';

/** Days as YYYY-MM-DD, `from` included and `until` not. */
export interface Period {
  from?: string;
  until?: string;
}

/** What was counted on one day, YYYY-MM-DD. */
export interface DailyCount {
  day: string;
  count: number;
}

/** What LinkedIn counts for the posts of a Page, as named by the API, as far as it says. */
export type PageStatistics = Partial<Record<(typeof PAGE_COUNTS)[number], number>>;
const PAGE_COUNTS = ['impressionCount', 'uniqueImpressionsCount', 'likeCount', 'commentCount', 'shareCount', 'clickCount'] as const;

/** How many new followers a Page got on one day, YYYY-MM-DD, by themselves and through ads. */
export interface FollowerGain {
  day: string;
  organic: number;
  paid: number;
}

/** What LinkedIn sorts the followers of a Page by, with the field of each group that says which it is. */
const AUDIENCES = {
  industry: ['followerCountsByIndustry', 'industry'],
  function: ['followerCountsByFunction', 'function'],
  seniority: ['followerCountsBySeniority', 'seniority'],
  country: ['followerCountsByGeoCountry', 'geo'],
  area: ['followerCountsByGeo', 'geo'],
  companySize: ['followerCountsByStaffCountRange', 'staffCountRange'],
} as const;
export type AudienceKind = keyof typeof AUDIENCES;
export const AUDIENCE_KINDS = Object.keys(AUDIENCES) as AudienceKind[];

/** Followers of a Page that have something in common: a URN such as urn:li:industry:96, or a size such as SIZE_2_TO_10. */
export interface AudienceGroup {
  id: string;
  followers: number;
}

/** How often a Page was looked at on one day, YYYY-MM-DD, and by how many members, if LinkedIn says. */
export interface PageVisits {
  day: string;
  views: number;
  visitors?: number;
}

/** A reaction to a post of a Page or a comment on one, as far as LinkedIn tells; the time is in milliseconds. */
export interface PageReaction {
  /** The member or Page who reacted. */
  actor?: string;
  /** As named by the API; it has had others than those that can be given now. */
  type: string;
  reactedAt?: number;
}

/** A role the member has on a Page, such as ADMINISTRATOR. */
export interface PageRole {
  organization: string;
  role: string;
}

/** What a post has besides its text, as linkedin_create_post calls it; LinkedIn has others too, such as a celebration. */
export type PostAttachment = 'article' | 'image' | 'images' | 'document' | 'video' | 'poll' | 'repost';

/** A post of a Page, as far as LinkedIn tells; times are in milliseconds. */
export interface PagePost {
  urn: string;
  /** In LinkedIn's little text format. */
  commentary: string;
  visibility?: string;
  publishedAt?: number;
  /** When it was last changed, if its author has edited it. */
  editedAt?: number;
  attachment?: string;
  repostOf?: string;
  /** Whether it is only shown as an ad, and not among the Page's posts. */
  adOnly: boolean;
}

/** A comment on a post of a Page, or a reply, as far as LinkedIn tells; times are in milliseconds. */
export interface PageComment {
  /** `urn:li:comment:(urn:li:activity:1,2)`. */
  urn: string;
  /** The member or Page who wrote it. */
  actor?: string;
  text: string;
  createdAt?: number;
  editedAt?: number;
  reactions?: number;
  replies?: number;
  hasImage: boolean;
}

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
  /**
   * Gets another access token when LinkedIn rejects this one, for the rejected request, with which nothing was done, and the
   * ones after it. Called once at most. Without one (undefined), the request fails as rejected; if this fails, with that failure.
   */
  renewToken?: () => Promise<string | undefined>;
}

interface CallOptions {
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
const failed = (response: Response, message: string, details: LinkedInApiError['details'] = {}) =>
  new LinkedInApiError(response.status, message, { ...details, requestId: requestIdFrom(response.headers) });

/** A period as LinkedIn's API wants it: (start:(day:4,month:5,year:2024),end:(day:6,month:5,year:2024)). */
function dateRange({ from, until }: Period): string {
  const date = (name: string, day: string | undefined) => {
    if (day === undefined) return [];
    const [year, month, dayOfMonth] = day.split('-').map(Number);
    return [`${name}:(day:${dayOfMonth},month:${month},year:${year})`];
  };
  return `(${[...date('start', from), ...date('end', until)].join(',')})`;
}

/** The days of a period as a Page's statistics want them, in milliseconds: timeIntervals=(timeRange:(start:1,end:2),timeGranularityType:DAY). */
function timeIntervals({ from, until }: Period): string {
  const bounds = [['start', from], ['end', until]].flatMap(([name, day]) => (day === undefined ? [] : [`${name}:${Date.parse(day)}`]));
  return `timeIntervals=(timeRange:(${bounds.join(',')}),timeGranularityType:DAY)`;
}

/** An answer that may be one part of several, which its links then say. */
type Paged = { paging?: { links?: Array<{ rel?: string }> } };
const hasNext = ({ paging }: Paged): boolean => paging?.links?.some(({ rel }) => rel === 'next') ?? false;

/** The kinds of media a post's content names only by their URN. */
const MEDIA: Record<string, PostAttachment> = { image: 'image', document: 'document', video: 'video' };

/** What a post's `content` is; LinkedIn's own name for what the connector doesn't publish. */
function attachmentOf(content: Record<string, unknown> = {}): string | undefined {
  const [kind] = Object.keys(content);
  if (kind === 'multiImage') return 'images';
  if (kind !== 'media') return kind;
  const id = (content.media as { id?: unknown } | undefined)?.id;
  return (typeof id === 'string' && MEDIA[id.split(':')[2]!]) || kind;
}

type LinkedInDate = { day?: number; month?: number; year?: number };
/** A day from LinkedIn's API as YYYY-MM-DD; undefined for anything else. */
function isoDay({ day, month, year }: LinkedInDate = {}): string | undefined {
  if (day === undefined || month === undefined || year === undefined) return undefined;
  return [String(year).padStart(4, '0'), ...[month, day].map((part) => String(part).padStart(2, '0'))].join('-');
}

/** The answers a list of days is read from at most, should LinkedIn give it in parts; its smallest have ten. */
const MAX_DAILY_REQUESTS = 10;

/** The most roles on Pages looked through, ten at a time: far more than a member has. */
const MAX_ROLE_REQUESTS = 10;
const ROLES_PER_REQUEST = 10;

/** Where a comment is, by its number; LinkedIn wants the actor only when it is a Page. */
const commentPath = (target: string, commentId: string, organization: string | undefined): string =>
  `/rest/socialActions/${encodeURIComponent(target)}/comments/${commentId}${organization ? `?actor=${encodeURIComponent(organization)}` : ''}`;

/** Thin client for the LinkedIn REST endpoints the connector uses. */
export class LinkedInClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  /** The access token that takes the place of a rejected one, which requests made meanwhile wait for. */
  private renewal: Promise<string | undefined> | undefined;

  constructor(private readonly options: LinkedInClientOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.apiBase = (options.apiBaseUrl ?? LINKEDIN_API_BASE).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async getUserInfo(): Promise<LinkedInUserInfo> {
    return (await this.callForJson<LinkedInUserInfo>('GET', '/v2/userinfo', { versioned: false })).json;
  }

  /** Publishes a post and returns its URN (urn:li:share:… or urn:li:ugcPost:…). */
  async createPost(post: PostRequest): Promise<string> {
    const body = {
      ...post,
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: post.isReshareDisabledByAuthor ?? false,
    };
    const response = await this.call('POST', '/rest/posts', { body });
    const id = response.headers.get('x-restli-id') ?? response.headers.get('x-linkedin-id');
    if (!id) {
      throw failed(response, 'LinkedIn accepted the post but did not return its ID, so it has probably been published. Look for it on LinkedIn before trying again, so it is not published twice.');
    }
    return id;
  }

  /** Replaces a post's text (Rest.li partial update). */
  async updatePostText(postUrn: string, commentary: string): Promise<void> {
    await this.call('POST', `/rest/posts/${encodeURIComponent(postUrn)}`, {
      body: { patch: { $set: { commentary } } },
      restliMethod: 'PARTIAL_UPDATE',
    });
  }

  async deletePost(postUrn: string): Promise<void> {
    await this.call('DELETE', `/rest/posts/${encodeURIComponent(postUrn)}`, { restliMethod: 'DELETE' });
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
    await this.authorized((token) => this.put(uploadUrl, data, authHeaders(token)));
  }

  /** Registers a video of `size` bytes, and what goes with it; LinkedIn decides how to split it. */
  async initializeVideoUpload(owner: string, size: number, { captions = false, thumbnail = false } = {}): Promise<VideoUpload> {
    const { status, json } = await this.callForJson<{
      value?: { video?: string; uploadToken?: string; uploadInstructions?: VideoUpload['parts']; captionsUploadUrl?: string; thumbnailUploadUrl?: string };
    }>('POST', '/rest/videos?action=initializeUpload', {
      body: { initializeUploadRequest: { owner, fileSizeBytes: size, uploadCaptions: captions, uploadThumbnail: thumbnail } },
    });
    const { video, uploadToken = '', uploadInstructions: parts, captionsUploadUrl: captionsUrl, thumbnailUploadUrl: thumbnailUrl } = json.value ?? {};
    if (!video || !parts?.length || (captions && !captionsUrl) || (thumbnail && !thumbnailUrl)) {
      throw new LinkedInApiError(status, 'LinkedIn returned an unexpected videos upload response.');
    }
    return { urn: video, uploadToken, parts, ...(captions && { captionsUrl }), ...(thumbnail && { thumbnailUrl }) };
  }

  /** Uploads one part of a video and returns its ID, which finishing the upload needs. */
  async uploadVideoPart(uploadUrl: string, data: Uint8Array): Promise<string> {
    const response = await this.toSignedUrl('a part of the video', () => this.put(uploadUrl, data, { 'User-Agent': USER_AGENT }));
    const id = response.headers.get('etag');
    if (!id) throw failed(response, 'LinkedIn accepted a part of the video but did not return its ID.');
    return id;
  }

  /** Uploads the picture a video shows before it plays. */
  async uploadVideoThumbnail(uploadUrl: string, data: Uint8Array): Promise<void> {
    await this.toSignedUrl("the video's thumbnail", () => this.put(uploadUrl, data, { 'User-Agent': USER_AGENT, 'media-type-family': 'STILLIMAGE' }));
  }

  /** Uploads a video's captions, an SRT file in UTF-8. */
  async uploadVideoCaptions(uploadUrl: string, data: Uint8Array): Promise<void> {
    const form = new FormData();
    form.append('metadata', JSON.stringify(CAPTIONS_METADATA));
    form.append('file', new Blob([data], { type: 'text/plain' }), 'captions.srt');
    // fetch() adds the Content-Type, which names what separates the parts of the form.
    await this.toSignedUrl("the video's captions", () => this.sendFile(uploadUrl, { method: 'POST', headers: { 'User-Agent': USER_AGENT }, body: form }));
  }

  /**
   * Uploads `what` for a video. Unlike for the other uploads, LinkedIn wants no access token here: the URL is signed.
   * So a refusal, such as of a URL that has expired (401), says nothing about the token or the member's rights.
   */
  private toSignedUrl(what: string, upload: () => Promise<Response>): Promise<Response> {
    return upload().catch((error: unknown) => {
      if (!(error instanceof LinkedInApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw explained(error, `LinkedIn refused ${what} (HTTP ${error.status}): ${sentence(error.message)} Nothing was published. Try again, which uploads the video anew.`);
    });
  }

  /** Puts a video's parts together; `partIds` are in the order of the upload's parts. */
  async finalizeVideoUpload({ urn, uploadToken }: VideoUpload, partIds: string[]): Promise<void> {
    await this.call('POST', '/rest/videos?action=finalizeUpload', {
      body: { finalizeUploadRequest: { video: urn, uploadToken, uploadedPartIds: partIds } },
      interruptible: true,
    });
  }

  private put(uploadUrl: string, data: Uint8Array, headers: Record<string, string>): Promise<Response> {
    return this.sendFile(uploadUrl, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: data });
  }

  private sendFile(uploadUrl: string, request: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<Response> {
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

  /** Processing status of an uploaded asset, e.g. PROCESSING or AVAILABLE. */
  async getAssetStatus(kind: AssetKind | 'videos', urn: string): Promise<string | undefined> {
    return (await this.callForJson<{ status?: string }>('GET', `/rest/${kind}/${encodeURIComponent(urn)}`)).json.status;
  }

  /**
   * Comments on a post, or replies to `parentComment` (`urn:li:comment:(…)`) on it, and returns the new comment's URN, or just its
   * number if that is all LinkedIn says. Only the URN names the thread, which a reply to the comment needs. `image` is the URN of one to show with it.
   */
  async createComment(target: string, actor: string, text: string, { parentComment, image }: { parentComment?: string; image?: string } = {}): Promise<string | undefined> {
    const response = await this.send('POST', `/rest/socialActions/${encodeKey(parentComment ?? target)}/comments`, {
      body: { actor, object: target, message: { text }, parentComment, ...(image !== undefined && { content: [{ entity: { image } }] }) },
    });
    // The comment is there, whatever becomes of the rest of the answer.
    const { commentUrn } = (parseJson(await response.text().catch(() => '')) ?? {}) as { commentUrn?: unknown };
    return typeof commentUrn === 'string' ? commentUrn : (response.headers.get('x-restli-id') ?? undefined);
  }

  /** Replaces a comment's text (Rest.li partial update); as for {@link deleteComment}, `organization` is the Page that wrote it. */
  async updateCommentText(target: string, commentId: string, text: string, organization?: string): Promise<void> {
    await this.call('POST', commentPath(target, commentId, organization), {
      body: { patch: { message: { $set: { text } } } },
      restliMethod: 'PARTIAL_UPDATE',
    });
  }

  /** Lets people comment on a post of `actor`, or no longer, which also deletes the comments it has. */
  async setCommentsState(target: string, actor: string, commentsState: 'OPEN' | 'CLOSED'): Promise<void> {
    await this.call('POST', `/rest/socialMetadata/${encodeURIComponent(target)}?actor=${encodeURIComponent(actor)}`, { body: { patch: { $set: { commentsState } } } });
  }

  /** Reacts to a post or, by its URN (`urn:li:comment:(…)`), a comment. */
  async createReaction(target: string, actor: string, reactionType: ReactionType): Promise<void> {
    await this.call('POST', `/rest/reactions?actor=${encodeURIComponent(actor)}`, { body: { root: target, reactionType } });
  }

  /** Takes back a comment, by its number; `organization` is the Page that wrote it, if one did. */
  async deleteComment(target: string, commentId: string, organization?: string): Promise<void> {
    await this.call('DELETE', commentPath(target, commentId, organization));
  }

  async deleteReaction(target: string, actor: string): Promise<void> {
    await this.call('DELETE', `/rest/reactions/(actor:${encodeURIComponent(actor)},entity:${encodeKey(target)})`);
  }

  /** How often `metric` was counted for one of the member's posts, or for all of them without `postUrn`; undefined when LinkedIn doesn't say. */
  async getPostStatistic(metric: PostMetric, postUrn: string | undefined, period: Period): Promise<number | undefined> {
    const { elements } = await this.postAnalytics(metric, 'TOTAL', postUrn, period);
    const counts = elements.flatMap(({ count }) => (typeof count === 'number' ? [count] : []));
    return counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : undefined;
  }

  /** Like {@link getPostStatistic}, day by day, without the days LinkedIn gives no number for. It doesn't count every metric that way. */
  async getDailyPostStatistic(metric: PostMetric, postUrn: string | undefined, period: Period): Promise<DailyCount[]> {
    return this.dailyCounts((start) => this.postAnalytics(metric, 'DAILY', postUrn, period, start));
  }

  /** The numbers of each day that `load` gives, one part of them after another, each from the one at `start` on. */
  private async dailyCounts(load: (start: number) => Promise<{ elements: Array<{ count?: unknown; dateRange?: { start?: LinkedInDate } }>; more: boolean }>): Promise<DailyCount[]> {
    const days: DailyCount[] = [];
    let read = 0;
    for (let request = 0; request < MAX_DAILY_REQUESTS; request++) {
      const { elements, more } = await load(read);
      for (const { count, dateRange } of elements) {
        const day = isoDay(dateRange?.start);
        if (day !== undefined && typeof count === 'number') days.push({ day, count });
      }
      read += elements.length;
      if (!more || elements.length === 0) break;
    }
    return days;
  }

  private async postAnalytics(metric: PostMetric, aggregation: 'TOTAL' | 'DAILY', postUrn: string | undefined, period: Period, start = 0) {
    type Element = { count?: unknown; dateRange?: { start?: LinkedInDate } };
    const kind = postUrn?.startsWith('urn:li:ugcPost:') ? 'ugc' : 'share';
    const which = postUrn === undefined ? 'q=me' : `q=entity&entity=(${kind}:${encodeURIComponent(postUrn)})`;
    const range = period.from === undefined && period.until === undefined ? '' : `&dateRange=${dateRange(period)}`;
    const { json } = await this.callForJson<{ elements?: Element[] } & Paged>(
      'GET',
      `/rest/memberCreator${metric.startsWith('VIDEO_') ? 'Video' : 'Post'}Analytics?${which}&queryType=${metric}&aggregation=${aggregation}${range}${start > 0 ? `&start=${start}` : ''}`,
    );
    return { elements: json.elements ?? [], more: hasNext(json) };
  }

  /**
   * What was counted for a Page's posts in the past 12 months, as LinkedIn keeps no more, for its super admins only: of each of
   * `postUrns`, which have to be of one kind, of all together without them, or of all on each day of a `period`, with that `day`.
   * LinkedIn leaves out a post that nobody has seen.
   */
  async getPageStatistics(
    organization: string,
    { postUrns = [], period }: { postUrns?: string[]; period?: Period } = {},
  ): Promise<Array<{ postUrn?: string; day?: string; counts: PageStatistics }>> {
    type Element = { share?: string; ugcPost?: string; timeRange?: { start?: number }; totalShareStatistics?: Record<string, unknown> };
    const query = [`q=organizationalEntity&organizationalEntity=${encodeURIComponent(organization)}`];
    // The brackets LinkedIn documents for the latter, ugcPosts[0]=…, it refuses together with the protocol version sent with every request.
    if (postUrns.length > 0) query.push(`${postUrns[0]!.startsWith('urn:li:ugcPost:') ? 'ugcPosts' : 'shares'}=List(${postUrns.map(encodeURIComponent).join(',')})`);
    if (period !== undefined) query.push(timeIntervals(period));
    const { json } = await this.callForJson<{ elements?: Element[] }>('GET', `/rest/organizationalEntityShareStatistics?${query.join('&')}`);
    return (json.elements ?? []).map(({ share, ugcPost = share, timeRange, totalShareStatistics: given = {} }) => {
      // LinkedIn's own example of days spells one name differently.
      const numbers: Record<string, unknown> = { uniqueImpressionsCount: given.uniqueImpressionsCounts, ...given };
      const counts = Object.fromEntries(PAGE_COUNTS.flatMap((name) => (typeof numbers[name] === 'number' ? [[name, numbers[name]]] : [])));
      return { ...(ugcPost !== undefined && { postUrn: ugcPost }), ...(timeRange?.start !== undefined && { day: new Date(timeRange.start).toISOString().slice(0, 10) }), counts };
    });
  }

  /** What was counted for the video of a Page's post, by its ugcPost URN; undefined when LinkedIn has nothing. */
  async getPageVideoStatistic(postUrn: string, metric: PageVideoMetric): Promise<number | undefined> {
    const { json } = await this.callForJson<{ elements?: Array<{ value?: number }> }>('GET', `/rest/videoAnalytics?q=entity&entity=${encodeURIComponent(postUrn)}&type=${metric}&aggregation=ALL`);
    const [total] = json.elements ?? [];
    return total?.value;
  }

  /** How many follow the member. */
  async getOwnFollowerCount(): Promise<number | undefined> {
    const { json } = await this.callForJson<{ elements?: Array<{ memberFollowersCount?: number }> }>('GET', '/rest/memberFollowersCount?q=me');
    return json.elements?.[0]?.memberFollowersCount;
  }

  /**
   * The new followers of the member on each day of a period, without the days LinkedIn gives no number for. Its documentation only says
   * "daily followers count"; that it isn't how many there were on that day is from others who use it, and scripts/live-test.mjs checks it.
   */
  async getOwnFollowerGains(period: Period): Promise<DailyCount[]> {
    type Element = { memberFollowersCount?: unknown; dateRange?: { start?: LinkedInDate } };
    return this.dailyCounts(async (start) => {
      const { json } = await this.callForJson<{ elements?: Element[] } & Paged>('GET', `/rest/memberFollowersCount?q=dateRange&dateRange=${dateRange(period)}${start > 0 ? `&start=${start}` : ''}`);
      return { elements: (json.elements ?? []).map(({ memberFollowersCount: count, dateRange }) => ({ count, dateRange })), more: hasNext(json) };
    });
  }

  /** How many follow a Page. */
  async getFollowerCount(organization: string): Promise<number | undefined> {
    const { json } = await this.callForJson<{ firstDegreeSize?: number }>('GET', `/rest/networkSizes/${encodeURIComponent(organization)}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`);
    return json.firstDegreeSize;
  }

  /** The new followers of a Page on each day of a period, for its super admins only. LinkedIn has them from 12 months ago until two days ago. */
  async getFollowerGains(organization: string, period: Required<Period>): Promise<FollowerGain[]> {
    type Element = { timeRange?: { start?: number }; followerGains?: { organicFollowerGain?: number; paidFollowerGain?: number } };
    const query = `q=organizationalEntity&organizationalEntity=${encodeURIComponent(organization)}&${timeIntervals(period)}`;
    const { json } = await this.callForJson<{ elements?: Element[] }>('GET', `/rest/organizationalEntityFollowerStatistics?${query}`);
    return (json.elements ?? []).flatMap(({ timeRange, followerGains }) =>
      timeRange?.start === undefined || followerGains === undefined
        ? []
        : [{ day: new Date(timeRange.start).toISOString().slice(0, 10), organic: followerGains.organicFollowerGain ?? 0, paid: followerGains.paidFollowerGain ?? 0 }],
    );
  }

  /** Who follows a Page, by what they have in common, the largest groups first; for its super admins only. LinkedIn gives 100 of each kind at most. */
  async getAudience(organization: string): Promise<Record<AudienceKind, AudienceGroup[]>> {
    type Group = { followerCounts?: { organicFollowerCount?: number } } & Record<string, unknown>;
    const { json } = await this.callForJson<{ elements?: Array<Record<string, Group[] | undefined>> }>(
      'GET',
      `/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(organization)}`,
    );
    const [all = {}] = json.elements ?? [];
    const groups = ([list, field]: readonly [string, string]) =>
      (all[list] ?? [])
        // This one has those won through ads too, unlike what its name says.
        .flatMap((group) => (typeof group[field] === 'string' && group.followerCounts?.organicFollowerCount ? [{ id: group[field], followers: group.followerCounts.organicFollowerCount }] : []))
        .sort((a, b) => b.followers - a.followers);
    return Object.fromEntries(Object.entries(AUDIENCES).map(([kind, where]) => [kind, groups(where)])) as Record<AudienceKind, AudienceGroup[]>;
  }

  /** The names in English of what these numbers stand for; those LinkedIn doesn't know are missing. */
  async getNames(kind: 'functions' | 'industries' | 'geo', ids: string[]): Promise<Record<string, string | undefined>> {
    type Named = { id?: number; name?: { localized?: Record<string, string> }; defaultLocalizedName?: { value?: string } };
    const nameOf = ({ name, defaultLocalizedName }: Named) => defaultLocalizedName?.value ?? Object.values(name?.localized ?? {})[0];
    if (kind === 'functions') {
      // It gives all of them, of which there are about 26, or one.
      const { json } = await this.callForJson<{ elements?: Named[] }>('GET', '/v2/functions?start=0&count=100', { versioned: false });
      return Object.fromEntries((json.elements ?? []).map((named) => [String(named.id), nameOf(named)]));
    }
    const path = kind === 'geo' ? '/v2/geo' : '/v2/industryTaxonomyVersions/DEFAULT/industries';
    const { json } = await this.callForJson<{ results?: Record<string, Named> }>('GET', `${path}?ids=List(${ids.join(',')})`, { versioned: false });
    return Object.fromEntries(Object.entries(json.results ?? {}).map(([id, named]) => [id, nameOf(named)]));
  }

  /** How often a Page was looked at on each day of a period, for its super admins only. */
  async getPageVisits(organization: string, period: Required<Period>): Promise<PageVisits[]> {
    type Views = { pageViews?: number; uniquePageViews?: number };
    type Element = { timeRange?: { start?: number }; totalPageStatistics?: { views?: { allPageViews?: Views } } };
    const { json } = await this.callForJson<{ elements?: Element[] }>('GET', `/rest/organizationPageStatistics?q=organization&organization=${encodeURIComponent(organization)}&${timeIntervals(period)}`);
    return (json.elements ?? []).flatMap(({ timeRange, totalPageStatistics }) => {
      const { pageViews, uniquePageViews } = totalPageStatistics?.views?.allPageViews ?? {};
      if (timeRange?.start === undefined || pageViews === undefined) return [];
      return [{ day: new Date(timeRange.start).toISOString().slice(0, 10), views: pageViews, ...(uniquePageViews !== undefined && { visitors: uniquePageViews }) }];
    });
  }

  /** The member's roles on Pages, which they have accepted. */
  async getPageRoles(): Promise<PageRole[]> {
    // LinkedIn's documentation names the Page both ways.
    type Element = { role?: string; organization?: string; organizationTarget?: string };
    type Answer = { elements?: Element[] } & Paged;
    const roles: PageRole[] = [];
    for (let request = 0; request < MAX_ROLE_REQUESTS; request++) {
      const start = request * ROLES_PER_REQUEST;
      const { json } = await this.callForJson<Answer>('GET', `/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=${ROLES_PER_REQUEST}&start=${start}`);
      for (const { role, organization, organizationTarget } of json.elements ?? []) {
        const page = organization ?? organizationTarget;
        if (page !== undefined && role !== undefined) roles.push({ organization: page, role });
      }
      if (!hasNext(json)) break;
    }
    return roles;
  }

  /** `count` posts of a Page from the one at `start` on, newest first, and whether there are more. LinkedIn may give fewer even then. */
  async getPagePosts(organization: string, start: number, count: number): Promise<{ posts: PagePost[]; more: boolean }> {
    type Element = {
      id?: string;
      commentary?: string;
      visibility?: string;
      publishedAt?: number;
      lastModifiedAt?: number;
      lifecycleStateInfo?: { isEditedByAuthor?: boolean };
      content?: Record<string, unknown>;
      reshareContext?: { parent?: string };
      distribution?: { feedDistribution?: string };
    };
    const query = `author=${encodeURIComponent(organization)}&q=author&count=${count}&start=${start}&sortBy=CREATED`;
    const { json } = await this.callForJson<{ elements?: Element[] } & Paged>('GET', `/rest/posts?${query}`, { restliMethod: 'FINDER' });
    const posts = (json.elements ?? []).flatMap(({ id, commentary = '', visibility, publishedAt, lastModifiedAt, lifecycleStateInfo, content, reshareContext, distribution }) =>
      id === undefined
        ? []
        : [{
            urn: id,
            commentary,
            visibility,
            publishedAt,
            editedAt: lifecycleStateInfo?.isEditedByAuthor ? lastModifiedAt : undefined,
            attachment: reshareContext?.parent === undefined ? attachmentOf(content) : 'repost',
            repostOf: reshareContext?.parent,
            adOnly: distribution?.feedDistribution === 'NONE',
          }],
    );
    return { posts, more: hasNext(json) };
  }

  /** `count` comments from the one at `start` on, on a post of a Page or, by its URN, under a comment on one, and whether there may be more. */
  async getComments(target: string, start: number, count: number): Promise<{ comments: PageComment[]; more: boolean }> {
    type Element = {
      id?: string;
      object?: string;
      commentUrn?: string;
      actor?: string;
      message?: { text?: string };
      created?: { time?: number };
      lastModified?: { time?: number };
      likesSummary?: { aggregatedTotalLikes?: number };
      commentsSummary?: { aggregatedTotalComments?: number };
      content?: Array<{ type?: string }>;
    };
    const { json } = await this.callForJson<{ elements?: Element[] } & Paged>('GET', `/rest/socialActions/${encodeKey(target)}/comments?start=${start}&count=${count}`);
    const elements = json.elements ?? [];
    const comments = elements.flatMap(({ id, object, commentUrn, actor, message, created, lastModified, likesSummary, commentsSummary, content }) => {
      // LinkedIn documents this as the one that is always right.
      const urn = id !== undefined && object !== undefined ? `urn:li:comment:(${object},${id})` : commentUrn;
      if (urn === undefined) return [];
      const [createdAt, changedAt] = [created?.time, lastModified?.time];
      return [{
        urn,
        actor,
        text: message?.text ?? '',
        createdAt,
        editedAt: createdAt !== undefined && changedAt !== undefined && changedAt > createdAt ? changedAt : undefined,
        reactions: likesSummary?.aggregatedTotalLikes,
        replies: commentsSummary?.aggregatedTotalComments,
        hasImage: content?.some(({ type }) => type === 'IMAGE') ?? false,
      }];
    });
    // The end is where there are fewer than asked for, as LinkedIn doesn't always say so.
    return { comments, more: hasNext(json) || elements.length >= count };
  }

  /** `count` reactions from the one at `start` on, the latest first, to a post of a Page or, by its URN, a comment on one, and whether there may be more. */
  async getReactions(target: string, start: number, count: number): Promise<{ reactions: PageReaction[]; more: boolean }> {
    type Element = { reactionType?: string; created?: { actor?: string; time?: number } };
    const { json } = await this.callForJson<{ elements?: Element[] } & Paged>(
      'GET',
      `/rest/reactions/(entity:${encodeKey(target)})?q=entity&sort=(value:REVERSE_CHRONOLOGICAL)&start=${start}&count=${count}`,
    );
    const elements = json.elements ?? [];
    const reactions = elements.flatMap(({ reactionType, created }) => (reactionType === undefined ? [] : [{ actor: created?.actor, type: reactionType, reactedAt: created?.time }]));
    return { reactions, more: hasNext(json) || elements.length >= count };
  }

  /** How many reactions of each type, as named by the API, a post of a Page or a comment on one has. */
  async getReactionCounts(target: string): Promise<Record<string, number>> {
    const { json } = await this.callForJson<{ reactionSummaries?: Record<string, { count?: number }> }>('GET', `/rest/socialMetadata/${encodeKey(target)}`);
    return Object.fromEntries(Object.entries(json.reactionSummaries ?? {}).flatMap(([type, { count }]) => (count === undefined ? [] : [[type, count]])));
  }

  /** The name of a Page, by its number; LinkedIn tells it only to the Page's super admins this way. */
  async getPageName(id: string): Promise<string | undefined> {
    return (await this.callForJson<{ localizedName?: string }>('GET', `/rest/organizations/${id}`)).json.localizedName;
  }

  /** The names of Pages, by their numbers, whatever the member's role. LinkedIn refuses this to apps that are still in development. */
  async getPageNames(ids: string[]): Promise<Record<string, string | undefined>> {
    const { json } = await this.callForJson<{ results?: Record<string, { localizedName?: string }> }>('GET', `/rest/organizationsLookup?ids=List(${ids.join(',')})`);
    return Object.fromEntries(Object.entries(json.results ?? {}).map(([id, { localizedName }]) => [id, localizedName]));
  }

  /** The number and name of the Page whose address has this name of its own, whatever the member's role; undefined when there is none. */
  async findPage(vanityName: string): Promise<{ id: string; name?: string } | undefined> {
    const { json } = await this.callForJson<{ elements?: Array<{ id?: number; localizedName?: string }> }>('GET', `/rest/organizations?q=vanityName&vanityName=${encodeURIComponent(vanityName)}`);
    const [page] = json.elements ?? [];
    return page?.id === undefined ? undefined : { id: String(page.id), name: page.localizedName };
  }

  /**
   * Like {@link call}, for reads and for registering uploads, whose answer is a JSON object. It is read before the
   * request counts as done: a connection that breaks off halfway through the answer is as good a reason to ask again.
   */
  private callForJson<T extends object>(method: string, path: string, options: Omit<CallOptions, 'interruptible'> = {}): Promise<{ status: number; json: T }> {
    const request = async (token: string) => {
      const response = await this.callOnce(method, path, token, { ...options, interruptible: true });
      const json = parseJson(await response.text());
      if (typeof json !== 'object' || json === null) throw failed(response, UNREADABLE_ANSWER);
      return { status: response.status, json: json as T };
    };
    return this.authorized((token) => this.retrying(() => request(token)));
  }

  /** Ends a request after `timeoutMs` and, when it is interruptible, as soon as the caller gives up. */
  private stopAfter(timeoutMs: number, interruptible: boolean | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return interruptible && this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout;
  }

  private send(method: string, path: string, options: CallOptions): Promise<Response> {
    return this.authorized((token) => this.retrying(() => this.callOnce(method, path, token, options), options.interruptible === true));
  }

  /** Runs a request whose answer's body is not needed. */
  private async call(method: string, path: string, options: CallOptions = {}): Promise<Response> {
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
}
