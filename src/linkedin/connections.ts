import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { UserInputError } from '../errors.js';
import { decodePercent } from '../html.js';
import { newestFiles } from '../paths.js';
import { edits, markedEncoding, straightApostrophes, UNSPACED_LETTERS } from './text.js';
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

/**
 * How the names of each month start (folded) in English, German, French, Spanish, Italian, Portuguese, Dutch, Polish, Swedish,
 * Danish and Norwegian. LinkedIn writes them in English, but Excel rewrites the dates it recognizes in its own language, and
 * only those: a German one saves "15 Sep 2026" as "15. Sep 26" and leaves "15 Oct 2026", which is "Okt" there, as it is.
 */
const MONTHS = [
  ['jan', 'ene', 'gen', 'sty'],
  ['feb', 'fev', 'lut'],
  ['mar', 'mrz', 'mrt', 'maa'],
  ['apr', 'abr', 'avr', 'kwi'],
  ['may', 'mai', 'mag', 'mei', 'maj'],
  ['jun', 'juin', 'giu', 'cze'],
  ['jul', 'juil', 'lug', 'lip'],
  ['aug', 'ago', 'aou', 'sie'],
  ['sep', 'set', 'wrz'],
  ['oct', 'okt', 'ott', 'out', 'paz'],
  ['nov', 'lis'],
  ['dec', 'dez', 'dic', 'des', 'gru'],
];

const COLUMNS = {
  firstName: ['first name'],
  lastName: ['last name'],
  profileUrl: ['url', 'profile url'],
  email: ['email address', 'email'],
  company: ['company'],
  position: ['position'],
  connectedOn: ['connected on'],
} satisfies Record<keyof Omit<Connection, 'name'>, string[]>;

/**
 * What stands between the cells: a comma in LinkedIn's file, but Excel saves it with semicolons where people write decimals with a
 * comma, as in most of Europe, and as "Unicode Text", or copied from a sheet, with tabs.
 */
const SEPARATORS = [',', ';', '\t'] as const;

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
        yield [...row, cell];
        row = [];
      }
      cell = '';
      blank = true;
    }
  }
  if (cell !== '' || row.length > 0) yield [...row, cell];
}

/**
 * Converts the export's dates ("15 Oct 2026", or "15-Oct-26" in older exports) to YYYY-MM-DD, also as a spreadsheet saved them
 * again. Not those with slashes and the year last: "03/04/2026" is in March for some people and in April for others.
 */
export function parseConnectedOn(value: string): string | undefined {
  const text = value.trim();
  const yearFirst = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/.exec(text);
  if (yearFirst) return isoDate(Number(yearFirst[1]), Number(yearFirst[3]), Number(yearFirst[4]));
  const dayFirst = /^(\d{1,2})(?:\. ?(\d{1,2})\. ?|[\s./-]+([\p{L}\p{M}]+)[\s./-]+)(\d{4}|\d{2})$/u.exec(text);
  if (!dayFirst) return undefined;
  const [, day, number, name, year] = dayFirst;
  const month = name === undefined ? Number(number) : monthNumber(name);
  return isoDate(year!.length === 2 ? 2000 + Number(year) : Number(year), month, Number(day));
}

/** Which month `name` is, from 1; 0, which no date has, when it is none. */
function monthNumber(name: string): number {
  const folded = foldText(name);
  return MONTHS.findIndex((starts) => starts.some((start) => folded.startsWith(start))) + 1;
}

function isoDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.toISOString().slice(0, 10);
}

/** An export archive without Connections.csv, as LinkedIn sends when only other data, such as messages, was requested. */
export class NoConnectionsCsvError extends UserInputError {}

/** Which cell of a row holds what; -1 for a column the file doesn't have. */
type Columns = Record<keyof typeof COLUMNS, number>;

/** The columns `row` names when it is the header of the table. */
function headerColumns(row: string[]): Columns | undefined {
  const header = row.map((cell) => cell.trim().toLowerCase());
  if (!header.includes('first name') || !header.includes('last name')) return undefined;
  const column = (names: string[]) => header.findIndex((cell) => names.includes(cell));
  return Object.fromEntries(Object.entries(COLUMNS).map(([key, names]) => [key, column(names)])) as Columns;
}

/**
 * The table in a Connections.csv: its columns, and the rows under its header. The export starts with a few "Notes" lines,
 * so the header is located by its column names rather than assumed to be first. They also tell what separates the cells:
 * read with another separator, the header is a single cell. A separator that follows neither name can't be the one, so most
 * files that are no export are turned down without reading them cell by cell, which takes seconds for a large one.
 */
