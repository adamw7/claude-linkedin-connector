import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { UserInputError } from '../errors.js';
import { decodePercent } from '../html.js';
import { newestFiles } from '../paths.js';
import { straightApostrophes } from './text.js';
import { extractZipEntry, isZip } from './zip.js';

/** One row of the Connections.csv file in LinkedIn's "Get a copy of your data" export. */
export interface Connection {
  firstName: string;
  lastName: string;
  name: string;
  profileUrl?: string;
  email?: string;
  company?: string;
  position?: string;
  /** YYYY-MM-DD, or the export's own text when it is not a recognizable date. */
  connectedOn?: string;
}

export const MAX_CONNECTIONS_BYTES = 20 * 1024 * 1024;
/** The largest export archive read whole, to take Connections.csv out of it; the complete export holds much more. */
export const MAX_EXPORT_BYTES = 100 * 1024 * 1024;

/** More connections than any export lists, as LinkedIn allows 30,000: a small file can hold millions, which would fill the memory. */
const MAX_CONNECTIONS = 100_000;

const isConnectionsCsv = (path: string) => /(^|\/)connections\.csv$/i.test(path);
/** Connections.csv as browsers save it when the folder already has one: "Connections (1).csv", "Connections(1).csv" or "Connections-1.csv". */
const SAVED_CONNECTIONS_CSV = /^connections(?: ?\(\d+\)|[ -]\d+)?\.csv$/i;
/** LinkedIn names its archives Basic_LinkedInDataExport_MM-DD-YYYY.zip and Complete_LinkedInDataExport_….zip. */
const EXPORT_NAME = /linkedindataexport/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const COLUMNS = {
  firstName: ['first name'],
  lastName: ['last name'],
  profileUrl: ['url', 'profile url'],
  email: ['email address', 'email'],
  company: ['company'],
  position: ['position'],
  connectedOn: ['connected on'],
} satisfies Record<keyof Omit<Connection, 'name'>, string[]>;

/** What ends the text at hand in a cell: a quote too, but only while the cell is blank. */
const CELL_END = /[,\r\n]/g;
const CELL_END_OR_QUOTE = /[",\r\n]/g;

/**
 * Splits CSV text into rows of cells (RFC 4180: quoted fields may hold commas, quotes and line breaks), leaving out empty
 * lines. A quote within an unquoted cell is just text. The file may come from any link, and a small zip archive can hold
 * megabytes of anything: so the time this takes must stay linear, and the rows come one by one, not in an array.
 */
export function* parseCsv(text: string): Generator<string[]> {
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
    const next = blank ? CELL_END_OR_QUOTE : CELL_END;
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
      if (char === ',') row.push(cell);
      else if (cell !== '' || row.length > 0) {
        yield [...row, cell];
        row = [];
      }
      cell = '';
      blank = true;
    }
  }
  if (cell !== '' || row.length > 0) yield [...row, cell];
}

/** Converts the export's dates ("15 Oct 2026", or "15-Oct-26" in older exports) to YYYY-MM-DD. */
export function parseConnectedOn(value: string): string | undefined {
  const match = /^(\d{1,2})[ -]([a-z]{3})[a-z]*\.?[ -](\d{4}|\d{2})$/i.exec(value.trim());
  if (match) {
    const month = MONTHS.indexOf(match[2]!.toLowerCase());
    if (month < 0) return undefined;
    const year = match[3]!.length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
    return isoDate(year, month + 1, Number(match[1]));
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return iso ? isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) : undefined;
}

function isoDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.toISOString().slice(0, 10);
}

/** An export archive without Connections.csv, as LinkedIn sends when only other data, such as messages, was requested. */
export class NoConnectionsCsvError extends UserInputError {}

/**
 * Parses LinkedIn's Connections.csv. The export starts with a few "Notes" lines before the header row,
 * so the header is located by its column names rather than assumed to be first.
 */
