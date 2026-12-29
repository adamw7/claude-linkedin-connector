import { UserInputError } from '../errors.js';
import { exportedText, findExports, findTable } from './data-export.js';
import { parsePostReference, postUrl } from './urn.js';

/** One of the member's posts, from the Shares.csv file in LinkedIn's "Get a copy of your data" export. */
export interface ExportedPost {
  postUrn: string;
  url: string;
  /** As it was when LinkedIn made the export. */
  text: string;
  /** ISO 8601; undefined when the file has none, or none that can be read. */
  publishedAt?: string;
}

const MAX_SHARES_BYTES = 20 * 1024 * 1024;

/** Shares.csv, or in some archives Shares_123.csv; and as browsers save it when the folder already has one, "Shares (1).csv". */
const isSharesCsv = (path: string) => /(^|\/)shares[ _()\d-]*\.csv$/i.test(path);

/** LinkedIn documents neither these nor the rest of the format: this goes by what others who read its exports describe. */
const COLUMNS = { publishedAt: ['date'], link: ['sharelink'], text: ['sharecommentary'] };

/** An export archive without Shares.csv, as LinkedIn sends when only other data, such as the connections, was requested. */
export class NoSharesCsvError extends UserInputError {}

/** The export's times, such as "2026-10-15 08:30:00", which are in UTC, as ISO 8601. */
function isoTime(value: string): string | undefined {
  const [, day, time] = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(value.trim()) ?? [];
  const date = new Date(`${day}T${time}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The text of a post, which LinkedIn puts in quotes line by line before it writes the cell: read as CSV, every line but the
 * first still starts with a quote, and every one but the last ends with one.
 */
function unquoteLines(text: string): string {
  const lines = text.split(/\r?\n/);
  const last = lines.length - 1;
  const quoted = last > 0 && lines.every((line, index) => (index === 0 || line.startsWith('"')) && (index === last || line.endsWith('"')));
  if (!quoted) return text;
  return lines.map((line, index) => (index === 0 ? line : line.slice(1))).map((line, index) => (index === last ? line : line.replace(/"$/, ''))).join('\n');
}

/** The post a link leads to; undefined for one that names none. */
function linkedPost(link: string): string | undefined {
  try {
    return parsePostReference(link);
  } catch {
    return undefined;
  }
}

/** Parses LinkedIn's Shares.csv, or the export archive it comes in: the member's posts, without those whose link can't be read. */
export function parseShares(data: Buffer): ExportedPost[] {
  const text = exportedText(data, isSharesCsv, MAX_SHARES_BYTES);
  if (text === undefined) throw new NoSharesCsvError('This zip archive has no Shares.csv.');
  const table = findTable(text, COLUMNS, ['link', 'text']);
  if (!table) throw new UserInputError('This is not a LinkedIn Shares.csv: it has no header row with ShareLink and ShareCommentary.');
  const { columns, rows } = table;
  const posts = new Map<string, ExportedPost>();
  for (const row of rows) {
    const postUrn = linkedPost(row[columns.link] ?? '');
    if (postUrn === undefined) continue;
    posts.set(postUrn, {
      postUrn,
      url: postUrl(postUrn),
      text: unquoteLines(row[columns.text] ?? ''),
      publishedAt: isoTime(row[columns.publishedAt] ?? ''),
    });
  }
  return [...posts.values()];
}

/** Finds the exports in these folders that may have the posts, newest first. */
export const findSharesExports = (dirs: string[]): Promise<string[]> => findExports(dirs, isSharesCsv, isSharesCsv);