function findTable(text: string): { columns: Columns; rows: Iterable<string[]> } | undefined {
  for (const separator of SEPARATORS) {
    if (!new RegExp(`(?:first|last) name[\\s"]*?${separator}`, 'i').test(text)) continue;
    const rows = parseCsv(text, separator);
    // Not with for...of, which would end the generator along with the loop.
    for (let next = rows.next(); !next.done; next = rows.next()) {
      const columns = headerColumns(next.value);
      if (columns) return { columns, rows };
    }
  }
  return undefined;
}

/** Parses LinkedIn's Connections.csv, or the export archive it comes in; also one that a spreadsheet saved again. */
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
  // The decoder leaves out the byte order mark, which text that was pasted can still have.
  const text = Buffer.isBuffer(data) ? new TextDecoder(markedEncoding(data)).decode(data) : data.replace(/^\ufeff/, '');
  const table = findTable(text);
  if (!table) {
    // Never echo the content: in local mode this may be any file on the user's disk.
    throw new UserInputError(
      'This is not a LinkedIn Connections.csv: no "First Name,Last Name,..." header row was found. Download it from LinkedIn under Settings → Data privacy → Get a copy of your data.',
    );
  }
  const { columns, rows } = table;
  const connections: Connection[] = [];
  for (const row of rows) {
    const get = (key: keyof Columns) => row[columns[key]]?.trim() || undefined;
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
  return connections;
}

/**
 * Spellings that Unicode keeps apart, but people don't when they type, and the one searches compare. By code point where
 * the letters look the same, or their direction would jumble the line.
 */
const SPELLINGS: Record<string, string> = {
  // Latin letters that are no letter plus an accent, among them those of Azerbaijani and West African languages.
  ł: 'l', đ: 'd', ø: 'o', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i', þ: 'th', ð: 'd', ħ: 'h', ŧ: 't', ŋ: 'n',
  ə: 'e', ɓ: 'b', ɖ: 'd', ɗ: 'd', ɛ: 'e', ƒ: 'f', ɣ: 'g', ƙ: 'k', ɲ: 'n', ɔ: 'o', ʋ: 'v', ƴ: 'y',
  // Catalan: "Marcel·lí".
  'l·l': 'll',
  // Greek writes a sigma at the end of a word in another way, which it no longer is once the word goes on.
  ς: 'σ',
  // Cyrillic letters of Ukrainian, Kazakh, Kyrgyz, Tatar, Mongolian and Tajik that a Russian keyboard lacks.
  ґ: 'г', ә: 'а', ғ: 'г', қ: 'к', ң: 'н', ө: 'о', ұ: 'у', ү: 'у', һ: 'х', ҳ: 'х',
  // Armenian writes "ev" as one letter, or in capitals as two others.
  եւ: 'եվ',
  // Hebrew's own marks in abbreviations and foreign names, for which people type a quote or an apostrophe.
  '\u05f4': '"', '\u05f3': "'",
  // The yeh and the kaf of Persian and Urdu for the Arabic ones, a final yeh without its dots,
  '\u06cc': '\u064a', '\u0649': '\u064a', '\u06a9': '\u0643',
  // teh marbuta, and Urdu's and Kurdish's heh, for the Arabic heh, alef wasla for alef, and no line that only stretches a word.
  '\u0629': '\u0647', '\u06c1': '\u0647', '\u06d5': '\u0647', '\u0671': '\u0627', '\u0640': '',
  // Hindi's dot under letters of foreign words, often left out, and its nasal sign, for which a simpler one is usual.
  '\u093c': '', '\u0901': '\u0902',
};
const OTHER_SPELLING = new RegExp(Object.keys(SPELLINGS).join('|'), 'g');

/**
 * What people leave out when they type: accents, the vowel signs of Arabic and Hebrew, and characters that don't show. Not
 * the marks of other scripts, which make another word: without them, Hindi's "राम" and "रमा" would be the same, as would
 * Thai's "กิน" and "กัน", or Japanese's "ガス" and "カス" (U+3099 and U+309A).
 */
const OPTIONAL_MARK = /\p{DI}|(?![\u3099\u309a])(?=\p{M})[\p{sc=Inherited}\p{sc=Arabic}\p{sc=Hebrew}\p{sc=Syriac}\p{sc=Cyrillic}]/gu;

/** A hyphen, dash or, in Chinese and Japanese, middle dot that joins two words. */
const JOINING_MARK = /(?<=[\p{L}\p{N}\p{M}])[-\u2010-\u2015\u05be\u00b7\u2027\u30fb](?=[\p{L}\p{N}])/gu;

