import { z } from 'zod';
import { UserInputError } from '../errors.js';
import { textWarnings } from '../linkedin/text.js';
import { type CommentThread, commentUrl, parsePostReference, postUrl } from '../linkedin/urn.js';
import { advise } from './advice.js';

/** The most characters LinkedIn allows in a post. */
export const MAX_POST_CHARACTERS = 3000;

/** Where to get the URN of a post known only by its activity URN. */
export const EMBED_HINT =
  'To find it, choose "Embed this post" in the post\'s menu on linkedin.com and pass the embed code, which contains urn:li:share:… or urn:li:ugcPost:….';

/** Optional text as given, or undefined when it is blank: Claude sometimes passes "" for an argument it leaves out. */
export const given = (text: string | undefined) => (text?.trim() ? text : undefined);

/** Whether `day` (YYYY-MM-DD) lies between two optional days, both included; an unknown day does only when neither is given. */
export const inPeriod = (day: string | undefined, after: string | undefined, before: string | undefined) =>
  (!after || (day !== undefined && day >= after)) && (!before || (day !== undefined && day <= before));

/** The day of an ISO 8601 time in this computer's time zone, as YYYY-MM-DD: "this month" is the user's, not UTC's. */
export function localDay(time: string): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

/** Refuses a period that ends before it starts: finding nothing in it would read as if there were nothing to find. */
export function checkPeriod<Key extends string>(args: { [key in Key]?: string }, after: Key, before: Key): void {
  const [start, end] = [args[after], args[before]];
  if (start && end && start > end) throw new UserInputError(`${after} (${start}) is later than ${before} (${end}), so nothing can match. Swap the dates.`);
}

/** Refuses a period that starts after `today`, the day LinkedIn counts by: no numbers for it would read as if there had been nothing to count. */
export function checkStarted(from: string | undefined, today: string): void {
  if (from !== undefined && from > today) throw new UserInputError(`${from} is still to come. Pass an earlier day as from.`);
}

/** How many characters `text` has, counted as zod's `max` and JSON Schema's `maxLength` count them: an emoji is one. */
export const characters = (text: string) => [...text].length;

/** Text of up to `max` characters, not blank: LinkedIn would publish an empty post. Text that is too long says by how much, which Claude can't count for itself. */
export function limitedText(max: number, noun: string) {
  return z.string().regex(/\S/, { error: `The ${noun} is empty.` }).max(max, {
    error: (issue) => {
      const length = characters(issue.input as string);
      const over = length - max;
      return `The ${noun} is ${length} characters long; LinkedIn allows ${max}. Shorten it by at least ${over} character${over === 1 ? '' : 's'}.`;
    },
  });
}

/** A day; the message says how to write one, as zod's own is just "Invalid ISO date". */
export const isoDate = z.iso.date({ error: (issue) => `"${String(issue.input)}" is not a date. Write it as YYYY-MM-DD, such as 2026-12-31.` });

/** How many posts or comments, as `what` says, to list at most: more than 100 would take up much of the conversation. */
export const listLimit = (what: string) => z.number().int().min(1).max(100).default(10).describe(`Maximum ${what} to return.`);

/** Strict arguments with an `organization`, unless `off` says why the tool can't take one, which is then the error for passing it. */
export const strictWithOrganization = <T extends z.ZodRawShape, Field extends z.ZodType>(shape: T, organization: Field, off: string | undefined) =>
  (off === undefined
    ? z.strictObject({ ...shape, organization })
    : z.strictObject(shape, {
        error: (issue) => (issue.code === 'unrecognized_keys' && issue.keys.includes('organization') ? off : undefined),
      })) as unknown as z.ZodObject<T & { organization: Field }>;

/** Refuses a comment that is on another post than the one given as `post`; `purpose` is what it was named for. */
export function checkSamePost(post: string, comment: CommentThread, purpose: string): void {
  const named = parsePostReference(post);
  const kind = (urn: string) => urn.slice(0, urn.lastIndexOf(':'));
  // Only of the same kind can two URNs be told to be of different posts: a post and its activity have numbers of their own.
  if (kind(named) === kind(comment.thread) && named !== comment.thread) {
    throw new UserInputError(`The comment to ${purpose} is on another post than ${postUrl(named)}: ${commentUrl(comment)}. Check with the user which one they mean.`);
  }
}

/** A list for a result that leaves it out when there is nothing in it. */
export const nonEmpty = <T>(items: T[]): T[] | undefined => (items.length > 0 ? items : undefined);

/** For results of publishing `text`: what LinkedIn shows differently than meant, in case nobody checked it before. */
export const shownLiterally = (text: string, kind: 'post' | 'comment'): { warnings?: string[] } => {
  const warnings = textWarnings(text, kind);
  return warnings.length > 0 ? { warnings } : {};
};
export const publishedWarnings = (fix: string) =>
  advise(z.array(z.string()).optional().describe('What LinkedIn shows differently than meant.'), `Tell the user, unless they know; ${fix}`);
