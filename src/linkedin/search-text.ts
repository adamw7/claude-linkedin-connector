import { straightApostrophes, UNSPACED_LETTERS } from './text.js';

// Finding what people look for in text that others wrote: both are folded first, so that they match however each of them types.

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

/**
 * A hyphen, dash or, in Chinese and Japanese, middle dot that joins two words. What is before it is only looked at once there is one:
 * the other way round, that would be done for each character of an export.
 */
const JOINING_MARK = /[-\u2010-\u2015\u05be\u00b7\u2027\u30fb](?<=[\p{L}\p{N}\p{M}].)(?=[\p{L}\p{N}])/gu;

/** Whitespace that isn't just one space already, as nearly all is. */
const WIDE_SPACE = /[^\S ]\s*| \s+/g;

/** Text without accents, styled letters or typographic punctuation to fold, as most of an export is. */
export const ASCII = /^[\0-\x7f]*$/;

/**
 * Lowercases text, strips accents ("Łódź" → "lodz") and what else people leave out or type otherwise in their language,
 * straightens apostrophes, takes hyphenated words apart ("Coca-Cola" → "coca cola") and writes out "&" between words
 * ("Marks & Spencer" → "marks and spencer") so searches match however names are typed.
 */
export function foldText(text: string): string {
  // Only a shortcut: the steps it skips leave ASCII as it is, but take most of the time a search does.
  const plain = ASCII.test(text) ? text.toLowerCase() : withoutAccents(text);
  return plain.replace(JOINING_MARK, ' ').replace(WIDE_SPACE, ' ').trim().replace(/ &(?= |$)/g, ' and');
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

/** Whether `text`, as somebody wrote it, has each word of `query` (folded), in any order. Any text does when `query` is empty: long ones take a while to fold. */
export const hasWords = (text: string, query: string): boolean => query === '' || matchesWords(foldField(text), query);
