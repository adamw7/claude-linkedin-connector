import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { UserInputError } from '../errors.js';
import { newestFiles } from '../paths.js';
import { markedEncoding } from './text.js';
import { extractZipEntry, isZip } from './zip.js';

/** The largest export archive read whole, to take one file out of it; the complete export holds much more. */
export const MAX_EXPORT_BYTES = 100 * 1024 * 1024;

/** LinkedIn names its archives Basic_LinkedInDataExport_MM-DD-YYYY.zip and Complete_LinkedInDataExport_….zip. */
const EXPORT_NAME = /linkedindataexport/i;

/**
 * What stands between the cells: a comma in LinkedIn's file, but Excel saves it with semicolons where people write decimals with a
 * comma, as in most of Europe, and as "Unicode Text", or copied from a sheet, with tabs.
 */
export const SEPARATORS = [',', ';', '\t'] as const;

/**
 * Splits CSV text into rows of cells (RFC 4180: quoted fields may hold separators, quotes and line breaks), leaving out empty
 * lines. A quote within an unquoted cell is just text. The file may come from any link, and a small zip archive can hold
 * megabytes of anything: so the time this takes must stay linear, and the rows come one by one, not in an array.
 */
export function* parseCsv(text: string, separator: (typeof SEPARATORS)[number] = ','): Generator<string[]> {
  // What ends the text at hand in a cell: a quote too, but only while the cell is blank.
  const cellEnd = new RegExp(`[${separator}\\r\\n]`, 'g');
  const cellEndOrQuote = new RegExp(`["${separator}\\r\\n]`, 'g');
  let row: string[] = [];
  let cell = '';
  /** Whether the cell holds nothing but whitespace so far, so that a quote would open a quoted field. */
  let blank = true;
  let at = 0;
  const append = (part: string) => {
    cell += part;
    blank &&= part.trim() === '';
  };
  while (at < text.length) {
    const next = blank ? cellEndOrQuote : cellEnd;
    next.lastIndex = at;
    const end = next.exec(text)?.index ?? text.length;
    append(text.slice(at, end));
    const char = text[end];
    at = end + 1;
    if (char === '"' && !blank) append(char);
    else if (char === '"') {
      let close = text.indexOf('"', at);
      while (close >= 0 && text[close + 1] === '"') close = text.indexOf('"', close + 2);
      if (close < 0) close = text.length;
      append(text.slice(at, close).replaceAll('""', '"'));
      at = close + 1;
    } else if (char !== undefined) {
      if (char === separator) row.push(cell);
      else if (cell !== '' || row.length > 0) {
        row.push(cell);
        yield row;
        row = [];
      }
      cell = '';
      blank = true;
    }
  }
  if (cell !== '' || row.length > 0) yield [...row, cell];
}

/** Which cell of a row holds what; -1 for a column the file doesn't have. */
type Columns<Key extends string> = Record<Key, number>;

/**
 * The table in a CSV file of the export: its columns, by the names each can have (in lower case), and the rows under its header.
 * Some files start with a few "Notes" lines, so the header is located by the names of the `required` columns rather than assumed
 * to be first. They also tell what separates the cells: read with another separator, the header is a single cell. A separator
 * that follows none of these names can't be the one, so most files that are no export are turned down without reading them cell
 * by cell, which takes seconds for a large one.
 */
function findTable<Key extends string>(
  text: string,
  names: Record<Key, string[]>,
  required: NoInfer<Key>[],
): { columns: Columns<Key>; rows: Iterable<string[]> } | undefined {
  const requiredNames = required.flatMap((key) => names[key]).join('|');
  for (const separator of SEPARATORS) {
    if (!new RegExp(`(?:${requiredNames})[\\s"]*?${separator}`, 'i').test(text)) continue;
    const rows = parseCsv(text, separator);
    // Not with for...of, which would end the generator along with the loop.
    for (let next = rows.next(); !next.done; next = rows.next()) {
      const header = next.value.map((cell) => cell.trim().toLowerCase());
      const columns = Object.fromEntries(
        Object.entries<string[]>(names).map(([key, known]) => [key, header.findIndex((cell) => known.includes(cell))]),
      ) as Columns<Key>;
      if (required.every((key) => columns[key] >= 0)) return { columns, rows };
    }
  }
  return undefined;
}