export function parseConnections(data: Buffer | string): Connection[] {
  if (Buffer.isBuffer(data) && isZip(data)) {
    const csv = extractZipEntry(data, isConnectionsCsv, MAX_CONNECTIONS_BYTES);
    if (!csv) {
      throw new NoConnectionsCsvError(
        'This zip archive has no Connections.csv. Request your data again on LinkedIn under Settings → Data privacy → Get a copy of your data, and include Connections.',
      );
    }
    data = csv;
  } else if (data.length > MAX_CONNECTIONS_BYTES) {
    throw new UserInputError(`The file is larger than ${MAX_CONNECTIONS_BYTES / 1024 / 1024} MB.`);
  }
  const text = (Buffer.isBuffer(data) ? data.toString('utf8') : data).replace(/^﻿/, '');
  type Column = keyof typeof COLUMNS;
  let indexes: Record<Column, number> | undefined;
  const connections: Connection[] = [];
  for (const row of parseCsv(text)) {
    if (!indexes) {
      const header = row.map((cell) => cell.trim().toLowerCase());
      if (!header.includes('first name') || !header.includes('last name')) continue;
      const column = (names: string[]) => header.findIndex((cell) => names.includes(cell));
      indexes = Object.fromEntries(Object.entries(COLUMNS).map(([key, names]) => [key, column(names)])) as Record<Column, number>;
      continue;
    }
    const columns = indexes;
    // A missing column's index is -1, which no row has.
    const get = (key: Column) => row[columns[key]]?.trim() || undefined;
    const firstName = get('firstName') ?? '';
    const lastName = get('lastName') ?? '';
    const profileUrl = get('profileUrl');
    if (!firstName && !lastName && !profileUrl) continue;
    if (connections.length === MAX_CONNECTIONS) {
      throw new UserInputError(
        `The file lists more than ${MAX_CONNECTIONS.toLocaleString('en-US')} connections, far more than LinkedIn allows, so it is not a LinkedIn Connections.csv.`,
      );
    }
    const connectedOn = get('connectedOn');
    connections.push({
      firstName,
      lastName,
      name: [firstName, lastName].filter(Boolean).join(' '),
      profileUrl,
      email: get('email'),
      company: get('company'),
      position: get('position'),
      connectedOn: connectedOn && (parseConnectedOn(connectedOn) ?? connectedOn),
    });
  }
  if (!indexes) {
    // Never echo the content: in local mode this may be any file on the user's disk.
    throw new UserInputError(
      'This is not a LinkedIn Connections.csv: no "First Name,Last Name,..." header row was found. Download it from LinkedIn under Settings → Data privacy → Get a copy of your data.',
    );
  }
  return connections;
}