/** Text without accents, styled letters or typographic punctuation to fold, as most of an export is. */
const ASCII = /^[\0-\x7f]*$/;

/**
 * Lowercases text, strips accents ("Łódź" → "lodz") and what else people leave out or type otherwise in their language,
 * straightens apostrophes, takes hyphenated words apart ("Coca-Cola" → "coca cola") and writes out "&" between words
 * ("Marks & Spencer" → "marks and spencer") so searches match however names are typed.
 */
export function foldText(text: string): string {
  // Only a shortcut: the steps it skips leave ASCII as it is, but take most of the time a search does.
  const plain = ASCII.test(text) ? text.toLowerCase() : withoutAccents(text);
  return plain.replace(JOINING_MARK, ' ').replace(/\s+/g, ' ').trim().replace(/ &(?= |$)/g, ' and');
}

function withoutAccents(text: string): string {
  return straightApostrophes(text)
    // Before lowercasing: letters styled with Unicode's mathematical alphabets ("𝐉𝐨𝐡𝐧") have no lowercase of their own.
    .normalize('NFKD')
    .toLowerCase()
    .replace(OPTIONAL_MARK, '')
    .replace(OTHER_SPELLING, (spelling) => SPELLINGS[spelling]!)
    // A syllable of Korean is one character again: in parts, "이" would start "임" too, which is another name.
    .normalize('NFC');
}

/**
 * Text to look for words in, folded. Persian and some languages of India join the parts of a word with a character that
 * doesn't show (U+200C), which many leave out and some type a space for: such text is there in both ways.
 */
export function foldField(text: string): string {
  return foldText(text.includes('\u200c') ? `${text} ${text.replaceAll('\u200c', ' ')}` : text);
}

/** Letters people without them on the keyboard write as two, as do many who have them in their name: "Müller" is "Mueller". */
const WRITTEN_OUT: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ø: 'oe', å: 'aa' };

const writtenOut = (text: string): string =>
  ASCII.test(text) ? text : text.normalize('NFC').replace(/[äöüøå]/gi, (letter) => WRITTEN_OUT[letter.toLowerCase()]!);

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/**
 * Where a word starts: after what is no part of one, after a letter of a script without spaces between words ("IBM" in
 * "日本IBM"), and where Korean, whose names often go right after a foreign word or before one, starts or ends ("SK하이닉스").
 */
const WORD_START = new RegExp(
  String.raw`(?<![\p{L}\p{N}\p{M}])|(?<=[${UNSPACED_LETTERS}])|(?<=\p{sc=Hangul})(?!\p{sc=Hangul})|(?<!\p{sc=Hangul})(?=\p{sc=Hangul})`,
  'gu',
);
/** Text that starts with a symbol, or in a script without spaces between words, so where one starts can't be told. */
const STARTS_ANYWHERE = new RegExp(String.raw`^(?:[^\p{L}\p{N}\p{M}]|[${UNSPACED_LETTERS}])`, 'u');

/**
 * Whether `term` starts a word in `text` (both folded): "ing" finds "ing bank" but not "boeing", and "ey" finds "ey"
 * but not "disney", which plain substring matching would. A term that starts with a symbol ("@gmail"), or in a script without spaces
 * between words ("東京" in "株式会社東京電力"), may match anywhere.
 */
