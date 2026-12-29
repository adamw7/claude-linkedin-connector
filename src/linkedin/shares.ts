import { exportedRows, exportedTime, findExports, isExportedCsv, named, unquoteLines } from './data-export.js';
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

const isSharesCsv = isExportedCsv('shares');

/** LinkedIn documents neither these nor the rest of the format: this goes by what others who read its exports describe. */
const COLUMNS = { publishedAt: ['date'], link: ['sharelink'], text: ['sharecommentary'] };

/** Parses LinkedIn's Shares.csv, or the export archive it comes in: the member's posts, without those whose link can't be read. */
export function parseShares(data: Buffer): ExportedPost[] {
  const rows = exportedRows(data, {
    matches: isSharesCsv,
    columns: COLUMNS,
    required: ['link', 'text'],
    missing: 'This zip archive has no Shares.csv.',
    unlike: 'This is not a LinkedIn Shares.csv: it has no header row with ShareLink and ShareCommentary.',
  });
  const posts = new Map<string, ExportedPost>();
  for (const cell of rows) {
    const postUrn = named(parsePostReference, cell('link'));
    if (postUrn === undefined) continue;
    posts.set(postUrn, { postUrn, url: postUrl(postUrn), text: unquoteLines(cell('text')), publishedAt: exportedTime(cell('publishedAt')) });
  }
  return [...posts.values()];
}

/** Finds the exports in these folders that may have the posts, newest first. */
export const findSharesExports = (dirs: string[]): Promise<string[]> => findExports(dirs, isSharesCsv, isSharesCsv);
