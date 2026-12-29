import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import type { PostMetric } from '../../linkedin/client.js';
import { STATISTICS } from '../../linkedin/scopes.js';
import { parseWholePost, postUrl } from '../../linkedin/urn.js';
import { checkPeriod, EMBED_HINT, given, isoDate } from '../inputs.js';
import { mapParallel } from '../parallel.js';
import type { Toolkit } from '../toolkit.js';

/** What LinkedIn counts, by the name the tool gives it, with what the user would call it. */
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
type Metric = keyof typeof METRICS;
const NAMES = Object.keys(METRICS) as Metric[];
const DEFAULT_METRICS: Metric[] = ['impressions', 'membersReached', 'reactions', 'comments', 'reposts'];

const PARALLEL_REQUESTS = 4;

/** The day after `day`, both as YYYY-MM-DD: the tool's periods include their last day, LinkedIn's don't. */
function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/** How the member's own posts did, which needs the Community Management API. */
export function registerStatisticsTools({ statistics, history, tool }: Toolkit): void {
  if (!statistics) return;

  tool(
    'linkedin_get_post_statistics',
    {
      title: 'Get statistics of your LinkedIn posts',
      description:
        "Says how one of the signed-in member's own posts did, or all of them together: impressions, members reached, reactions, comments and reposts, or other metrics. " +
        "LinkedIn has these only for the member's own posts, not a Page's or anyone else's. " +
        'Each metric is a request of its own, of which LinkedIn allows some apps only 100 a day: to compare posts, ask only for the metrics that matter.',
      // Strict: with a mistyped argument dropped, the numbers would be of all posts, or of another period.
      inputSchema: z.strictObject({
        post: z.string().optional().describe(
          `The post: its URN (urn:li:share:… or urn:li:ugcPost:…)${history ? ', which linkedin_list_posts has' : ' as linkedin_create_post returned it'}, or its embed code. Leave it out for all posts together.`,
        ),
        from: isoDate.optional().describe('Count only from this date on (YYYY-MM-DD). Defaults to the beginning.'),
        to: isoDate.optional().describe('Count only up to this date, included (YYYY-MM-DD). Defaults to today.'),
        metrics: z.array(z.enum(NAMES)).min(1).default(DEFAULT_METRICS).describe('What to count.'),
      }),
      outputSchema: z.object({
        postUrn: z.string().optional(),
        url: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        statistics: z
          .object(
            Object.fromEntries(
              NAMES.map((name) => {
                const count = z.number().optional();
                return [name, METRICS[name][1] === undefined ? count : count.describe(METRICS[name][1])];
              }),
            ) as Record<Metric, z.ZodOptional<z.ZodNumber>>,
          )
          .describe("Without those LinkedIn gave no number for. LinkedIn calls them best effort: they lag behind, and can differ a little from what linkedin.com shows."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      checkPeriod(args, 'from', 'to');
      const post = given(args.post);
      const postUrn = post === undefined ? undefined : parseWholePost(post, 'LinkedIn has no statistics of comments.');
      if (postUrn?.startsWith('urn:li:activity:')) {
        throw new UserInputError(
          `LinkedIn has statistics only by a post's share or ugcPost URN, not by the activity URN that links copied from linkedin.com often contain (${postUrn}). ${EMBED_HINT}`,
        );
      }
      const { client } = await connect(STATISTICS);
      const period = { from: args.from, until: args.to && dayAfter(args.to) };
      try {
        const counts = await mapParallel([...new Set(args.metrics)], PARALLEL_REQUESTS, async (name) => [name, await client.getPostStatistic(METRICS[name][0], postUrn, period)] as const);
        return { postUrn, url: postUrn && postUrl(postUrn), from: args.from, to: args.to, statistics: Object.fromEntries(counts) as Partial<Record<Metric, number>> };
      } catch (error) {
        // The sign-in has the scope, so for one post it is about the post.
        if (postUrn === undefined || !(error instanceof LinkedInApiError) || error.status !== 403) throw error;
        throw explained(
          error,
          `LinkedIn didn't give the statistics of ${postUrn}: ${sentence(error.message)} It has them only for the signed-in member's own posts, ` +
            "not a Page's or someone else's: check whose post it is. Signing in again won't help with that.",
        );
      }
    },
  );
}
