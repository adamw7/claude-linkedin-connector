import { UserInputError } from '../errors.js';
import { exportedText, exportedTime, findExports, findTable, isExportedCsv, unquoteLines } from './data-export.js';
import { parseCommentId, parsePostReference } from './urn.js';

/** A comment or reply by the member, from the Comments.csv file in LinkedIn's "Get a copy of your data" export. */
export interface ExportedComment {
  /** As the export has it. */
  url: string;
  /** The comment's number, when the link names it, and not just what it is on. */
  id?: string;
  /** Undefined when it is on something else than a post, such as an article. */
  postUrn?: string;
  /** As it was when LinkedIn made the export. */
  text: string;
  /** ISO 8601; undefined when the file has none, or none that can be read. */
  commentedAt?: string;
}

const MAX_COMMENTS_BYTES = 20 * 1024 * 1024;

const isCommentsCsv = isExportedCsv('comments');

/** As for Shares.csv, LinkedIn documents no more than that there are a date and an address: this goes by others who read its exports. */
const COLUMNS = { commentedAt: ['date'], link: ['link'], text: ['message'] };

/** An export archive without Comments.csv, as LinkedIn sends when only other data, such as the connections, was requested. */
export class NoCommentsCsvError extends UserInputError {}

/** What `parse` finds in a link; undefined when it finds nothing. */
function named(parse: (link: string) => string, link: string): string | undefined {
  try {
    return parse(link);
  } catch {
    return undefined;
  }
}

/** Parses LinkedIn's Comments.csv, or the export archive it comes in. */
export function parseComments(data: Buffer): ExportedComment[] {
  const text = exportedText(data, isCommentsCsv, MAX_COMMENTS_BYTES);
  if (text === undefined) throw new NoCommentsCsvError('This zip archive has no Comments.csv.');
  const table = findTable(text, COLUMNS, ['link', 'text']);
  if (!table) throw new UserInputError('This is not a LinkedIn Comments.csv: it has no header row with Link and Message.');
  const { columns, rows } = table;
  const comments: ExportedComment[] = [];
  for (const row of rows) {
    const url = row[columns.link]?.trim();
    if (!url) continue;
    comments.push({
      url,
      id: named(parseCommentId, url),
      postUrn: named(parsePostReference, url),
      text: unquoteLines(row[columns.text] ?? ''),
      commentedAt: exportedTime(row[columns.commentedAt] ?? ''),
    });
  }
  return comments;
}

/** Finds the exports in these folders that may have the comments, newest first. */
export const findCommentsExports = (dirs: string[]): Promise<string[]> => findExports(dirs, isCommentsCsv, isCommentsCsv);
