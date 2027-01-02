import type { LinkedInSession } from '../auth/types.js';
import { LinkedInApiError, UserInputError } from '../errors.js';
import type { LinkedInClient, PageStatistics, PageVideoMetric, Period, PostMetric } from '../linkedin/client.js';
import { isFetchFailure, isTimeout } from '../linkedin/network-failure.js';
import { nonEmpty } from './inputs.js';
import { mapParallel } from './parallel.js';
import type { Freshness, StatisticsCache } from './statistics-cache.js';

/** What LinkedIn counts for the member's own posts, by the name the tool gives it, with what the user would call it. */
const METRICS = {
  impressions: ['IMPRESSION', 'How often the post was shown.'],
  membersReached: ['MEMBERS_REACHED', 'How many different members saw it.'],
  reactions: ['REACTION', undefined],
  comments: ['COMMENT', undefined],
  reposts: ['RESHARE', undefined],
  saves: ['POST_SAVE', undefined],
  sends: ['POST_SEND', 'How often it was sent in a LinkedIn message.'],
  linkClicks: ['LINK_CLICKS', undefined],
  premiumButtonClicks: ['PREMIUM_CTA_CLICKS', "Clicks on the custom button of the user's Premium profile."],
  followersGained: ['FOLLOWER_GAINED_FROM_CONTENT', undefined],
  profileViews: ['PROFILE_VIEW_FROM_CONTENT', "How often it led somebody to the user's profile."],
  videoPlays: ['VIDEO_PLAY', "How often its video was played for 2 seconds or more, or 3 for a Page's. LinkedIn has the numbers of videos for a year, or six months for a Page's."],
  videoViewers: ['VIDEO_VIEWER', 'How many different members played it.'],
  videoSecondsWatched: ['VIDEO_WATCH_TIME', 'How many seconds they all watched it for together.'],
} as const satisfies Record<string, readonly [PostMetric, string | undefined]>;

/** What it counts for a Page's, all in one answer. */
const PAGE_METRICS = {
  impressions: 'impressionCount',
  membersReached: 'uniqueImpressionsCount',
  reactions: 'likeCount',
  comments: 'commentCount',
  reposts: 'shareCount',
  clicks: 'clickCount',
} as const satisfies Record<string, keyof PageStatistics>;

/** What it counts for the video of a Page's post, each with a request of its own. */
const PAGE_VIDEO_METRICS = {
  videoPlays: 'VIDEO_VIEW',
  videoViewers: 'VIEWER',
  videoSecondsWatched: 'TIME_WATCHED_FOR_VIDEO_VIEWS',
} as const satisfies Record<string, PageVideoMetric>;

type OwnMetric = keyof typeof METRICS;
type VideoMetric = keyof typeof PAGE_VIDEO_METRICS;
type PageMetric = keyof typeof PAGE_METRICS;
export type Metric = OwnMetric | PageMetric;
type Counts = Partial<Record<Metric, number>>;
export const METRIC_DESCRIPTIONS: Partial<Record<Metric, string>> = {
  ...Object.fromEntries(Object.entries(METRICS).map(([name, [, description]]) => [name, description])),
  clicks: "Only of a Page's posts: clicks anywhere on them.",
};
export const OWN_METRICS = Object.keys(METRICS) as OwnMetric[];
export const METRICS_OF_PAGES = Object.keys(PAGE_METRICS) as PageMetric[];
const isOwn = (name: Metric): name is OwnMetric => Object.hasOwn(METRICS, name);
const isOfPages = (name: Metric): name is PageMetric => Object.hasOwn(PAGE_METRICS, name);
export const isOfVideos = (name: Metric): name is VideoMetric => Object.hasOwn(PAGE_VIDEO_METRICS, name);
export const VIDEO_METRICS = Object.keys(PAGE_VIDEO_METRICS) as VideoMetric[];

/** What LinkedIn counts for the member's own posts only in all or for a period; for a single post, neither its impressions by day. */
const NOT_BY_DAY = new Set<Metric>(['membersReached', 'linkClicks', 'followersGained', 'profileViews']);

/** What of the numbers of videos, which it counts only for single posts, it doesn't count for a period either. */
const ONLY_IN_ALL = new Set<Metric>(['videoViewers', 'videoSecondsWatched']);

/** LinkedIn counts how long videos were watched in milliseconds. */
const inSeconds = (name: Metric, count: number): number => (name === 'videoSecondsWatched' ? Math.round(count / 1000) : count);