/** The export's times, such as "2026-10-15 08:30:00", which are in UTC, as ISO 8601. */
export function exportedTime(value: string): string | undefined {
  const [, day, time] = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(value.trim()) ?? [];
  const date = new Date(`${day}T${time}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * The text of a post or comment, which LinkedIn puts in quotes line by line before it writes the cell: read as CSV, every line but the
 * first still starts with a quote, and every one but the last ends with one.
 */
export function unquoteLines(text: string): string {
  const lines = text.split(/\r?\n/);
  const last = lines.length - 1;
  const quoted = last > 0 && lines.every((line, index) => (index === 0 || line.startsWith('"')) && (index === last || line.endsWith('"')));
  if (!quoted) return text;
  return lines.map((line, index) => (index === 0 ? line : line.slice(1))).map((line, index) => (index === last ? line : line.replace(/"$/, ''))).join('\n');
}

/**
 * The text of the file `matches` finds in an export archive, or of `data` itself when that is no archive; undefined when the
 * archive doesn't have it. It may have up to `maxBytes`.
 */
export function exportedText(data: Buffer | string, matches: (path: string) => boolean, maxBytes: number): string | undefined {
  let file: Buffer | string | undefined = data;
  if (Buffer.isBuffer(data) && isZip(data)) file = extractZipEntry(data, matches, maxBytes);
  else if (data.length > maxBytes) throw new UserInputError(`The file is larger than ${maxBytes / 1024 / 1024} MB.`);
  if (file === undefined) return undefined;
  // The decoder leaves out the byte order mark, which text that was pasted can still have.
  return Buffer.isBuffer(file) ? new TextDecoder(markedEncoding(file)).decode(file) : file.replace(/^\ufeff/, '');
}

/** An export without the data looked for, as LinkedIn sends when only other data, such as messages, was requested. */
export class MissingDataError extends UserInputError {}

/** The largest file with a table, such as Connections.csv, taken out of an export or read by itself. */
export const MAX_TABLE_BYTES = 20 * 1024 * 1024;

/** A file of the export: how to know it by its path, its columns as for {@link findTable}, and the errors for an archive without it and for another file. */
interface ExportedTable<Key extends string> {
  matches: (path: string) => boolean;
  columns: Record<Key, string[]>;
  required: NoInfer<Key>[];
  missing: string;
  unlike: string;
}

/** The rows of that file, or of the one in the export archive `data` is, each as a function that gives the cell of a column. */
export function* exportedRows<Key extends string>(
  data: Buffer | string,
  { matches, columns: names, required, missing, unlike }: ExportedTable<Key>,
): Generator<(key: Key) => string> {
  const text = exportedText(data, matches, MAX_TABLE_BYTES);
  if (text === undefined) throw new MissingDataError(missing);
  const table = findTable(text, names, required);
  // Never echo the content: in local mode this may be any file on the user's disk.
  if (!table) throw new UserInputError(unlike);
  for (const row of table.rows) yield (key) => row[table.columns[key]] ?? '';
}

/** What `parse` finds in a link of the export; undefined when it finds nothing. */
export function named(parse: (link: string) => string, link: string): string | undefined {
  try {
    return parse(link);
  } catch {
    return undefined;
  }
}

/** Recognizes `name`.csv of the export, or in some archives name_123.csv; and as browsers save it when the folder already has one, "name (1).csv". */
export const isExportedCsv = (name: string): ((path: string) => boolean) => {
  const pattern = new RegExp(String.raw`(^|/)${name}[ _()\d-]*\.csv$`, 'i');
  return (path) => pattern.test(path);
};

/**
 * Finds the LinkedIn exports in these folders, newest first: an export archive, or a file `isSaved` knows by its name, directly
 * in one, or the files `matches` finds in an extracted export folder.
 */
export async function findExports(dirs: string[], isSaved: (name: string) => boolean, matches: (path: string) => boolean): Promise<string[]> {
  const candidates: string[] = [];
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isFile() && (isSaved(entry.name) || (EXPORT_NAME.test(entry.name) && /\.zip$/i.test(entry.name)))) {
        candidates.push(path);
      } else if (entry.isDirectory() && EXPORT_NAME.test(entry.name)) {
        candidates.push(...(await readdir(path).catch(() => [])).filter(matches).map((name) => join(path, name)));
      }
    }
  }
  return newestFiles(candidates);
}
