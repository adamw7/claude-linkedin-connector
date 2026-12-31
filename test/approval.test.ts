import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server';
import type { Wording } from '../src/mcp/wording/index.js';
import { describe, expect, it } from 'vitest';
import { ApprovalNeeded, askedBy, confirmationCode, throughApp, withNotes } from '../src/mcp/approval.js';
import { WORDINGS, wordingFor } from '../src/mcp/wording/index.js';
import { TEXT_ISSUES } from '../src/linkedin/text.js';

const { en, de } = WORDINGS;

describe('who asks the user', () => {
  it.each([
    ['app', { elicitation: { form: {} } }],
    ['app', { elicitation: { form: {}, url: {} } }],
    // One that doesn't say how it can ask means a form.
    ['app', { elicitation: {} }],
    ['claude', { elicitation: { url: {} } }],
    ['claude', {}],
    ['claude', undefined],
  ])('is the %s for a client with %j', (by, capabilities) => {
    expect(askedBy(capabilities)).toBe(by);
  });
});

it('puts notes after the question', () => {
  expect(withNotes(en, 'Publish it?', [])).toBe('Publish it?');
  expect(withNotes(en, 'Publish it?', ['One.', 'Two.'])).toBe('Publish it?\n\nNote: One.\n\nNote: Two.');
  expect(withNotes(de, 'Veröffentlichen?', ['Eins.'])).toBe('Veröffentlichen?\n\nHinweis: Eins.');
});

describe('the code Claude passes on', () => {
  const code = confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file', 'ada');

  it('stands for one tool, its arguments, what they lead to and who acts', () => {
    expect(code).toMatch(/^[0-9a-f]{16}$/);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file', 'ada')).toBe(code);
    expect(confirmationCode('key', 'linkedin_edit_post', { text: 'Hi' }, 'a file', 'ada')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi!' }, 'a file', 'ada')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'another file', 'ada')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file', 'grace')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file', undefined)).not.toBe(code);
  });

  it('takes the key to make, so that a page cannot come with it', () => {
    expect(confirmationCode('another key', 'linkedin_create_post', { text: 'Hi' }, 'a file', 'ada')).not.toBe(code);
  });
});

describe('approval in the app', () => {
  /** What a call that comes with `state`, but no answer, is told. */
  async function asked(state: string | undefined, question = 'Delete it?', words = en as Wording): Promise<InputRequiredResult> {
    const ctx = { mcpReq: { inputResponses: undefined, requestState: () => state } } as unknown as ServerContext;
    const approve = throughApp(ctx, 'linkedin_delete_post', { post: 'urn:li:share:1' });
    const error = await approve(words, question).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApprovalNeeded);
    return (error as ApprovalNeeded).result as InputRequiredResult;
  }
  /** What the app shows for `question`. */
  const shown = async (question: string, state?: string) => {
    const { inputRequests } = await asked(state, question);
    return (inputRequests!.approval as { params: { message: string } }).params.message;
  };

  it('is not given by a call that comes with what was asked, but no answer', async () => {
    const first = await asked(undefined);
    expect(first.inputRequests).toMatchObject({ approval: { params: { message: 'Delete it?' } } });
    // The same question again, as nothing has changed.
    expect(await asked(first.requestState)).toEqual(first);
  });

  it('is asked for in 4,000 characters, all that Claude shows, and says first how many more there are', async () => {
    const cutOff = (missing: string) => `This is too long to show in full: the last ${missing} characters are missing. To check them first, decline and ask Claude for them.\n\n`;
    expect(await shown('x'.repeat(4000))).toBe('x'.repeat(4000));
    // 128 characters say so when it is this long, and one shows where it is cut off.
    expect(await shown('x'.repeat(4001))).toBe(`${cutOff('130')}${'x'.repeat(3871)}…`);
    const long = await shown('x'.repeat(5000));
    expect(long).toBe(`${cutOff('1,129')}${'x'.repeat(3871)}…`);
    expect(long).toHaveLength(4000);
    // Never half an emoji, which would show as a broken character.
    expect(await shown(`x${'🎨'.repeat(2500)}`)).toBe(`${cutOff('1,130')}x${'🎨'.repeat(1935)}…`);
    expect(await shown('🎨'.repeat(2500))).toBe(`${cutOff('1,130')}${'🎨'.repeat(1935)}…`);
  });

  it('is asked for in the language of the user, whatever was missing or has changed', async () => {
    const first = await asked(undefined, 'x'.repeat(12_000), de);
    const { params } = first.inputRequests!.approval as { params: { message: string; requestedSchema: object } };
    // Room is kept for the most digits.
    expect(params.message.length).toBeGreaterThan(3990);
    expect(params.message.length).toBeLessThanOrEqual(4000);
    expect(params.message).toMatch(/^Das ist zu lang, um es ganz anzuzeigen: Die letzten 8\.\d{3} Zeichen fehlen\./);
    expect(params.requestedSchema).toMatchObject({ properties: { approve: { title: 'Ja, ausführen', description: 'Solange das nicht eingeschaltet ist, passiert auf LinkedIn nichts.' } } });
    const again = await asked('another question', 'Löschen?', de);
    expect((again.inputRequests!.approval as { params: { message: string } }).params.message).toBe(`${de.changed}\n\nLöschen?`);
  });

  it('is asked for again in as many characters', async () => {
    const changed = 'This has changed since you were asked: please check it again. If it keeps changing, use a saved file, not a link.\n\n';
    const fits = 'x'.repeat(4000 - changed.length);
    expect(await shown(fits, 'another')).toBe(changed + fits);
    const long = await shown(`${fits}x`, 'another');
    expect(long).toHaveLength(3998);
    expect(long).toMatch(/^This is too long to show in full: the last 130 characters are missing\. .*\n\nThis has changed since you were asked: .*\n\nx+…$/);
  });
});

