import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import { LIST_PAGES } from '../../linkedin/scopes.js';
import { daysAfter, daysBetween, isoDay, MAX_DAYS } from '../days.js';
import { checkPeriod, isoDate } from '../inputs.js';
import { Freshness } from '../statistics-cache.js';
import type { Toolkit } from '../toolkit.js';

/** How many days LinkedIn takes to count new followers. */
const DAYS_BEHIND = 2;
/** How many days before the last one new followers are counted from, when that isn't said. */
const DEFAULT_DAYS = 30;

/** The first day LinkedIn still has the new followers of on `today`: the same one a year ago. */
const yearBefore = (today: string): string => isoDay(Date.UTC(Number(today.slice(0, 4)) - 1, Number(today.slice(5, 7)) - 1, Number(today.slice(8))));

/** How many follow the member's Pages, which needs the Community Management API. */
export function registerFollowerTools({ listsPages, statisticsCache, now, pageUrn, describePage, tool }: Toolkit): void {
  if (!listsPages) return;

  const gained = { organic: z.number(), paid: z.number().describe('Through ads.') };

  tool(
    'linkedin_get_page_followers',
    {
      title: "Get the number of a LinkedIn Page's followers",
      description:
        'Says how many follow a LinkedIn Page the signed-in member is super admin of, and how many new followers it got in a period, or on each day of it. ' +
        `LinkedIn doesn't tell who they are. It counts new ones for the past 12 months, up to ${DAYS_BEHIND} days ago.`,
      // Strict: with a mistyped day dropped, the numbers would be of another period.
      inputSchema: z.strictObject({
        organization: z.string().describe('The Page: its organization ID, urn:li:organization:<ID> or the address of its admin view, which linkedin_list_pages finds.'),
        from: isoDate.optional().describe(`Count new followers from this date on (YYYY-MM-DD). Defaults to ${DEFAULT_DAYS} days before the last one.`),
        to: isoDate.optional().describe('Count them up to this date, included (YYYY-MM-DD). Defaults to the last one LinkedIn has.'),
        daily: z.boolean().default(false).describe(`Also give the numbers of each day, to show a trend: of ${MAX_DAYS} at most.`),
      }),
      outputSchema: z.object({
        organization: z.string(),
        followers: z.number().optional().describe('How many follow the Page now.'),
        from: z.string().describe('The first day new followers were counted of, and to the last: LinkedIn may not have all that were asked for.'),
        to: z.string(),
        gained: z.object(gained).describe('New followers in that period.'),
        days: z.array(z.object({ date: z.string(), ...gained })).optional().describe('With daily, those of each day.'),
        countedAt: z.string().optional().describe('When LinkedIn gave the oldest of these numbers, if that was earlier in the past hour.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      checkPeriod(args, 'from', 'to');
      const organization = pageUrn(args.organization);
      const today = isoDay(now());
      const [first, last] = [yearBefore(today), daysAfter(today, -DAYS_BEHIND)];
      if ((args.from ?? '') > last) throw new UserInputError(`LinkedIn has the new followers of a Page up to ${DAYS_BEHIND} days ago, ${last}. Pass an earlier day as from.`);
      if ((args.to ?? first) < first) throw new UserInputError(`LinkedIn has the new followers of a Page for the past 12 months, from ${first} on. Pass a later day as to.`);
      const earlier = (a: string, b: string) => (a < b ? a : b);
      const to = earlier(args.to ?? last, last);
      const asked = args.from ?? daysAfter(to, -DEFAULT_DAYS);
      const from = asked < first ? first : asked;
      const count = daysBetween(from, to);
      if (args.daily && count > MAX_DAYS) throw new UserInputError(`That is ${count} days; one call gives the numbers of ${MAX_DAYS} at most. Make several, or leave out daily for the sums.`);

      const { client, session } = await connect(LIST_PAGES);
      const freshness = new Freshness(false);
      const ask = <T>(question: string[], load: () => Promise<T>) => statisticsCache.of(session, [...question, organization], freshness, load);
      const [followers, days] = await Promise.all([
        ask(['followers'], () => client.getFollowerCount(organization)),
        ask(['gains', from, to], () => client.getFollowerGains(organization, { from, until: daysAfter(to, 1) })),
      ]).catch((error: unknown) => {
        if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
        throw explained(
          error,
          `LinkedIn didn't give the followers of ${describePage(organization)}: ${sentence(error.message)} Only a Page's super admins get them: ` +
            "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
        );
      });
      const sum = (kind: 'organic' | 'paid') => days.reduce((total, day) => total + day[kind], 0);
      return {
        organization,
        followers,
        from,
        to,
        gained: { organic: sum('organic'), paid: sum('paid') },
        days: args.daily ? days.map(({ day, ...counts }) => ({ date: day, ...counts })).sort((a, b) => a.date.localeCompare(b.date)) : undefined,
        countedAt: freshness.countedAt,
      };
    },
  );
}
