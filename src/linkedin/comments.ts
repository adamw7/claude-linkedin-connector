import { exportedRows, exportedTime, findExports, isExportedCsv, named, unquoteLines } from './data-export.js';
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

const isCommentsCsv = isExportedCsv('comments');

/** As for Shares.csv, LinkedIn documents no more than that there are a date and an address: this goes by others who read its exports. */
const COLUMNS = { commentedAt: ['date'], link: ['link'], text: ['message'] };

/** Parses LinkedIn's Comments.csv, or the export archive it comes in. */
export function parseComments(data: Buffer): ExportedComment[] {
  const rows = exportedRows(data, {
    matches: isCommentsCsv,
    columns: COLUMNS,
    required: ['link', 'text'],
    missing: 'This zip archive has no Comments.csv.',
    unlike: 'This is not a LinkedIn Comments.csv: it has no header row with Link and Message.',
  });
  const comments: ExportedComment[] = [];
  for (const cell of rows) {
    const url = cell('link').trim();
    if (!url) continue;
    const [id, postUrn] = [named(parseCommentId, url), named(parsePostReference, url)];
    comments.push({ url, id, postUrn, text: unquoteLines(cell('text')), commentedAt: exportedTime(cell('commentedAt')) });
  }
  return comments;
}

/** Finds the exports in these folders that may have the comments, newest first. */
export const findCommentsExports = (dirs: string[]): Promise<string[]> => findExports(dirs, isCommentsCsv, isCommentsCsv);
