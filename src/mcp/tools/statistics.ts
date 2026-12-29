import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import type { LinkedInClient, PageStatistics, Period, PostMetric } from '../../linkedin/client.js';
import { isFetchFailure, isTimeout } from '../../linkedin/network-failure.js';
import { LIST_PAGES, STATISTICS } from '../../linkedin/scopes.js';
import { organizationUrn, parseWholePost, postUrl } from '../../linkedin/urn.js';
import { describeError } from '../errors.js';
import { checkPeriod, EMBED_HINT, given, isoDate, nonEmpty } from '../inputs.js';
import { mapParallel } from '../parallel.js';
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

type OwnMetric = keyof typeof METRICS;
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
const isOwn = (name: Metric): name is OwnMetric => Object.hasOwn(METRICS, name);
const isOfPages = (name: Metric): name is PageMetric => Object.hasOwn(PAGE_METRICS, name);

/** What LinkedIn counts for the member's own posts only in all or for a period; for a single post, neither its impressions by day. */
const NOT_BY_DAY = new Set<Metric>(['membersReached', 'linkClicks', 'followersGained', 'profileViews']);

/** The most days in one answer: more would be thousands of tokens for Claude to read. */
const MAX_DAYS = 92;
const DAY_MS = 24 * 60 * 60 * 1000;

const PARALLEL_REQUESTS = 4;

const isoDay = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The day after `day`, both as YYYY-MM-DD: the tool's periods include their last day, LinkedIn's don't. */
const dayAfter = (day: string): string => isoDay(Date.parse(day) + DAY_MS);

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

/** How the member's own posts did, each metric with a request of its own: one that fails doesn't take the others with it. */
async function ownStatistics(client: LinkedInClient, { names, postUrn, period, daily }: Question, describe: (error: unknown) => string): Promise<Findings> {
  const findings = new Findings();
  const own = countable(names, isOwn, "LinkedIn counts this only for a Page's posts. linkClicks has the clicks on links in the user's own.", findings);
  const byDay = (name: Metric): name is OwnMetric => !daily || !(NOT_BY_DAY.has(name) || (name === 'impressions' && postUrn !== undefined));
  const asked = countable(own, byDay, `LinkedIn doesn't count this by day${postUrn === undefined ? '' : ' for a single post'}. Leave out daily to get it for the whole period.`, findings);
  /** Once LinkedIn's limit is reached, the other requests would only be refused too. */
  let limit: unknown;
  const failures: Array<{ name: OwnMetric; error: unknown }> = [];
  await mapParallel(asked, PARALLEL_REQUESTS, async (name) => {
    try {
      if (limit !== undefined) throw limit;
      const [metric] = METRICS[name];
      if (daily) {
        for (const { day, count } of await client.getDailyPostStatistic(metric, postUrn, period)) {
          findings.add(name, count);
          findings.addDay(day, name, count);
        }
      } else {
        const count = await client.getPostStatistic(metric, postUrn, period);
        if (count !== undefined) findings.add(name, count);
      }
    } catch (error) {
      if (!concernsOne(error)) throw error;
      if (error instanceof LinkedInApiError && error.status === 429) limit = error;
      failures.push({ name, error });
    }
  });
  if (failures.length === asked.length) throw failures[0]!.error;
  // In the order they were asked for, not the one they failed in.
  for (const { name, error } of failures.sort((a, b) => asked.indexOf(a.name) - asked.indexOf(b.name))) findings.lacks([name], describe(error));
  return findings;
}

/** How a Page's posts did. */
async function pageStatistics(client: LinkedInClient, organization: string, { names, postUrn, period, daily }: Question): Promise<Findings> {
  const findings = new Findings();
  const asked = countable(names, isOfPages, "LinkedIn doesn't count this for a Page's posts.", findings);
  // Numbers by day are always of a period.
  const inPeriod = period.from !== undefined || period.until !== undefined;
  const answers = await client.getPageStatistics(organization, { postUrn, ...(inPeriod && { period }) });
  if (inPeriod && !daily) {
    findings.lacks(
      asked.filter((name) => name === 'membersReached'),
      'LinkedIn counts the members reached in a period only by day, and adding the days up would count people more than once. daily has each day\'s, and without from and to it is counted for the past 12 months.',
    );
  }
  for (const { day, counts } of answers) {
    for (const name of asked) {
      const count = counts[PAGE_METRICS[name]];
      if (count === undefined) continue;
      if (day !== undefined) findings.addDay(day, name, count);
      if (!inPeriod || name !== 'membersReached') findings.add(name, count);
    }
  }
  // LinkedIn leaves out a post that nobody has seen.
  if (postUrn !== undefined && answers.length === 0) for (const name of asked) findings.add(name, 0);
  return findings;
}

/** Explains LinkedIn's refusal where its own message or the generic advice, which is to sign in again, wouldn't help. */
function explainRefusal(error: unknown, postUrn: string | undefined, organization: string | undefined, listsPages: boolean): unknown {
  if (!(error instanceof LinkedInApiError)) return error;
  const refused = (what: string) => `LinkedIn didn't give the statistics of ${what}: ${sentence(error.message)}`;
  if (organization !== undefined) {
    if (error.status === 403) {
      return explained(
        error,
        `${refused(postUrn ?? `the Page ${organization}`)} Only a Page's super admins get them: check your role on the Page ${organization}, and that it is the right one` +
          `${postUrn === undefined ? '' : ', which published this post'}. Signing in again won't help with that.`,
      );
    }
    if (error.status === 400 && postUrn?.startsWith('urn:li:ugcPost:')) {
      return explained(error, `${refused(postUrn)} It may have none of a Page's single posts whose URN is a ugcPost. Leave out post to get those of all the Page's posts.`);
    }
    return error;
  }
  // The sign-in has the scope, so for one post it is about the post.
  if (postUrn === undefined || error.status !== 403) return error;
  return explained(
    error,
    `${refused(postUrn)} It has them only for the signed-in member's own posts, ` +
      `${listsPages ? "or with the Page as organization for a Page's" : "not a Page's or someone else's"}: check whose post it is. Signing in again won't help with that.`,
  );
}