describe('the wording of the questions', () => {
  it.each([
    ['de', 'de'], ['de-AT', 'de'], ['DE_ch', 'de'], ['pt_BR', 'pt'], ['EN', 'en'], ['en-US', 'en'],
    // None there is wording for.
    ['ja_JP', 'en'], ['deu', 'en'], ['', 'en'], ['__proto__', 'en'], ['to', 'en'], [undefined, 'en'],
  ] as const)('for %s is in %s', (language, expected) => {
    expect(wordingFor(language)).toBe(WORDINGS[expected]);
  });

  /** The same for the pages of a remote server: every text there is, whatever it is in. */
  const onPages = (value: unknown, path: string): Array<[string, string]> => {
    if (typeof value === 'string') return [[path, value]];
    if (typeof value === 'function') return [[path, (value as (text: string) => string)('<TEXT>')]];
    return Object.entries(value as object).flatMap(([key, nested]) => onPages(nested, `${path}.${key}`));
  };
  /** All a wording can say, by what it is for. */
  const said = (words: Wording): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(words).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    ...Object.fromEntries(Object.entries(words.issues).map(([issue, text]) => [`issues.${issue}`, text])),
    cutOff: words.cutOff('<N>'), note: words.note('<TEXT>'), page: words.page('<NAME>', '<URL>'), 'page without a name': words.page(undefined, '<URL>'),
    publish: words.publish('<AS>'), comment: words.comment('<AS>'), reply: words.reply('<AS>'), editComment: words.editComment('<ID>', '<AS>'), deleteComment: words.deleteComment('<ID>', '<AS>'),
    commentsOff: words.commentsOff('<AS>'), commentsOn: words.commentsOn('<AS>'),
    'react to a post': words.react('post', 'love', '<AS>'), 'react to a comment': words.react('comment', 'love', '<AS>'), 'take back from a post': words.takeBackReaction('post', '<AS>'), 'take back from a comment': words.takeBackReaction('comment', '<AS>'),
    changes: words.changes('<WHAT>'), added: words.added('<WORDS>'), removed: words.removed('<WORDS>'), converted: words.converted('<FROM>', '<TO>'), from: words.from('<PLACES>'),
    'one other place': words.otherPlaces(1), 'other places': words.otherPlaces(7), titled: words.titled('<TITLE>'), withImage: words.withImage('<FILE>'), withImages: words.withImages(7, '<PLACES>', '<FILES>'),
    withDocument: words.withDocument('<FILE>'), withVideo: words.withVideo('<FILE>', '<EXTRAS>'), 'video alone': words.withVideo('<FILE>', ''), captions: words.captions('<FILE>'), thumbnail: words.thumbnail('<FILE>'),
    'poll for a day': words.withPoll(1, '<QUESTION>', '<OPTIONS>'), withPoll: words.withPoll(7, '<QUESTION>', '<OPTIONS>'), repost: words.repost('<URL>'), withLink: words.withLink('<LINK>', '<IMAGE>'), 'link without an image': words.withLink('<LINK>', undefined),
    ...Object.fromEntries(onPages(words.pages, 'pages')),
    'one image described': words.imageDescribed(undefined, '<TEXT>'), imageDescribed: words.imageDescribed(7, '<TEXT>'), linkDescribed: words.linkDescribed('<TEXT>'),
  });
  const english = said(en);
  /** What must not get lost in a translation: what is filled in, and numbers. */
  const filledIn = (text: string) => (text.match(/<[A-Z]+>|7|36|client_id|redirect_uri|JavaScript|localhost|HTTP|LinkedIn/g) ?? []).sort();

  it.each(Object.entries(WORDINGS).filter(([language]) => language !== 'en'))('says in %s all that the English one does', (code, words) => {
    const translated = said(words);
    expect(Object.keys(translated)).toEqual(Object.keys(english));
    for (const [what, text] of Object.entries(translated)) {
      // What comes before a sentence in English isn't needed in that.
      if (what === 'pages.upload.cantUse') expect(english[what]).toBe('');
      expect(text, what).toMatch(/\S/);
      // The issues have nothing to fill in, and the English ones tell Claude how to write a tag.
      if (!what.startsWith('issues.')) expect(filledIn(text), what).toEqual(filledIn(english[what]!));
      // Some words are the same in both, but no whole sentence is.
      if (english[what]!.length > 30) expect(text, what).not.toBe(english[what]);
    }
    // Numbers are written its way too.
    expect(new Intl.Locale(words.language).language).toBe(code);
    // The examples of Markdown show which one is meant.
    for (const [issue, sign] of [['asteriskBold', '**'], ['underscoreBold', '__'], ['strikethrough', '~~'], ['heading', '# '], ['divider', '---'], ['code', '`'], ['link', ']('], ['commentTag', '@[']] as const) {
      expect(words.issues[issue], issue).toContain(sign);
      expect(TEXT_ISSUES[issue]).toContain(sign);
    }
  });
});
