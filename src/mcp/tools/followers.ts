import { z } from 'zod';
import { explained, LinkedInApiError, sentence, UserInputError } from '../../errors.js';
import { AUDIENCE_KINDS, type AudienceGroup, type AudienceKind, type LinkedInClient } from '../../linkedin/client.js';
import { LIST_PAGES, PROFILE_STATISTICS } from '../../linkedin/scopes.js';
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

/** Of each kind of group; the rest is mostly many small ones. */
const LARGEST = 10;

/** What LinkedIn calls the seniorities, by their numbers: https://learn.microsoft.com/linkedin/shared/references/reference-tables/seniority-codes */
const SENIORITIES = ['Unpaid', 'Training', 'Entry-level', 'Senior', 'Manager', 'Director', 'Vice President (VP)', 'Chief X Officer (CxO)', 'Partner', 'Owner'];

/** "SIZE_2_TO_10" in words. */
const companySize = (id: string): string => {
  const size = id.replace(/^SIZE_/, '').replaceAll('_', ' ').toLowerCase();
  return `${size} ${size === '1' ? 'employee' : 'employees'}`;
};

const numberOf = (urn: string): string => urn.slice(urn.lastIndexOf(':') + 1);

/** What groups of followers are called. LinkedIn may not tell an app, which then only has their URNs. */
async function namesOf(client: LinkedInClient, kind: AudienceKind, groups: AudienceGroup[]): Promise<(id: string) => string | undefined> {
  if (kind === 'companySize') return companySize;
  if (kind === 'seniority') return (id) => SENIORITIES[Number(numberOf(id)) - 1];
  if (groups.length === 0) return () => undefined;
  const names = await client.getNames(kind === 'function' ? 'functions' : kind === 'industry' ? 'industries' : 'geo', groups.map(({ id }) => numberOf(id))).catch((error: unknown): Record<string, string | undefined> => {
    if (error instanceof LinkedInApiError) return {};
    throw error;
  });
  return (id) => names[numberOf(id)];
}

const daily = z.boolean().default(false).describe(`Also give the numbers of each day, to show a trend: of ${MAX_DAYS} at most.`);
const countedAt = z.string().optional().describe('When LinkedIn gave the oldest of these numbers, if that was earlier in the past hour.');
const byDay = <T extends { day: string }>(days: T[]) => days.map(({ day, ...counts }) => ({ date: day, ...counts })).sort((a, b) => a.date.localeCompare(b.date));

/** How many follow the member, or their Pages, and look at those, which needs the Community Management API. */
export function registerFollowerTools(toolkit: Toolkit): void {
  if (toolkit.profileStatistics) registerOwnFollowers(toolkit);
  if (toolkit.listsPages) registerPageAudience(toolkit);
}