/** How the member's own posts did, and those of Pages, which need the Community Management API. */
export function registerStatisticsTools({ mode, statistics, listsPages, history, now, settingName, tool }: Toolkit): void {
  if (!statistics && !listsPages) return;

  // Those that both have come once in the schemas made of them.
  const names: Metric[] = [...(statistics ? OWN_METRICS : []), ...(listsPages ? METRICS_OF_PAGES : [])];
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
    from: isoDate.optional().describe('Count only from this date on (YYYY-MM-DD). Defaults to the beginning.'),
    to: isoDate.optional().describe('Count only up to this date, included (YYYY-MM-DD). Defaults to today.'),
    daily: z.boolean().default(false).describe(`Also give the numbers of each day, to show a trend. Needs from, at most ${MAX_DAYS} days before to.`),
    metrics: z.array(z.enum(names)).min(1).optional().describe(`What to count. Defaults to ${DEFAULT_METRICS.join(', ')}${listsPages ? ', and clicks for a Page' : ''}.`),
  };
  // Strict: with a mistyped argument dropped, the numbers would be of all posts, or of another period.
  const inputSchema = (listsPages
    ? z.strictObject({ ...shape, organization })
    : z.strictObject(shape, {
        error: (issue) =>
          issue.code === 'unrecognized_keys' && issue.keys.includes('organization')
            ? `Statistics of a Page's posts need ${settingName(LIST_PAGES)} turned on for this connector (Community Management API).`
            : undefined,
      })) as unknown as z.ZodObject<typeof shape & { organization: typeof organization }>;

  tool(
    'linkedin_get_post_statistics',
    {
      title: 'Get statistics of your LinkedIn posts',
      description:
        (statistics
          ? "Says how one of the signed-in member's own posts did, or all of them together: impressions, members reached, reactions, comments and reposts, or other metrics; in all, in a period or by day. " +
            `LinkedIn has these only for the member's own posts${listsPages ? ' and those of Pages they are super admin of' : ", not a Page's or anyone else's"}. ` +
            'Each metric is a request of its own, of which LinkedIn allows some apps only 100 a day: to compare posts, ask only for the metrics that matter.'
          : 'Says how the posts of a LinkedIn Page did that the signed-in member is super admin of, one or all of them together: impressions, members reached, reactions, comments, reposts and clicks; in all, in a period or by day.') +
        (listsPages ? " For a Page, one request gets them all, LinkedIn counts the past 12 months only, and a single post's only in all." : ''),
      inputSchema,
      outputSchema: z.object({
        postUrn: z.string().optional(),
        url: z.string().optional(),
        organization: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        statistics: z
          .object(counts(true))
          .describe("Without those LinkedIn gave no number for. LinkedIn calls them best effort: they lag behind, and can differ a little from what linkedin.com shows."),
        days: z.array(z.object({ date: z.string(), ...counts(false) })).optional().describe(
          'With daily, the numbers of each day, of which statistics has the sums. Days LinkedIn gave none for are missing.',
        ),
        missing: z.array(z.object({ metrics: z.array(z.string()), reason: z.string() })).optional().describe(
          "Metrics there are no numbers of, and why. Tell the user; if it is worth trying again, ask for these only.",
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      const { from, to, daily } = args;
      checkPeriod(args, 'from', 'to');
      if (daily) {
        if (from === undefined) throw new UserInputError('Numbers by day need the day to start from: pass from too.');
        const days = (Date.parse(to ?? isoDay(now())) - Date.parse(from)) / DAY_MS + 1;
        if (days > MAX_DAYS) throw new UserInputError(`That is ${days} days; one call gives the numbers of ${MAX_DAYS} at most. Make several, or leave out daily for the sums.`);
      }
      const [post, page] = [args.post, args.organization].map(given);
      const organization = page === undefined ? undefined : organizationUrn(page);
      const postUrn = post === undefined ? undefined : parseWholePost(post, 'LinkedIn has no statistics of comments.');
      if (postUrn?.startsWith('urn:li:activity:')) {
        throw new UserInputError(
          `LinkedIn has statistics only by a post's share or ugcPost URN, not by the activity URN that links copied from linkedin.com often contain (${postUrn}). ${EMBED_HINT}`,
        );
      }
      if (organization === undefined && !statistics) {
        throw new UserInputError(`Statistics of your own posts need ${settingName(STATISTICS)} turned on for this connector (Community Management API). Pass "organization" for those of a Page.`);
      }
      if (organization !== undefined && postUrn !== undefined && (daily || from !== undefined || to !== undefined)) {
        throw new UserInputError("LinkedIn counts a single post of a Page only in all. Leave out from, to and daily, or leave out post for all of the Page's posts.");
      }
      const names = [...new Set<Metric>(args.metrics ?? (organization === undefined ? DEFAULT_METRICS : METRICS_OF_PAGES))];
      const question: Question = { names, postUrn, period: { from, until: to && dayAfter(to) }, daily };
      const { client } = await connect(organization === undefined ? STATISTICS : LIST_PAGES);
      const explain = (error: unknown) => explainRefusal(error, postUrn, organization, listsPages);
      const findings = await (
        organization === undefined
          ? ownStatistics(client, question, (error) => describeError(explain(error), mode))
          : pageStatistics(client, organization, question)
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
      };
    },
  );
}
