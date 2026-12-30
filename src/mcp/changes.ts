import { wordChanges } from '../linkedin/text.js';
import type { Wording } from './wording/index.js';

/** With more changes, or longer ones, the text is as good as new, and a list of them no help in checking it. */
const MAX_LISTED_CHANGES = 5;
const MAX_CHANGES_CHARACTERS = 400;

const RIGHT_TO_LEFT = /[\p{sc=Hebrew}\p{sc=Arabic}\p{sc=Syriac}\p{sc=Thaana}\p{sc=Nko}\p{sc=Adlam}]/u;

/** Words in quotes. Those written from right to left are isolated: "old" → "new" would else read as one phrase of theirs, with the new words first. */
const quoted = (words: string) => (RIGHT_TO_LEFT.test(words) ? `"\u2068${words}\u2069"` : `"${words}"`);

/**
 * What an edit changes, for the question whether to make it: in a long text, nobody finds the one word that is different.
 * `before` is only what the connector knows the post or comment to say, as it may have been edited on LinkedIn since. Empty when that
 * is nothing, or too much changes.
 */
export function describeChanges(words: Wording, before: string | undefined, after: string): string {
  if (before === undefined) return '';
  const changes = wordChanges(before, after);
  const listed = changes.map(({ removed, added }) => (!removed ? words.added(quoted(added)) : !added ? words.removed(quoted(removed)) : `${quoted(removed)} → ${quoted(added)}`)).join(', ');
  if (changes.length > MAX_LISTED_CHANGES || listed.length > MAX_CHANGES_CHARACTERS) return '';
  return `${words.changes(listed || (before === after ? words.noChanges : words.onlySpacing))}\n\n`;
}