const PARALLEL_REQUESTS = 4;

/** Whether other metrics may still be had after `error`, unlike when the sign-in is over or the call was cancelled. */
const concernsOne = (error: unknown): boolean => (error instanceof LinkedInApiError ? error.status !== 401 : isTimeout(error) || isFetchFailure(error));

/** Numbers as the tool gives them, with why some are missing: by reason, as several often share one. */
class Findings {
  readonly statistics: Counts = {};
  private readonly byDay = new Map<string, Counts>();
  private readonly reasons = new Map<string, Metric[]>();

  /** Adds `count` to the metric's sum. */
  add(name: Metric, count: number): void {
    this.statistics[name] = (this.statistics[name] ?? 0) + count;
  }

  addDay(day: string, name: Metric, count: number): void {
    this.byDay.set(day, { ...this.byDay.get(day), [name]: count });
  }

  lacks(names: Metric[], reason: string): void {
    if (names.length > 0) this.reasons.set(reason, [...(this.reasons.get(reason) ?? []), ...names]);
  }

  get days(): Array<{ date: string } & Counts> {
    return [...this.byDay].map(([date, counts]) => ({ date, ...counts })).sort((a, b) => a.date.localeCompare(b.date));
  }

  get missing(): Array<{ metrics: Metric[]; reason: string }> | undefined {
    return nonEmpty([...this.reasons].map(([reason, metrics]) => ({ metrics, reason })));
  }
}

/** Whom LinkedIn is asked, which it may have been a while ago. */
export class StatisticsSource {
  /** LinkedIn's refusal of more requests, once it came. */
  private limit: LinkedInApiError | undefined;

  constructor(
    readonly client: LinkedInClient,
    private readonly session: LinkedInSession,
    private readonly cache: StatisticsCache,
    readonly freshness: Freshness,
  ) {}

  ask<T>(question: readonly unknown[], load: () => Promise<T>): Promise<T> {
    return this.cache.of(this.session, question, this.freshness, load);
  }

  /** Runs `count` for each of these metrics; returns the failures, the first one first, which don't take the other numbers with them. */
  async each<Name extends Metric>(names: Name[], count: (name: Name) => Promise<void>): Promise<Array<{ name: Name; error: unknown }>> {
    const failures: Array<{ name: Name; error: unknown }> = [];
    await mapParallel(names, PARALLEL_REQUESTS, async (name) => {
      try {
        // Once LinkedIn's limit is reached, other requests would only be refused too.
        if (this.limit !== undefined) throw this.limit;
        await count(name);
      } catch (error) {
        if (!concernsOne(error)) throw error;
        if (error instanceof LinkedInApiError && error.status === 429) this.limit = error;
        failures.push({ name, error });
      }
    });
    return failures;
  }
}

/** Whether only some days count. */
const isLimited = ({ from, until }: Period): boolean => from !== undefined || until !== undefined;

/** Which posts and which days the numbers are of. */
export interface Question {
  names: Metric[];
  postUrn: string | undefined;
  period: Period;
  daily: boolean;
}

/** Notes the metrics that can't be counted for `reason`, and returns the others; when there are none, that is all there is to say. */
function countable<Known extends Metric>(names: Metric[], isKnown: (name: Metric) => name is Known, reason: string, findings: Findings): Known[] {
  const unknown = names.filter((name) => !isKnown(name));
  if (unknown.length === names.length) throw new UserInputError(`${unknown.join(', ')}: ${reason}`);
  findings.lacks(unknown, reason);
  return names.filter(isKnown);
}

const SINGLE_POSTS_ONLY = 'LinkedIn counts this only for single posts. Pass the one with the video as post, or several as posts.';

/** What is asked of a Page's posts, with what their videos have apart, as LinkedIn has that elsewhere. */
interface OfPage {
  counts: PageMetric[];
  videos: VideoMetric[];
}

