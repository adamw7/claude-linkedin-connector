import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import type { LinkedInSession } from '../../auth/types.js';
import type { LinkedInClient, PageStatistics, PageVideoMetric, Period, PostMetric } from '../../linkedin/client.js';
import { isFetchFailure, isTimeout } from '../../linkedin/network-failure.js';
import { LIST_PAGES, READ_PAGES, STATISTICS } from '../../linkedin/scopes.js';
import { parseWholePost, postUrl } from '../../linkedin/urn.js';
import { advise } from '../advice.js';
import { daysAfter, daysBetween, isoDay, MAX_DAYS } from '../days.js';
import { describeError } from '../errors.js';
import { checkPeriod, checkStarted, EMBED_HINT, given, isoDate, nonEmpty, strictWithOrganization } from '../inputs.js';
import { mapParallel } from '../parallel.js';
import { Freshness, type StatisticsCache } from '../statistics-cache.js';
import type { Toolkit } from '../toolkit.js';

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
type Metric = OwnMetric | PageMetric;
type Counts = Partial<Record<Metric, number>>;
const DESCRIPTIONS: Partial<Record<Metric, string>> = {
  ...Object.fromEntries(Object.entries(METRICS).map(([name, [, description]]) => [name, description])),
  clicks: "Only of a Page's posts: clicks anywhere on them.",
};
const OWN_METRICS = Object.keys(METRICS) as OwnMetric[];
const METRICS_OF_PAGES = Object.keys(PAGE_METRICS) as PageMetric[];
const DEFAULT_METRICS: OwnMetric[] = ['impressions', 'membersReached', 'reactions', 'comments', 'reposts'];
/** For several posts, each of which takes the member's own a request for every number. */
const COMPARED_METRICS: OwnMetric[] = ['impressions', 'reactions', 'comments'];
const isOwn = (name: Metric): name is OwnMetric => Object.hasOwn(METRICS, name);
const isOfPages = (name: Metric): name is PageMetric => Object.hasOwn(PAGE_METRICS, name);
const isOfVideos = (name: Metric): name is VideoMetric => Object.hasOwn(PAGE_VIDEO_METRICS, name);
const VIDEO_METRICS = Object.keys(PAGE_VIDEO_METRICS) as VideoMetric[];

/** What LinkedIn counts for the member's own posts only in all or for a period; for a single post, neither its impressions by day. */
const NOT_BY_DAY = new Set<Metric>(['membersReached', 'linkClicks', 'followersGained', 'profileViews']);

/** What of the numbers of videos, which it counts only for single posts, it doesn't count for a period either. */
const ONLY_IN_ALL = new Set<Metric>(['videoViewers', 'videoSecondsWatched']);

/** LinkedIn counts how long videos were watched in milliseconds. */
const inSeconds = (name: Metric, count: number): number => (name === 'videoSecondsWatched' ? Math.round(count / 1000) : count);

const PARALLEL_REQUESTS = 4;