function registerOwnFollowers({ statisticsCache, now, tool }: Toolkit): void {
  tool(
    'linkedin_get_followers',
    {
      title: 'Get the number of your LinkedIn followers',
      description:
        "Says how many people follow the signed-in member's own profile, not a Page of theirs, and how many new followers it got in a period, or on each day of it. LinkedIn doesn't tell who they are.",
      // Strict: with a mistyped day dropped, the numbers would be of another period.
      inputSchema: z.strictObject({
        from: isoDate.optional().describe(`Count new followers from this date on (YYYY-MM-DD). Defaults to ${DEFAULT_DAYS} days before the last one.`),
        to: isoDate.optional().describe(`Count them up to this date, included (YYYY-MM-DD), ${MAX_DAYS} days at most. Defaults to today.`),
        daily: z.boolean().default(false).describe('Also give the numbers of each day, to show a trend.'),
      }),
      outputSchema: z.object({
        followers: z.number().optional().describe('How many follow them now.'),
        from: z.string(),
        to: z.string(),
        gained: z.number().describe('New followers in that period, as far as LinkedIn has counted: the last days may be missing.'),
        days: z.array(z.object({ date: z.string(), gained: z.number() })).optional().describe('With daily, those of each day. Days LinkedIn gave no number for are missing.'),
        countedAt,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      checkPeriod(args, 'from', 'to');
      const today = isoDay(now());
      const to = args.to !== undefined && args.to < today ? args.to : today;
      const from = args.from ?? daysAfter(to, -DEFAULT_DAYS);
      if (from > to) throw new UserInputError(`${from} is still to come. Pass an earlier day as from.`);
      const count = daysBetween(from, to);
      // Also for the sum, which LinkedIn doesn't give: it takes the numbers of each day, and all of them.
      if (count > MAX_DAYS) throw new UserInputError(`That is ${count} days; one call counts the new followers of ${MAX_DAYS} at most. Make several, and add them up.`);

      const { client, session } = await connect(PROFILE_STATISTICS);
      const freshness = new Freshness(false);
      const ask = <T>(question: string[], load: () => Promise<T>) => statisticsCache.of(session, ['own', ...question], freshness, load);
      const [followers, days] = await Promise.all([
        ask(['followers'], () => client.getOwnFollowerCount()),
        // LinkedIn counts until now unless it is told a day, which it might refuse if that is still to come.
        ask(['gains', from, to], () => client.getOwnFollowerGains({ from, until: to < today ? daysAfter(to, 1) : undefined })),
      ]);
      return {
        followers,
        from,
        to,
        gained: days.reduce((sum, day) => sum + day.count, 0),
        days: args.daily ? byDay(days.map(({ day, count: gained }) => ({ day, gained }))) : undefined,
        countedAt: freshness.countedAt,
      };
    },
  );
}

function registerPageAudience({ statisticsCache, now, pageUrn, describePage, tool }: Toolkit): void {
  const page = z.string().describe('The Page: its organization ID, urn:li:organization:<ID> or the address of its admin view, which linkedin_list_pages finds.');
  const tooManyDays = (count: number) => new UserInputError(`That is ${count} days; one call gives the numbers of ${MAX_DAYS} at most. Make several, or leave out daily for the sums.`);
  /** Explains why LinkedIn gave nothing of a Page, `what`, to someone who isn't its super admin. */
  const refusal = (what: string, organization: string) => (error: unknown) => {
    if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
    throw explained(
      error,
      `LinkedIn didn't give the ${what} of ${describePage(organization)}: ${sentence(error.message)} Only a Page's super admins get them: ` +
        "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
    );
  };

  const gained = { organic: z.number(), paid: z.number().describe('Through ads.') };

  tool(
    'linkedin_get_page_followers',
    {
      title: "Get the number of a LinkedIn Page's followers",
      description:
        'Says how many follow a LinkedIn Page the signed-in member is super admin of, and how many new followers it got in a period, or on each day of it. ' +
        `LinkedIn doesn't tell who they are, but with audience, what they do and where. It counts new ones for the past 12 months, up to ${DAYS_BEHIND} days ago.`,
      // Strict: with a mistyped day dropped, the numbers would be of another period.
      inputSchema: z.strictObject({
        organization: page,
        from: isoDate.optional().describe(`Count new followers from this date on (YYYY-MM-DD). Defaults to ${DEFAULT_DAYS} days before the last one.`),
        to: isoDate.optional().describe('Count them up to this date, included (YYYY-MM-DD). Defaults to the last one LinkedIn has.'),
        daily,
        audience: z.array(z.enum(AUDIENCE_KINDS)).min(1).optional().describe(`Also say what the followers there are now have in common, by these: the ${LARGEST} largest groups of each.`),
      }),
      outputSchema: z.object({
        organization: z.string(),
        followers: z.number().optional().describe('How many follow the Page now.'),
        from: z.string().describe('The first day new followers were counted of, and to the last: LinkedIn may not have all that were asked for.'),
        to: z.string(),
        gained: z.object(gained).describe('New followers in that period.'),
        days: z.array(z.object({ date: z.string(), ...gained })).optional().describe('With daily, those of each day.'),
        audience: z
          .array(z.object({ by: z.string(), groups: z.array(z.object({ name: z.string().optional(), urn: z.string().optional().describe("Only when LinkedIn doesn't tell the name."), followers: z.number() })) }))
          .optional()
          .describe('These can add up to fewer than there are, as only the largest groups are given.'),
        countedAt,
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
      if (args.daily && count > MAX_DAYS) throw tooManyDays(count);

      const { client, session } = await connect(LIST_PAGES);
      const freshness = new Freshness(false);
      const ask = <T>(question: string[], load: () => Promise<T>) => statisticsCache.of(session, [...question, organization], freshness, load);
      const kinds = [...new Set(args.audience)];
      const audienceOf = async () => {
        if (kinds.length === 0) return undefined;
        const audience = await ask(['audience'], () => client.getAudience(organization));
        return Promise.all(
          kinds.map(async (by) => {
            const largest = audience[by].slice(0, LARGEST);
            const nameOf = await namesOf(client, by, largest);
            return { by, groups: largest.map(({ id, followers }) => ({ name: nameOf(id), urn: nameOf(id) === undefined ? id : undefined, followers })) };
          }),
        );
      };
      const [followers, days, audience] = await Promise.all([
        ask(['followers'], () => client.getFollowerCount(organization)),
        ask(['gains', from, to], () => client.getFollowerGains(organization, { from, until: daysAfter(to, 1) })),
        audienceOf(),
      ]).catch(refusal('followers', organization));
      const sum = (kind: 'organic' | 'paid') => days.reduce((total, day) => total + day[kind], 0);
      return {
        organization,
        followers,
        from,
        to,
        gained: { organic: sum('organic'), paid: sum('paid') },
        days: args.daily ? byDay(days) : undefined,
        audience,
        countedAt: freshness.countedAt,
      };
    },
  );

  tool(
    'linkedin_get_page_visits',
    {
      title: 'Get the number of visits to a LinkedIn Page',
      description:
        "Says how often a LinkedIn Page the signed-in member is super admin of was looked at in a period, or on each day of it, and by how many members. That is the Page itself, not its posts. LinkedIn doesn't tell who they are.",
      inputSchema: z.strictObject({
        organization: page,
        from: isoDate.optional().describe(`Count from this date on (YYYY-MM-DD). Defaults to ${DEFAULT_DAYS} days before the last one.`),
        to: isoDate.optional().describe('Count up to this date, included (YYYY-MM-DD). Defaults to today.'),
        daily,
      }),
      outputSchema: z.object({
        organization: z.string(),
        from: z.string(),
        to: z.string(),
        views: z.number().describe('How often it was looked at in that period.'),
        days: z
          .array(z.object({ date: z.string(), views: z.number(), visitors: z.number().optional().describe('How many members did: some come on several days, so adding the days up counts them more than once.') }))
          .optional()
          .describe('With daily, the numbers of each day. Days LinkedIn gave none for are missing.'),
        countedAt,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      checkPeriod(args, 'from', 'to');
      const organization = pageUrn(args.organization);
      const today = isoDay(now());
      // Of days that are still to come, no visits would read as if nobody had come.
      const to = args.to !== undefined && args.to < today ? args.to : today;
      const from = args.from ?? daysAfter(to, -DEFAULT_DAYS);
      if (from > to) throw new UserInputError(`${from} is still to come. Pass an earlier day as from.`);
      const count = daysBetween(from, to);
      if (args.daily && count > MAX_DAYS) throw tooManyDays(count);
      const { client, session } = await connect(LIST_PAGES);
      const freshness = new Freshness(false);
      const days = await statisticsCache
        .of(session, ['visits', from, to, organization], freshness, () => client.getPageVisits(organization, { from, until: daysAfter(to, 1) }))
        .catch(refusal('visits', organization));
      return { organization, from, to, views: days.reduce((sum, { views }) => sum + views, 0), days: args.daily ? byDay(days) : undefined, countedAt: freshness.countedAt };
    },
  );
}