/** Sorts out what can be counted for a Page's post, or for all of them together, and notes why the rest can't. `videosOff` says why no videos can. */
function ofPage(names: Metric[], postUrn: string | undefined, videosOff: string | undefined, findings: Findings): OfPage {
  const noVideo =
    videosOff ??
    (postUrn === undefined
      ? SINGLE_POSTS_ONLY
      : postUrn.startsWith('urn:li:ugcPost:')
        ? undefined
        : 'This post has no video: LinkedIn gives the posts of a Page that have one a ugcPost URN.');
  const videos = names.filter(isOfVideos);
  if (noVideo !== undefined) findings.lacks(videos, noVideo);
  findings.lacks(names.filter((name) => !isOfVideos(name) && !isOfPages(name)), "LinkedIn doesn't count this for a Page's posts.");
  return { counts: names.filter(isOfPages), videos: noVideo === undefined ? videos : [] };
}
const isEmpty = ({ counts, videos }: OfPage): boolean => counts.length + videos.length === 0;
/** Why nothing that was asked for can be counted. */
const nothingToCount = ({ missing = [] }: Findings) => new UserInputError(missing.map(({ metrics, reason }) => `${metrics.join(', ')}: ${reason}`).join(' '));

/** Adds the numbers of the video of a Page's post; returns the failures. */
async function addPageVideo(source: StatisticsSource, postUrn: string, videos: VideoMetric[], findings: Findings, describe: (error: unknown) => string): Promise<unknown[]> {
  const failures = await source.each(videos, async (name) => {
    const metric = PAGE_VIDEO_METRICS[name];
    const count = await source.ask(['page video', metric, postUrn], () => source.client.getPageVideoStatistic(postUrn, metric));
    if (count === undefined) findings.lacks([name], 'LinkedIn has no numbers for this: the post has no video, or nobody has played it in the past six months.');
    else findings.add(name, inSeconds(name, count));
  });
  for (const { name, error } of failures) findings.lacks([name], describe(error));
  return failures.map(({ error }) => error);
}

/** How the member's own posts did, each metric with a request of its own: one that fails doesn't take the others with it. */
export async function ownStatistics(source: StatisticsSource, { names, postUrn, period, daily }: Question, describe: (error: unknown) => string): Promise<Findings> {
  const findings = new Findings();
  const own = countable(names, isOwn, "LinkedIn counts this only for a Page's posts. linkClicks has the clicks on links in the user's own.", findings);
  const ofPost = (name: Metric): name is OwnMetric => postUrn !== undefined || !isOfVideos(name);
  const single = countable(own, ofPost, SINGLE_POSTS_ONLY, findings);
  const ever = (name: Metric): name is OwnMetric => !isLimited(period) || !ONLY_IN_ALL.has(name);
  const counted = countable(single, ever, 'LinkedIn counts this only in all. Leave out from, to and daily.', findings);
  const byDay = (name: Metric): name is OwnMetric => !daily || !(NOT_BY_DAY.has(name) || (name === 'impressions' && postUrn !== undefined));
  const asked = countable(counted, byDay, `LinkedIn doesn't count this by day${postUrn === undefined ? '' : ' for a single post'}. Leave out daily to get it for the whole period.`, findings);
  const failures = await source.each(asked, async (name) => {
    const [metric] = METRICS[name];
    if (daily) {
      for (const { day, count } of await source.ask(['days', metric, postUrn, period], () => source.client.getDailyPostStatistic(metric, postUrn, period))) {
        findings.add(name, count);
        findings.addDay(day, name, count);
      }
    } else {
      const count = await source.ask(['sum', metric, postUrn, period], () => source.client.getPostStatistic(metric, postUrn, period));
      if (count !== undefined) findings.add(name, inSeconds(name, count));
    }
  });
  if (failures.length === asked.length) throw failures[0]!.error;
  // In the order they were asked for, not the one they failed in.
  for (const { name, error } of failures.sort((a, b) => asked.indexOf(a.name) - asked.indexOf(b.name))) findings.lacks([name], describe(error));
  return findings;
}

