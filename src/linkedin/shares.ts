import { UserInputError } from '../errors.js';
import { exportedTime, exportedText, findExports, findTable, isExportedCsv, unquoteLines } from './data-export.js';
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

const isSharesCsv = isExportedCsv('shares');

/** LinkedIn documents neither these nor the rest of the format: this goes by what others who read its exports describe. */
const COLUMNS = { publishedAt: ['date'], link: ['sharelink'], text: ['sharecommentary'] };

/** An export archive without Shares.csv, as LinkedIn sends when only other data, such as the connections, was requested. */
export class NoSharesCsvError extends UserInputError {}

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
      publishedAt: exportedTime(row[columns.publishedAt] ?? ''),
    });
  }
  return [...posts.values()];
}

/** Finds the exports in these folders that may have the posts, newest first. */
export const findSharesExports = (dirs: string[]): Promise<string[]> => findExports(dirs, isSharesCsv, isSharesCsv);