/** The most posts compared at once: with the default metrics, that is over half of what LinkedIn allows some apps in a day. */
const MAX_COMPARED = 20;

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
class Source {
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
interface Question {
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
async function addPageVideo(source: Source, postUrn: string, videos: VideoMetric[], findings: Findings, describe: (error: unknown) => string): Promise<unknown[]> {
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
async function ownStatistics(source: Source, { names, postUrn, period, daily }: Question, describe: (error: unknown) => string): Promise<Findings> {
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
async function pageStatistics(source: Source, organization: string, { names, postUrn, period, daily }: Question, videosOff: string | undefined, describe: (error: unknown) => string): Promise<Findings> {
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
async function compareOwn(source: Source, postUrns: string[], question: Omit<Question, 'postUrn' | 'daily'>, describe: (postUrn: string) => (error: unknown) => string): Promise<Compared[]> {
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
async function comparePage(
  source: Source,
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

/** Explains LinkedIn's refusal where its own message or the generic advice, which is to sign in again, wouldn't help. `page` says which one the posts are of, if any. */
function explainRefusal(error: unknown, postUrn: string | undefined, page: string | undefined, listsPages: boolean): unknown {
  if (!(error instanceof LinkedInApiError)) return error;
  const refused = (what: string) => `LinkedIn didn't give the statistics of ${what}: ${sentence(error.message)}`;
  if (page !== undefined) {
    if (error.status === 403) {
      return explained(
        error,
        `${refused(postUrn ?? page)} Only a Page's super admins get them: check your role on ${page}, and that it is the right one` +
          `${postUrn === undefined ? '' : ', which published this post'}. Signing in again won't help with that.`,
      );
    }
    if (error.status === 400 && postUrn?.startsWith('urn:li:ugcPost:')) {
      return explained(error, `${refused(postUrn)} It may have none of a Page's single posts whose URN is a ugcPost. Leave out post to get those of all the Page's posts.`);
    }
    return error;
  }
  if (postUrn !== undefined && /non-video post/i.test(error.message)) return explained(error, `${postUrn} has no video, so there is nothing to count.`);
  // The sign-in has the scope, so for one post it is about the post.
  if (postUrn === undefined || error.status !== 403) return error;
  return explained(
    error,
    `${refused(postUrn)} It has them only for the signed-in member's own posts, ` +
      `${listsPages ? "or with the Page as organization for a Page's" : "not a Page's or someone else's"}: check whose post it is. Signing in again won't help with that.`,
  );
}

/** The URN of a post by which LinkedIn has statistics of it. */
function statisticsUrn(post: string): string {
  const postUrn = parseWholePost(post, 'LinkedIn has no statistics of comments.');
  if (!postUrn.startsWith('urn:li:activity:')) return postUrn;
  throw new UserInputError(
    `LinkedIn has statistics only by a post's share or ugcPost URN, not by the activity URN that links copied from linkedin.com often contain (${postUrn}). ${EMBED_HINT}`,
  );
}

/** The arguments of the tool, as far as what is asked depends on them. */
interface Arguments {
  post?: string;
  posts?: string[];
  organization?: string;
  from?: string;
  to?: string;
  daily: boolean;
  metrics?: Metric[];
}

/** What the arguments ask for, once they are checked: of a Page if there is an `organization`, and to compare posts if there are `postUrns`. */
interface Asked {
  organization: string | undefined;
  postUrns: string[] | undefined;
  /** The last day that counts. */
  to: string | undefined;
  question: Question;
}

/** The days the numbers are of, of which `to` is no later than `today`. */
function checkedPeriod({ from, to: last, daily }: Arguments, today: string): { from?: string; to?: string } {
  checkPeriod({ from, to: last }, 'from', 'to');
  checkStarted(from, today);
  // Of days that are still to come, LinkedIn has no numbers, and might refuse to be asked.
  const to = last !== undefined && last > today ? today : last;
  if (daily) {
    if (from === undefined) throw new UserInputError('Numbers by day need the day to start from: pass from too.');
    const days = daysBetween(from, to ?? today);
    if (days > MAX_DAYS) throw new UserInputError(`That is ${days} days; one call gives the numbers of ${MAX_DAYS} at most. Make several, or leave out daily for the sums.`);
  }
  return { from, to };
}

/** The post the numbers are of, or those to compare; neither for all posts together. */
function checkedPosts(args: Arguments): { postUrn: string | undefined; postUrns: string[] | undefined } {
  const post = given(args.post);
  const postUrn = post === undefined ? undefined : statisticsUrn(post);
  const postUrns = args.posts && [...new Set(args.posts.map(statisticsUrn))];
  if (postUrns !== undefined) {
    if (postUrn !== undefined) throw new UserInputError('Pass either post or posts, not both.');
    if (postUrns.length === 1) throw new UserInputError(`These are all the same post, ${postUrns[0]}. Pass it as post, or others to compare it with.`);
    if (args.daily) throw new UserInputError('Posts are compared by their sums. Leave out daily, or ask for the days of one post at a time.');
  }
  return { postUrn, postUrns };
}

/** How the member's own posts did, and those of Pages, which need the Community Management API. */
export function registerStatisticsTools({ mode, statistics, statisticsCache, listsPages, readsPages, history, now, settingName, pageUrn, describePage, tool }: Toolkit): void {
  if (!statistics && !listsPages) return;

  const pageVideos = listsPages && readsPages;
  // Those that both have come once in the schemas made of them.
  const names: Metric[] = [...(statistics ? OWN_METRICS : []), ...(listsPages ? METRICS_OF_PAGES : []), ...(pageVideos ? VIDEO_METRICS : [])];
  const videosOff = pageVideos ? undefined : `The numbers of the videos of a Page need ${settingName(READ_PAGES)} turned on for this connector.`;
  const counts = (describe: boolean) =>
    Object.fromEntries(
      names.map((name) => {
        const count = z.number().optional();
        const description = describe ? DESCRIPTIONS[name] : undefined;
        return [name, description === undefined ? count : count.describe(description)];
      }),
    ) as Record<Metric, z.ZodOptional<z.ZodNumber>>;

  const organization = z.string().optional().describe(
    `${statistics ? "The posts of this LinkedIn Page instead of the user's own" : 'The LinkedIn Page'}: its organization ID, urn:li:organization:<ID> or the address of its admin view, which linkedin_list_pages finds. The user must be its super admin.`,
  );
  const shape = {
    post: z.string().optional().describe(
      `The post: its URN (urn:li:share:… or urn:li:ugcPost:…)${history ? ', which linkedin_list_posts has' : ' as linkedin_create_post returned it'}, or its embed code. Leave it out for all posts together.`,
    ),
    posts: z.array(z.string()).min(2).max(MAX_COMPARED).optional().describe(
      `Instead of post: 2 to ${MAX_COMPARED} posts to compare, given like it. One call for all of them; don't make one for each.`,
    ),
    from: isoDate.optional().describe('Count only from this date on (YYYY-MM-DD). Defaults to the beginning.'),
    to: isoDate.optional().describe('Count only up to this date, included (YYYY-MM-DD). Defaults to today.'),
    daily: z.boolean().default(false).describe(`Also give the numbers of each day, to show a trend. Needs from, at most ${MAX_DAYS} days before to.`),
    metrics: z.array(z.enum(names)).min(1).optional().describe(
      `What to count. Defaults to ${DEFAULT_METRICS.join(', ')}${listsPages ? ', and clicks for a Page' : ''}${statistics ? `; to compare the user's own posts, to ${COMPARED_METRICS.join(', ')}. Those of videos are of single posts${pageVideos ? '' : " of the user's own"}` : pageVideos ? '; those of videos only for single posts' : ''}.`,
    ),
    refresh: z.boolean().default(false).describe('Ask LinkedIn again for numbers it gave in the past hour. Only when the user wants the very latest.'),
  };
  const missing = z.array(z.object({ metrics: z.array(z.string()), reason: z.string() })).optional();
  // Strict: with a mistyped argument dropped, the numbers would be of all posts, or of another period.
  const pagesOff = `Statistics of a Page's posts need ${settingName(LIST_PAGES)} turned on for this connector (Community Management API).`;
  const inputSchema = strictWithOrganization(shape, organization, listsPages ? undefined : pagesOff);

  /** Checks the arguments, before LinkedIn is asked anything. */
  const ask = (args: Arguments): Asked => {
    const { from, to } = checkedPeriod(args, isoDay(now()));
    const page = given(args.organization);
    const organization = page === undefined ? undefined : pageUrn(page);
    const { postUrn, postUrns } = checkedPosts(args);
    if (organization === undefined && !statistics) {
      throw new UserInputError(`Statistics of your own posts need ${settingName(STATISTICS)} turned on for this connector (Community Management API). Pass "organization" for those of a Page.`);
    }
    if (organization !== undefined && (postUrn ?? postUrns) !== undefined && (args.daily || from !== undefined || to !== undefined)) {
      throw new UserInputError(`LinkedIn counts a single post of a Page only in all. Leave out from, to and daily, or leave out ${postUrns ? 'posts' : 'post'} for all of the Page's posts.`);
    }
    const own = postUrns ? COMPARED_METRICS : DEFAULT_METRICS;
    const names = [...new Set<Metric>(args.metrics ?? (organization === undefined ? own : METRICS_OF_PAGES))];
    // LinkedIn's periods don't include their last day.
    return { organization, postUrns, to, question: { names, postUrn, period: { from, until: to && daysAfter(to, 1) }, daily: args.daily } };
  };

  tool(
    'linkedin_get_post_statistics',
    {
      title: 'Get statistics of your LinkedIn posts',
      description:
        (statistics
          ? "Says how one of the signed-in member's own posts did, or all of them together: impressions, members reached, reactions, comments and reposts, or other metrics; in all, in a period or by day. " +
            `LinkedIn has these only for the member's own posts${listsPages ? ' and those of Pages they are super admin of' : ", not a Page's or anyone else's"}. ` +
            'Each metric of each post is a request of its own, of which LinkedIn allows some apps only 100 a day: ask only for the metrics that matter. To compare posts, pass them all as posts.'
          : 'Says how the posts of a LinkedIn Page did that the signed-in member is super admin of, one, several to compare or all of them together: impressions, members reached, reactions, comments, reposts and clicks; in all, in a period or by day.') +
        (listsPages ? " For a Page, one request gets them all, LinkedIn counts the past 12 months only, and a single post's only in all." : '') +
        (pageVideos ? ' The number of plays, viewers and seconds watched of a video takes a request each.' : ''),
      inputSchema,
      outputSchema: z.object({
        postUrn: z.string().optional(),
        url: z.string().optional(),
        organization: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        statistics: z
          .object(counts(true))
          .optional()
          .describe("Of the post, or of all together; not when posts are compared. LinkedIn's numbers lag behind, and can differ a little from what linkedin.com shows."),
        days: z.array(z.looseObject({ date: z.string() })).optional().describe(
          'With daily, the numbers of each day, named as in statistics, which has their sums. Days LinkedIn gave none for are missing.',
        ),
        posts: z
          .array(z.object({ postUrn: z.string(), url: z.string(), statistics: z.record(z.string(), z.number().optional()), missing }))
          .optional()
          .describe('The numbers of each post to compare, in the order they were given.'),
        missing: advise(missing.describe('Metrics there are no numbers of, and why.'), 'There are no numbers of these. Tell the user why; if it is worth trying again, ask for these only.'),
        countedAt: z.string().optional().describe('When LinkedIn gave the oldest of these numbers, if not just now.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      const { organization, postUrns, to, question } = ask(args);
      const { names, postUrn, period: { from }, daily } = question;
      // First, as signing in again for either gives both.
      if (organization !== undefined && pageVideos && names.some(isOfVideos)) await connect(READ_PAGES);
      const { client, session } = await connect(organization === undefined ? STATISTICS : LIST_PAGES);
      const source = new Source(client, session, statisticsCache, new Freshness(args.refresh));
      const explain = (error: unknown, urn = postUrn) => explainRefusal(error, urn, organization && describePage(organization), listsPages);
      const describe = (urn?: string) => (error: unknown) => describeError(explain(error, urn), mode);
      if (postUrns !== undefined) {
        const compared = await (
          organization === undefined ? compareOwn(source, postUrns, question, describe) : comparePage(source, organization, postUrns, names, videosOff, describe)
        ).catch((error: unknown) => {
          throw explain(error, postUrns[0]);
        });
        const posts = compared.map(({ postUrn, findings }) => ({ postUrn, url: postUrl(postUrn), statistics: findings.statistics, missing: findings.missing }));
        return { organization, from, to, posts, countedAt: source.freshness.countedAt };
      }
      const findings = await (
        organization === undefined ? ownStatistics(source, question, describe()) : pageStatistics(source, organization, question, videosOff, describe())
      ).catch((error: unknown) => {
        throw explain(error);
      });
      return {
        postUrn,
        url: postUrn && postUrl(postUrn),
        organization,
        from,
        to,
        statistics: findings.statistics,
        days: daily ? findings.days : undefined,
        missing: findings.missing,
        countedAt: source.freshness.countedAt,
      };
    },
  );
}