/** How a Page's posts did. What LinkedIn refuses doesn't take the numbers of a post's video with it, nor the other way round. */
export async function pageStatistics(source: StatisticsSource, organization: string, { names, postUrn, period, daily }: Question, videosOff: string | undefined, describe: (error: unknown) => string): Promise<Findings> {
  const findings = new Findings();
  const asked = ofPage(names, postUrn, videosOff, findings);
  if (isEmpty(asked)) throw nothingToCount(findings);
  const { counts: countable, videos } = asked;
  const failures = postUrn === undefined ? [] : await addPageVideo(source, postUrn, videos, findings, describe);
  if (countable.length === 0) {
    if (failures.length === videos.length) throw failures[0];
    return findings;
  }
  // Numbers by day are always of a period.
  const inPeriod = isLimited(period);
  const which = { ...(postUrn !== undefined && { postUrns: [postUrn] }), ...(inPeriod && { period }) };
  const answers = await source.ask(['page', organization, which], () => source.client.getPageStatistics(organization, which)).catch((error: unknown) => {
    // Without any of its video, there is nothing to give.
    if (!concernsOne(error) || failures.length === videos.length) throw error;
    findings.lacks(countable, describe(error));
    return undefined;
  });
  if (answers === undefined) return findings;
  if (inPeriod && !daily) {
    findings.lacks(
      countable.filter((name) => name === 'membersReached'),
      'LinkedIn counts the members reached in a period only by day, and adding the days up would count people more than once. daily has each day\'s, and without from and to it is counted for the past 12 months.',
    );
  }
  for (const { day, counts } of answers) {
    for (const name of countable) {
      const count = counts[PAGE_METRICS[name]];
      if (count === undefined) continue;
      if (day !== undefined) findings.addDay(day, name, count);
      if (!inPeriod || name !== 'membersReached') findings.add(name, count);
    }
  }
  // LinkedIn leaves out a post that nobody has seen.
  if (postUrn !== undefined && answers.length === 0) for (const name of countable) findings.add(name, 0);
  return findings;
}

/** What is said about each of several posts. */
interface Compared {
  postUrn: string;
  findings: Findings;
}

/** How each of the member's own posts did. One LinkedIn refuses doesn't take the others with it, unless it refuses all. */
export async function compareOwn(source: StatisticsSource, postUrns: string[], question: Omit<Question, 'postUrn' | 'daily'>, describe: (postUrn: string) => (error: unknown) => string): Promise<Compared[]> {
  const failures: unknown[] = [];
  const compared = await mapParallel(postUrns, 2, async (postUrn) => {
    const findings = await ownStatistics(source, { ...question, postUrn, daily: false }, describe(postUrn)).catch((error: unknown) => {
      if (!concernsOne(error)) throw error;
      failures.push(error);
      const none = new Findings();
      none.lacks(question.names, describe(postUrn)(error));
      return none;
    });
    return { postUrn, findings };
  });
  if (failures.length === postUrns.length) throw failures[0];
  return compared;
}

/** How each of a Page's posts did. LinkedIn takes those of one kind together, except for what their videos have. */
export async function comparePage(
  source: StatisticsSource,
  organization: string,
  postUrns: string[],
  names: Metric[],
  videosOff: string | undefined,
  describe: (postUrn: string) => (error: unknown) => string,
): Promise<Compared[]> {
  const compared = new Map(postUrns.map((postUrn) => [postUrn, new Findings()]));
  const asked = new Map(postUrns.map((postUrn) => [postUrn, ofPage(names, postUrn, videosOff, compared.get(postUrn)!)]));
  if ([...asked.values()].every(isEmpty)) throw nothingToCount(compared.get(postUrns[0]!)!);
  const failures: unknown[] = [];
  let requests = 0;
  // The same for each post.
  const { counts: countable } = asked.get(postUrns[0]!)!;
  const kinds = countable.length === 0 ? [] : (Object.values(Object.groupBy(postUrns, (postUrn) => postUrn.split(':')[2]!)) as string[][]);
  for (const urns of kinds) {
    requests += 1;
    try {
      const answers = await source.ask(['page', organization, { postUrns: urns }], () => source.client.getPageStatistics(organization, { postUrns: urns }));
      for (const postUrn of urns) {
        // LinkedIn leaves out a post that nobody has seen.
        const counts = answers.find((answer) => answer.postUrn === postUrn)?.counts;
        for (const name of countable) {
          const count = counts === undefined ? 0 : counts[PAGE_METRICS[name]];
          if (count !== undefined) compared.get(postUrn)!.add(name, count);
        }
      }
    } catch (error) {
      if (!concernsOne(error)) throw error;
      failures.push(error);
      for (const postUrn of urns) compared.get(postUrn)!.lacks(countable, describe(postUrn)(error));
    }
  }
  for (const [postUrn, { videos }] of asked) {
    requests += videos.length;
    failures.push(...(await addPageVideo(source, postUrn, videos, compared.get(postUrn)!, describe(postUrn))));
  }
  if (failures.length === requests) throw failures[0];
  return [...compared].map(([postUrn, findings]) => ({ postUrn, findings }));
}