export function matchesWordStart(text: string, term: string): boolean {
  if (STARTS_ANYWHERE.test(term)) return text.includes(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    WORD_START.lastIndex = index;
    const start = WORD_START.exec(text)?.index;
    if (start === index) return true;
    // Within a word: on to the start of the next one. Trying each letter up to there would take a server minutes when a
    // cell and the term both repeat one letter for megabytes.
    index = start === undefined ? -1 : text.indexOf(term, start);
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
  [/\bvice presidents?\b|\bvps\b|\bv\.p\b\.?/g, 'vp '],
  [/\bsr\b\.?/g, 'senior '],
  [/\bjr\b\.?/g, 'junior '],
  // Written as one word or, once a hyphen is folded, as two; as two, "founder" finds a cofounder as well.
  [/\b(co(?=founder)|(?:front|back)(?=end\b)|full(?=stack\b))/g, '$1 '],
];

const commonSpelling = (title: string) => TITLE_SPELLINGS.reduce((text, [spelling, common]) => text.replace(spelling, common), title);

/** A position to look for {@link positionWords} in: as written and, so that either spelling finds the other, in its common one. */
export function foldPosition(position: string): string {
  const folded = foldField(position);
  const common = commonSpelling(folded);
  return common === folded ? folded : `${folded} ${common}`;
}

/** What stands between the words of a job title, also as a comma in Japanese (U+3001), and a comma and semicolon in Arabic. */
const BETWEEN_WORDS = /[\s,;|()/\u3001\u060c\u061b]+/;

/** The words of a job title (folded) that count when searching for it; the title itself when none does. */
export function positionWords(title: string): string[] {
  const words = commonSpelling(title).split(BETWEEN_WORDS).filter((word) => WORD_CHARACTER.test(word) && !FILLER_WORDS.has(word));
  return words.length > 0 ? words : [title];
}

/** The words of a job title to look for in {@link foldPosition}: like {@link positionWords}, but "recruiters" finds a recruiter. */
export const titleWords = (title: string): string[] => positionWords(title).map(singular);

/** A word without the s of its plural; left alone when short, as "AWS", or when it ends in two, as "business". */
const singular = (word: string): string => word.replace(/(?<=\p{L}{2}[^s])s$/u, '');

/** A script in which names are written as one word: 李小龙, 山田太郎, 김철수. */
const UNSPACED_NAME = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;

/** A mark in a name, or after an initial, that people leave out when they type: "O'Brien", "Jean-Luc", "J.R.". */
const MARK_IN_NAME = /(?<=[\p{L}\p{N}\p{M}])[.'\u2018\u2019\u02bb\u02bc\u2010-\u2015-]/gu;

/** The ways to write a person's name: as it is, without the marks in it, and with letters such as "ü" as two as well. */
function nameSpellings(name: string): string[] {
  const unmarked = name.replace(MARK_IN_NAME, '');
  return [...new Set([name, unmarked, writtenOut(unmarked)])];
}

/**
 * A name to look for words in, folded, in all its spellings and, in a script that takes no space between its parts, also as
 * one word. The family name comes first then, but some members enter the parts the other way round.
 */
function searchableName({ name, firstName, lastName }: Connection): string {
  const parts = UNSPACED_NAME.test(name) ? `${name} ${lastName}${firstName} ${firstName}${lastName}` : name;
  return nameSpellings(parts).map(foldField).join(' ');
}

/** Folded text as its words, without what stands between them; "&" is one, as in "AT&T", which some write "AT and T". */
const wordsOf = (folded: string): string[] => folded.replaceAll('&', ' and ').match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];

/** What kind of company it is, at the end of its name (folded, without periods). People leave that out, or write it in other ways. */
const LEGAL_FORM =
  /(?: and)? (?:inc|incorporated|corp|corporation|co|company|llc|llp|lp|(?:pvt |private )?(?:ltd|limited)|pty|pte|plc|gmbh|ag|kg|kgaa|se|sa|sas|sarl|srl|spa|sl|bv|nv|ab|as|a\/s|asa|aps|oy|oyj|sro|doo|ltda|sp z ?oo)$/;
/** The most of them in a row, as in "GmbH & Co. KG". */
const MAX_LEGAL_FORMS = 3;

/** Longer than names are. A file from a link can have megabytes in place of one, for which taking it apart takes a server seconds. */
const MAX_NAME_CHARACTERS = 100;

/** What two ways to write the name of one company (folded) have in common: its letters, without "The" and its legal form. */
function companyKey(folded: string): string {
  if (folded.length > MAX_NAME_CHARACTERS) return folded;
  let name = folded.replaceAll('.', '').replace(/[\s,]+/g, ' ').replace(/^the /, '');
  for (let left = MAX_LEGAL_FORMS; left > 0; left--) name = name.replace(LEGAL_FORM, '');
  return wordsOf(name).join('') || folded;
}

/** One way to write a name, folded and taken apart to compare it with another. */
interface Spelling {
  text: string;
  /** Its words as one, and where in that each of them starts or ends. */
  joined: string;
  bounds: number[];
  key: string;
}

function takeApart(text: string): Spelling {
  const words = text.length > MAX_NAME_CHARACTERS ? [] : wordsOf(text);
  let end = 0;
  return { text, joined: words.join(''), bounds: [0, ...words.map(({ length }) => (end += length))], key: companyKey(text) };
}

/**
 * Whether words of `name` that follow each other make up `typed` once neither has spaces or marks: "open ai" finds "openai", and
 * "jpmorgan" finds "j.p. morgan chase". They have to end where it does, or "ing" would find "in general". Text of several
 * words may also start a single one, as "jp morgan" does "jpmorganchase".
 */
function matchesJoined(name: Spelling, typed: Spelling): boolean {
  if (!typed.joined || !name.joined.includes(typed.joined)) return false;
  return name.bounds.some((start, index) => {
    const end = start + typed.joined.length;
    return name.joined.startsWith(typed.joined, start) && (name.bounds.includes(end) || (typed.bounds.length > 2 && end < name.bounds[index + 1]!));
  });
}

/** Gives a function that finds the companies among these connections that a text may mean, as the export writes them. */
export function companyFinder(connections: Connection[]): (typed: string) => Set<string> {
  const spellings = (name: string, fold: (text: string) => string) => Array.from(new Set([name, writtenOut(name)]), (spelling) => takeApart(fold(spelling)));
  const names = new Set(connections.flatMap(({ company }) => company || []));
  const companies = Array.from(names, (name) => ({ name, written: spellings(name, foldField) }));
  return (typed) => {
    const wanted = spellings(typed, foldText);
    const means = (name: Spelling) => wanted.some((text) => matchesWordStart(name.text, text.text) || name.key === text.key || matchesJoined(name, text));
    return new Set(companies.filter(({ written }) => written.some(means)).map(({ name }) => name));
  };
}

/** The most names to suggest for one that isn't there. */
const MAX_SIMILAR_NAMES = 5;

/** The most words to compare a text from: many times those in a network that have a part of it, but a file from a link can have millions. */
const MAX_COMPARED = 20_000;

/**
 * Gives a function that finds those of `names`, of people or companies, that are spelled nearly like a text, or have words in
 * a row that are: one letter apart, or two when it is long, as in "Goldmann Sachs". The nearest come first, and otherwise
 * those that do in `names`.
 */
export function similarFinder(names: string[]): (typed: string) => string[] {
  const candidates = Array.from(new Set(names), (name) => ({ name, ...takeApart(foldText(name)) }));
  return (typed) => {
    const wanted = companyKey(foldText(typed));
    // One letter makes another word of a short one.
    if (wanted.length < 4) return [];
    const most = wanted.length < 10 ? 1 : 2;
    // Of this many parts, that many edits leave at least one as it is, which rules out nearly every name at once.
    const size = Math.ceil(wanted.length / (most + 1));
    const parts = Array.from({ length: most + 1 }, (_, index) => wanted.slice(index * size, (index + 1) * size));
    let compared = 0;
    const similar = candidates.flatMap(({ name, joined, bounds }) => {
      if (compared >= MAX_COMPARED || !parts.some((part) => joined.includes(part))) return [];
      const starts = bounds.filter((start) => joined.length - start >= wanted.length - most);
      compared += starts.length;
      const counts = starts.map((start) => {
        const row = edits(wanted, joined.slice(start, start + wanted.length + most), most);
        return Math.min(...bounds.map((end) => row[end - start] ?? Infinity));
      });
      const count = Math.min(...counts);
      return count <= most ? [{ name, count }] : [];
    });
    return similar.sort((a, b) => a.count - b.count).slice(0, MAX_SIMILAR_NAMES).map(({ name }) => name);
  };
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
  const names = nameSpellings(query).map(foldText);
  const companies = companyFinder(connections)(query);
  // Of the address, only what names the member: "linkedin" is in everyone's.
  const others = ({ email, profileUrl }: Connection) => [email, profileUrl && profileName(profileUrl)].flatMap((field) => field || []);
  const asWritten = connections.filter((connection) => {
    const { company, position } = connection;
    const name = searchableName(connection);
    return (
      names.some((words) => matchesWords(name, words)) ||
      (company !== undefined && companies.has(company)) ||
      others(connection).concat(position ?? []).some((field) => matchesWordStart(foldField(field), text))
    );
  });
  if (asWritten.length > 0) return asWritten;
  const words = positionWords(text);
  return connections.filter((connection) => {
    const fields = [searchableName(connection), ...others(connection).concat(connection.company ?? []).map(foldField)];
    const position = foldPosition(connection.position ?? '');
    return words.every((word) => fields.some((field) => matchesWordStart(field, word)) || matchesWordStart(position, singular(word)));
  });
}

/**
 * Counts connections per company, most first. Spellings that differ only in case, accents, spacing, punctuation or legal form
 * ("Acme" and "ACME, Inc.") are one company, shown under its most common spelling. Connections without a company are not counted.
 */
export function countCompanies(connections: Connection[]): Array<{ company: string; count: number }> {
  const names = connections.flatMap(({ company }) => company || []);
  return [...Map.groupBy(names, (name) => companyKey(foldText(name))).values()]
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
