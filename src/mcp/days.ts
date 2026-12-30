export const DAY_MS = 24 * 60 * 60 * 1000;

/** The most days in one answer: more would be thousands of tokens for Claude to read. */
export const MAX_DAYS = 92;

/** The day of a time in milliseconds, in UTC, by which LinkedIn counts, as YYYY-MM-DD. */
export const isoDay = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The day that is `days` after `day`, or before it if that is negative; both as YYYY-MM-DD. */
export const daysAfter = (day: string, days: number): string => isoDay(Date.parse(day) + days * DAY_MS);

/** How many days there are from one to another, both included. */
export const daysBetween = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