// Letters that Unicode does not decompose into a base letter plus an accent.
const UNDECOMPOSED: Record<string, string> = { ł: 'l', đ: 'd', ø: 'o', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i', þ: 'th', ð: 'd', ħ: 'h', ŧ: 't' };

/** A hyphen or dash that joins two words. */
const JOINING_DASH = /(?<=[\p{L}\p{N}])[-\u2010-\u2015](?=[\p{L}\p{N}])/gu;

/** Text without accents, styled letters or typographic punctuation to fold, as most of an export is. */
const ASCII = /^[\0-\x7f]*$/;

/**
 * Lowercases text, strips accents ("Łódź" → "lodz"), straightens apostrophes, takes hyphenated words apart
 * ("Coca-Cola" → "coca cola") and writes out "&" between words ("Marks & Spencer" → "marks and spencer") so searches
 * match however names are typed.
 */
export function foldText(text: string): string {
  // Only a shortcut: the steps it skips leave ASCII as it is, but take most of the time a search does.
  const plain = ASCII.test(text) ? text.toLowerCase() : withoutAccents(text);
  return plain.replace(JOINING_DASH, ' ').replace(/\s+/g, ' ').trim().replace(/ &(?= |$)/g, ' and');
}

function withoutAccents(text: string): string {
  return straightApostrophes(text)
    // Before lowercasing: letters styled with Unicode's mathematical alphabets ("𝐉𝐨𝐡𝐧") have no lowercase of their own.
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[łđøßæœıþðħŧ]/g, (char) => UNDECOMPOSED[char]!);
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** What ends a word: as {@link WORD_CHARACTER} is tested on single UTF-16 units, a character of two of them does too. */
const WORD_END = /[^\p{L}\p{N}]|[\u{10000}-\u{10ffff}]/gu;
/** Text starting in a script that writes words without spaces between them, so where one starts can't be told. */
const UNSPACED_SCRIPT = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

/**
 * Whether `term` starts a word in `text` (both folded): "ing" finds "ing bank" but not "boeing", and "ey" finds "ey"
 * but not "disney", which plain substring matching would. A term that starts with a symbol ("@gmail"), or in a script without spaces
 * between words ("東京" in "株式会社東京電力"), may match anywhere.
 */
export function matchesWordStart(text: string, term: string): boolean {
  if (UNSPACED_SCRIPT.test(term)) return text.includes(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    if (index === 0 || !WORD_CHARACTER.test(text[index - 1]!) || !WORD_CHARACTER.test(term[0]!)) return true;
    // Within a word: the next one starts after its end. Trying each letter up to there would take a server minutes
    // when a cell and the term both repeat one letter for megabytes.
    WORD_END.lastIndex = index;
    const end = WORD_END.exec(text);
    index = end ? text.indexOf(term, end.index + 1) : -1;
  }
  return false;
}

/** Whether each word of `term` starts a word in `text` (both folded), in any order: "john smith" finds "john a. smith" and "smith john". */
export function matchesWords(text: string, term: string): boolean {
  return term.split(' ').every((word) => matchesWordStart(text, word));
}

/** Words that carry no meaning in a job title, so "VP of Engineering" finds "VP Engineering". */
const FILLER_WORDS = new Set(['a', 'an', 'and', 'at', 'for', 'in', 'of', 'the', 'to']);

/** Job titles written in more than one way (folded), and the one spelling searches compare. */
const TITLE_SPELLINGS: Array<[RegExp, string]> = [
  [/\bvice presidents?\b|\bv\.p\b\.?/g, 'vp '],
  [/\bsr\b\.?/g, 'senior '],
  [/\bjr\b\.?/g, 'junior '],
  // Written as one word or, once a hyphen is folded, as two; as two, "founder" finds a cofounder as well.
  [/\b(co(?=founder)|(?:front|back)(?=end\b)|full(?=stack\b))/g, '$1 '],
];

const commonSpelling = (title: string) => TITLE_SPELLINGS.reduce((text, [spelling, common]) => text.replace(spelling, common), title);

/** A position to look for {@link positionWords} in: as written and, so that either spelling finds the other, in its common one. */
export function foldPosition(position: string): string {
  const folded = foldText(position);
  const common = commonSpelling(folded);
  return common === folded ? folded : `${folded} ${common}`;
}

/** The words of a job title (folded) that count when searching for it; the title itself when none does. */
export function positionWords(title: string): string[] {
  const words = commonSpelling(title).split(/[\s,;|()/]+/).filter((word) => WORD_CHARACTER.test(word) && !FILLER_WORDS.has(word));
  return words.length > 0 ? words : [title];
}

/** A script in which names are written as one word: 李小龙, 山田太郎, 김철수. */
const UNSPACED_NAME = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;

/**
 * A name to look for words in, folded: as the export has it and, in a script that takes no space between its parts, also as
 * one word. The family name comes first then, but some members enter the parts the other way round.
 */
function searchableName({ name, firstName, lastName }: Connection): string {
  return foldText(UNSPACED_NAME.test(name) ? `${name} ${lastName}${firstName} ${firstName}${lastName}` : name);
}

/** The part of a profile's address that names the member; the rest differs from link to link, as in pl.linkedin.com/in/ada/?locale=pl. */
const PROFILE_URL = /linkedin\.com\/in\/([^/?#\s]+)/i;

/** Which member the profile whose address is in `text` belongs to, such as "ada-lovelace"; undefined without one. */
function profileName(text: string): string | undefined {
  const name = PROFILE_URL.exec(text)?.[1];
  return name && (decodePercent(name) ?? name).normalize('NFC').toLowerCase();
}

/**
 * The connections a search for `query` finds. The address of a profile finds only that member: another whose address
 * starts the same is someone else. Other text is looked for as it is written, names word by word; when that finds nobody
 * among all `connections`, each of its words may be in another field, as in "software engineer at google".
 */
export function searchConnections(connections: Connection[], query: string): Connection[] {
  const text = foldText(query);
  if (!text) return connections;
  const member = profileName(query);
  if (member !== undefined) return connections.filter(({ profileUrl }) => profileUrl !== undefined && profileName(profileUrl) === member);
  // Of the address, only what names the member: "linkedin" is in everyone's.
  const others = ({ company, email, profileUrl }: Connection) => [company, email, profileUrl && profileName(profileUrl)].flatMap((field) => field || []);
  const asWritten = connections.filter(
    (connection) =>
      matchesWords(searchableName(connection), text) ||
      others(connection).concat(connection.position ?? []).some((field) => matchesWordStart(foldText(field), text)),
  );
  if (asWritten.length > 0) return asWritten;
  const words = positionWords(text);
  return connections.filter((connection) => {
    const { position } = connection;
    const fields = [searchableName(connection), ...others(connection).map(foldText)].concat(position ? foldPosition(position) : []);
    return words.every((word) => fields.some((field) => matchesWordStart(field, word)));
  });
}

/**
 * Counts connections per company, most first. Spellings that differ only in case, accents, spacing or hyphens are
 * one company, shown under its most common spelling. Connections without a company are not counted.
 */
export function countCompanies(connections: Connection[]): Array<{ company: string; count: number }> {
  const names = connections.flatMap(({ company }) => company || []);
  return [...Map.groupBy(names, (name) => foldText(name)).values()]
    .map((group) => {
      const spellings = [...Map.groupBy(group, (name) => name).values()];
      return { company: spellings.reduce((best, same) => (same.length > best.length ? same : best))[0]!, count: group.length };
    })
    .sort((a, b) => b.count - a.count || a.company.localeCompare(b.company));
}

/**
 * Finds the LinkedIn exports in these folders, newest first: a Connections.csv or export archive directly in one, or
 * the Connections.csv in an extracted export folder.
 */
export async function findConnectionsExports(dirs: string[]): Promise<string[]> {
  const candidates: string[] = [];
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isFile() && (SAVED_CONNECTIONS_CSV.test(entry.name) || (EXPORT_NAME.test(entry.name) && /\.zip$/i.test(entry.name)))) {
        candidates.push(path);
      } else if (entry.isDirectory() && EXPORT_NAME.test(entry.name)) {
        candidates.push(join(path, 'Connections.csv'));
      }
    }
  }
  return newestFiles(candidates);
}
