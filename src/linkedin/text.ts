/**
 * LinkedIn post text uses the "little text" format, in which these
 * characters are markup. They must be backslash-escaped to appear literally;
 * left unescaped, LinkedIn can silently truncate the text at the first one.
 */
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

/** A tag body containing at least one letter, e.g. `AI` or `2026goals` (but not `1`). */
const TAG_BODY = /^[\p{L}\p{N}]*\p{L}/u;

/** How to write a company tag, for messages and tool descriptions. */
export const COMPANY_TAG_FORMAT = '@[Page name](urn:li:organization:<ID>)';

/**
 * A `#` that is part of a word or URL rather than the start of a hashtag. The letter before it may have marks of its own
 * ("दी"), unlike an emoji such as 1️⃣, whose marks (U+FE0F, U+20E3) make a picture of a digit.
 */
const HASH_IN_WORD = /(?<=[\p{L}\p{N}_&#/\\](?:(?![\ufe0f\u20e3])\p{M})*)#/uy;

/** Converts plain text into LinkedIn little text that renders exactly as written; `#tag` stays a hashtag. */
function escapeLittleText(text: string): string {
  return text.replace(RESERVED, (ch: string, index: number) => (ch === '#' && startsHashtag(text, index) ? ch : `\\${ch}`));
}

/**
 * A company tag as written in a post's text: `@[Page name](urn:li:organization:123)`, or with just the number.
 * A name can have brackets in it, as in "[24]7.ai", if each is closed. One that starts or ends with a space is no tag.
 */
const COMPANY_TAG = /@\[(?=\S)((?:[^[\]\n]|\[[^[\]\n]*\])+)(?<=\S)\]\((?:urn:li:organization:)?(\d+)\)/g;

/** Converts the text of a post like {@link escapeLittleText}, but company tags stay tags. That of a comment is plain text, and is sent as it is. */
export function escapePostText(text: string): string {
  let result = '';
  let end = 0;
  for (const match of text.matchAll(COMPANY_TAG)) {
    const name = match[1]!.replace(RESERVED, '\\$&');
    result += `${escapeLittleText(text.slice(end, match.index))}@[${name}](urn:li:organization:${match[2]})`;
    end = match.index + match[0].length;
  }
  return result + escapeLittleText(text.slice(end));
}

/** The tag of a company, as {@link escapePostText} takes it. */
export const companyTag = (name: string, organization: string): string => `@[${name}](${organization})`;

/** The companies a post's text tags. */
export function companyTags(text: string): Array<{ name: string; organization: string }> {
  return Array.from(text.matchAll(COMPANY_TAG), (match) => ({ name: match[1]!, organization: `urn:li:organization:${match[2]}` }));
}

/** How much of a post LinkedIn shows before "…more": about three lines, or as many characters as fit on them. That isn't documented, and depends on the screen. */
const OPENING_LINES = 3;
const OPENING_CHARACTERS = 200;

/** The start of a post's text, which is all that readers see of it until they choose "…more"; undefined when that is all of it. */
export function opening(text: string): string | undefined {
  const shown = text.replace(COMPANY_TAG, '$1').replaceAll('\r\n', '\n').trimEnd();
  const lines = shown.split('\n').slice(0, OPENING_LINES).join('\n');
  const characters = [...lines];
  // Not in the middle of a word, except in one that goes on and on, as in Chinese.
  const start = characters.length <= OPENING_CHARACTERS ? lines : characters.slice(0, OPENING_CHARACTERS).join('').replace(/(?<=\S.*)\s+\S{0,30}$/su, '');
  return start.length < shown.length ? start.trimEnd() : undefined;
}

/** What little text has besides words: an escaped character, a hashtag in the form LinkedIn writes it in, or the tag of a company or member. */
const LITTLE_MARKUP = /\\([\\|{}@[\]()<>#*_~])|\{hashtag\|\\?([#＃])\|((?:[^\\}]|\\.)*)\}|@\[((?:[^\\\]]|\\.)*)\]\((urn:li:[^)\s]+)\)/gsu;
const unescape = (text: string) => text.replace(/\\(.)/gsu, '$1');

/**
 * The text of a post as LinkedIn's API gives it, in the form the tools take one: the reverse of {@link escapePostText}. `tagsMembers` when it
 * tags people, who are then only named: the connector can't tag them, so publishing the text again would lose that.
 */
export function plainPostText(little: string): { text: string; tagsMembers: boolean } {
  let tagsMembers = false;
  const text = little.replace(LITTLE_MARKUP, (_markup, escaped?: string, sign?: string, tag?: string, name?: string, urn?: string) => {
    if (escaped !== undefined) return escaped;
    if (sign !== undefined) return sign + unescape(tag!);
    if (urn!.startsWith('urn:li:organization:')) return `@[${unescape(name!)}](${urn})`;
    tagsMembers = true;
    return unescape(name!);
  });
  return { text, tagsMembers };
}

function startsHashtag(text: string, index: number): boolean {
  HASH_IN_WORD.lastIndex = index;
  if (HASH_IN_WORD.test(text)) return false;
  return TAG_BODY.test(text.slice(index + 1, index + 101));
}

/** The letters of scripts that write words without spaces between them, for a character class in a regular expression with the `u` flag. */
export const UNSPACED_LETTERS = String.raw`\p{sc=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}`;

/** The encoding a byte order mark at the start of a file or page stands for. */
export function markedEncoding(data: Buffer): string | undefined {
  const mark = data.toString('hex', 0, 3);
  if (mark === 'efbbbf') return 'utf-8';
  if (mark.startsWith('feff')) return 'utf-16be';
  return mark.startsWith('fffe') ? 'utf-16le' : undefined;
}

/** Typographic apostrophes as the one on a keyboard: people type "O'Brien", but profiles and file names often have "O’Brien". */
export function straightApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u02bb\u02bc]/g, "'");
}

const HAS_UNSPACED = new RegExp(`[${UNSPACED_LETTERS}]`, 'u');
/** Finds the words where no spaces do, by a dictionary; which one goes by the script, not by this locale. */
const createSegmenter = () => new Intl.Segmenter('en', { granularity: 'word' });
/** Made for the first text that needs it: that reads the dictionaries, for which every start of the connector would wait. */
let segmenter: Intl.Segmenter | undefined;

/** A word, and whether there is a space before it (or it is the first). */
type Word = { text: string; spaced: boolean };

const splitWords = (text: string): Word[] =>
  text.split(/\s+/).filter(Boolean).flatMap((word) =>
    HAS_UNSPACED.test(word)
      ? Array.from((segmenter ??= createSegmenter()).segment(word), ({ segment, index }) => ({ text: segment, spaced: index === 0 }))
      : [{ text: word, spaced: true }],
  );

const joinWords = (words: Word[]) => words.map(({ text, spaced }) => (spaced ? ` ${text}` : text)).join('').trim();

/** What turns `before` into `after`, in order: the words replaced, added or removed in each place. How they are spaced doesn't count. */
export function wordChanges(before: string, after: string): Array<{ removed: string; added: string }> {
  const [fromWords, toWords] = [splitWords(before), splitWords(after)];
  const [from, to] = [fromWords, toWords].map((words) => words.map(({ text }) => text)) as [string[], string[]];
  // For each pair of places, the most words the rest of both texts have in common in the same order.
  const common = Array.from({ length: from.length + 1 }, () => new Uint16Array(to.length + 1));
  for (let i = from.length - 1; i >= 0; i--) {
    for (let j = to.length - 1; j >= 0; j--) {
      common[i]![j] = from[i] === to[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const changes: Array<{ removed: string; added: string }> = [];
  for (let i = 0, j = 0; i < from.length || j < to.length; i++, j++) {
    const [start, startAfter] = [i, j];
    while ((i < from.length || j < to.length) && from[i] !== to[j]) {
      if (j === to.length || (i < from.length && common[i + 1]![j]! >= common[i]![j + 1]!)) i++;
      else j++;
    }
    if (i > start || j > startAfter) changes.push({ removed: joinWords(fromWords.slice(start, i)), added: joinWords(toWords.slice(startAfter, j)) });
  }
  return changes;
}

/**
 * How many letters have to be added, removed or replaced to turn `from` into each start of `to`: at index n, into its first
 * n letters. Infinity where that is more than `most`, which saves nearly all of the work.
 */
export function edits(from: string, to: string, most = Infinity): number[] {
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  let next = [...row];
  for (let i = 1; i <= from.length; i++) {
    // Starts of `to` that are longer or shorter than this need more letters added or removed already.
    const [first, last] = [Math.max(0, i - most), Math.min(to.length, i + most)];
    let least = Infinity;
    for (let j = first; j <= last; j++) {
      const added = j > first ? next[j - 1]! + 1 : Infinity;
      const replaced = j > 0 ? row[j - 1]! + (from[i - 1] === to[j - 1] ? 0 : 1) : Infinity;
      const removed = j < i + most ? row[j]! + 1 : Infinity;
      least = Math.min(least, (next[j] = Math.min(added, removed, replaced)));
    }
    if (least > most) return row.fill(Infinity);
    [row, next] = [next, row];
  }
  return row.map((count, j) => (count > most || Math.abs(from.length - j) > most ? Infinity : count));
}

/** Ways LinkedIn shows plain text differently than its author probably meant. */
export type TextIssue =
  | 'asteriskBold' | 'underscoreBold' | 'italics' | 'strikethrough' | 'link' | 'code' | 'heading' | 'table' | 'divider'
  | 'postMention' | 'commentMention' | 'postTag' | 'commentTag';

/** Markdown, by what LinkedIn doesn't make of it. */
const MARKDOWN: Array<[RegExp, TextIssue]> = [
  // As in Markdown, the asterisks must hug the text: "x ** 2 + y ** 2" is arithmetic, not bold.
  [/\*\*(?=\S)[^*\n]+(?<=\S)\*\*/, 'asteriskBold'],
  // A lowercase name between the underscores is more likely code, such as Python's __init__.
  [/(?<![\p{L}\p{N}_/@#])__(?![a-z0-9]+__)(?=\S)[^_\n]+(?<=\S)__(?![\p{L}\p{N}_])/u, 'underscoreBold'],
  // Around whole words only: "Prices* and terms*" has footnotes, and "snake_case_name" is a name.
  [/(?<![\p{L}\p{N}*_/@#])([*_])(?=\S)[^*_\n]+(?<=\S)\1(?![\p{L}\p{N}*_])/u, 'italics'],
  [/~~(?=\S)[^~\n]+(?<=\S)~~/, 'strikethrough'],
  [/\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/, 'link'],
  [/`[^`\n]+`|```/, 'code'],
  [/^#{1,6} /m, 'heading'],
  // The line under a table's header, such as |---|:--:|.
  [/^(?=.*\|)(?=.*--)[|:\- \t]+$/m, 'table'],
  // Exactly three: a longer line of dashes is one people draw in plain text.
  [/^(?:---|\*\*\*|___)[ \t]*$/m, 'divider'],
];

const NO_MENTIONS = '@mentions don\'t tag anyone: "@Name" shows as plain text and nobody is notified.';

/** What to say about each issue; to the user in other languages too, see src/mcp/wording. */
export const TEXT_ISSUES: Record<TextIssue, string> = {
  asteriskBold: 'The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.',
  underscoreBold: 'The text uses Markdown bold (__like this__), which LinkedIn shows literally, underscores and all.',
  italics: 'The text uses Markdown italics (*like this* or _like this_), which LinkedIn shows literally, asterisks or underscores and all.',
  strikethrough: 'The text uses Markdown strikethrough (~~like this~~), which LinkedIn shows literally, tildes and all.',
  link: 'The text has a Markdown link ([text](url)), which LinkedIn shows literally. Write the URL out instead: LinkedIn makes it clickable.',
  code: 'The text uses Markdown code (`like this`), which LinkedIn shows literally, backticks and all.',
  heading: 'A line starts with "# ", a Markdown heading, which LinkedIn shows literally.',
  table: 'The text has a Markdown table, which LinkedIn shows literally, bars and dashes and all. Use short lines or an image instead.',
  divider: 'A line is just "---", a Markdown divider, which LinkedIn shows literally. An empty line separates parts too.',
  postMention: `${NO_MENTIONS} Only companies can be tagged, written as ${COMPANY_TAG_FORMAT}.`,
  commentMention: NO_MENTIONS,
  postTag: `The text has a tag LinkedIn shows literally, brackets and all: only companies can be tagged, written as ${COMPANY_TAG_FORMAT}.`,
  commentTag: "Comments can't tag anyone: a tag such as @[Name](…) shows literally, brackets and all. Write just the name.",
};

/** The issues of a text, e.g. Markdown written out of habit. A post can tag companies, a comment can't. */
export function textIssues(written: string, kind: 'post' | 'comment'): TextIssue[] {
  // What a tag becomes is the name in it, which is no Markdown or mention itself.
  const text = kind === 'post' ? written.replace(COMPANY_TAG, 'Page') : written;
  const issues = MARKDOWN.filter(([pattern]) => pattern.test(text)).map(([, issue]) => issue);
  // Not e-mail addresses or URLs: the @ must not follow a letter, digit, dot, underscore or slash.
  if (/(?<![\p{L}\p{N}._/])@[\p{L}\p{N}_]/u.test(text)) issues.push(kind === 'post' ? 'postMention' : 'commentMention');
  if (/@\[[^\]\n]*\]/.test(text)) issues.push(kind === 'post' ? 'postTag' : 'commentTag');
  return issues;
}

/** The same in words, for Claude. */
export const textWarnings = (written: string, kind: 'post' | 'comment'): string[] => textIssues(written, kind).map((issue) => TEXT_ISSUES[issue]);
