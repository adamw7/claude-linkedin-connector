import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import { LIST_PAGES, READ_PAGES, STATISTICS } from '../../linkedin/scopes.js';
import { parseWholePost, postUrl } from '../../linkedin/urn.js';
import { advise } from '../advice.js';
import { daysAfter, daysBetween, isoDay, MAX_DAYS } from '../days.js';
import { describeError } from '../errors.js';
import { checkPeriod, checkStarted, EMBED_HINT, given, isoDate, strictWithOrganization } from '../inputs.js';
import {
  compareOwn,
  comparePage,
  isOfVideos,
  type Metric,
  METRIC_DESCRIPTIONS,
  METRICS_OF_PAGES,
  OWN_METRICS,
  ownStatistics,
  pageStatistics,
  type Question,
  StatisticsSource,
  VIDEO_METRICS,
} from '../post-statistics.js';
import { Freshness } from '../statistics-cache.js';
import type { Toolkit } from '../toolkit.js';

/** What is counted when that isn't said. */
const DEFAULT_METRICS: Metric[] = ['impressions', 'membersReached', 'reactions', 'comments', 'reposts'];
/** For several posts, each of which takes the member's own a request for every number. */
const COMPARED_METRICS: Metric[] = ['impressions', 'reactions', 'comments'];

/** The most posts compared at once: with the default metrics, that is over half of what LinkedIn allows some apps in a day. */
const MAX_COMPARED = 20;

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
        const description = describe ? METRIC_DESCRIPTIONS[name] : undefined;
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
      const source = new StatisticsSource(client, session, statisticsCache, new Freshness(args.refresh));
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
