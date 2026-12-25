import { describe, expect, it } from 'vitest';
import { companyTags, escapeLittleText, escapePostText, textWarnings } from '../src/linkedin/text.js';

describe('escapeLittleText', () => {
  it('leaves ordinary text, emoji and line breaks untouched', () => {
    const text = 'Shipped v2 today! 🚀\n\nThanks everyone, "quotes" & apostrophes\' too.';
    expect(escapeLittleText(text)).toBe(text);
  });

  it('escapes every reserved character', () => {
    expect(escapeLittleText('a (b) [c] {d} <e> | @f *g* _h_ ~i~ \\j')).toBe(
      'a \\(b\\) \\[c\\] \\{d\\} \\<e\\> \\| \\@f \\*g\\* \\_h\\_ \\~i\\~ \\\\j',
    );
  });

  it('keeps hashtags clickable', () => {
    expect(escapeLittleText('Loving #TypeScript and #AI.\n#2026goals')).toBe('Loving #TypeScript and #AI.\n#2026goals');
  });

  it('escapes # when it is not a hashtag', () => {
    expect(escapeLittleText('C# rocks, we are #1, see https://example.com/page#intro')).toBe(
      'C\\# rocks, we are \\#1, see https://example.com/page\\#intro',
    );
    expect(escapeLittleText('# heading')).toBe('\\# heading');
    expect(escapeLittleText('##double')).toBe('\\#\\#double');
  });

  it('treats hashtags after punctuation as hashtags', () => {
    expect(escapeLittleText('(#ai)')).toBe('\\(#ai\\)');
  });
});

describe('textWarnings', () => {
  it('has nothing to say about plain text, hashtags, e-mail addresses and handles in URLs', () => {
    expect(textWarnings('Shipped v2! 🚀\n\n- faster\n- smaller\n\n#launch #1 priority, write to ada@example.com or see https://x.com/@ada', 'comment')).toEqual([]);
    expect(textWarnings('2 * 3 = 6, snake_case, __init__ and a [note] (aside)', 'comment')).toEqual([]);
  });

  it('flags Markdown that LinkedIn would show literally', () => {
    expect(textWarnings('This is **big** news', 'comment')).toEqual([
      'The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.',
    ]);
    expect(textWarnings('Read [the post](https://example.com/post).', 'comment')).toEqual([
      'The text has a Markdown link ([text](url)), which LinkedIn shows literally. Write the URL out instead: LinkedIn makes it clickable.',
    ]);
    expect(textWarnings('Read [the post](http://example.com/post).', 'comment')).toHaveLength(1);
    const code = ['The text uses Markdown code (`like this`), which LinkedIn shows literally, backticks and all.'];
    expect(textWarnings('Run `npm install` first', 'comment')).toEqual(code);
    expect(textWarnings('Try:\n```\nnpm install\n```', 'comment')).toEqual(code);
    expect(textWarnings('Intro\n## Results\nGood', 'comment')).toEqual(['A line starts with "# ", a Markdown heading, which LinkedIn shows literally.']);
  });

  it.each([
    ['bold across a line break', 'Not **this\nline** at all'],
    ['spaced-out asterisks', 'x ** 2 + y ** 2 = r ** 2'],
    ['asterisks before a space', 'Rated ** by critics, ** by fans'],
    ['a lone backtick', 'The ` key,\nor the ` one'],
    ['a heading marker without a space', '#1 priority\n##Results'],
    ['seven hashes', '####### Not a heading'],
    ['an indented line', 'List:\n  first\n  second'],
    ['a Markdown link to something other than a web page', 'See [notes](notes.md) and [mail](mailto:ada@example.com)'],
  ])('does not flag %s', (_name, text) => {
    expect(textWarnings(text, 'comment')).toEqual([]);
  });

  it.each([
    ['bold between words', 'This**really**works'],
    ['bold on its own line', '**Results**\nUp 20%'],
    ['a heading on the first line', '# Launch'],
    ['a sixth-level heading', 'Intro\n###### Details'],
  ])('flags %s', (_name, text) => {
    expect(textWarnings(text, 'comment')).toHaveLength(1);
  });

  it.each(['ada@example.com', 'room4@office', 'the end.@Grace', 'snake_@case', 'https://x.com/@ada', '@ alone', 'just @'])(
    'does not take %s for an @mention',
    (text) => {
      expect(textWarnings(text, 'comment')).toEqual([]);
    },
  );

  it('flags @mentions, which cannot tag anyone', () => {
    const mention = '@mentions don\'t tag anyone: "@Name" shows as plain text and nobody is notified.';
    expect(textWarnings('Thanks @Grace for the help', 'comment')).toEqual([mention]);
    expect(textWarnings('@Łukasz did it', 'comment')).toEqual([mention]);
  });
});

describe('company tags', () => {
  it('keeps tags in a post, with their names escaped, and escapes everything else', () => {
    expect(escapePostText('(Hi) @[Acme (UK) #1](urn:li:organization:42) & @[Łódź_Labs](7)! *Thanks* @Grace #ai')).toBe(
      '\\(Hi\\) @[Acme \\(UK\\) \\#1](urn:li:organization:42) & @[Łódź\\_Labs](urn:li:organization:7)! \\*Thanks\\* \\@Grace #ai',
    );
    expect(escapePostText('No (tags)')).toBe('No \\(tags\\)');
    expect(escapePostText('@[A](1)@[B](2)')).toBe('@[A](urn:li:organization:1)@[B](urn:li:organization:2)');
  });

  it('lists the companies a text tags', () => {
    expect(companyTags('With @[Acme Corp](urn:li:organization:42) and @[X](7).')).toEqual([
      { name: 'Acme Corp', organization: 'urn:li:organization:42' },
      { name: 'X', organization: 'urn:li:organization:7' },
    ]);
    expect(companyTags('With Acme')).toEqual([]);
  });

  const notATag =
    'The text has a tag LinkedIn shows literally, brackets and all: only companies can be tagged, written as @[Page name](urn:li:organization:<ID>).';

  it.each([
    ['a person', '@[Grace](urn:li:person:abc)'],
    ['no ID', '@[Acme]'],
    ['a name for an ID', '@[Acme](acme)'],
    ['no name', '@[](42)'],
    ['a space before the name', '@[ Acme](42)'],
    ['a space after the name', '@[Acme ](42)'],
  ])('shows a tag with %s literally, and says so', (_name, text) => {
    expect(escapePostText(text)).toBe(escapeLittleText(text));
    expect(companyTags(text)).toEqual([]);
    expect(textWarnings(text, 'post')).toEqual([notATag]);
  });

  it('has nothing to say about tags in posts, but sees Markdown and mentions around them', () => {
    expect(textWarnings('Thanks @[Acme](42)!', 'post')).toEqual([]);
    expect(textWarnings('Thanks @[**Acme**](42)', 'post')).toEqual([]);
    expect(textWarnings('**@[Acme](42)**', 'post')).toEqual(['The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.']);
    expect(textWarnings('@[Acme](42) and @Grace', 'post')).toEqual([
      '@mentions don\'t tag anyone: "@Name" shows as plain text and nobody is notified. Only companies can be tagged, written as @[Page name](urn:li:organization:<ID>).',
    ]);
  });

  it('says that comments have no tags', () => {
    expect(textWarnings('Thanks @[Acme](42)', 'comment')).toEqual([
      "Comments can't tag anyone: a tag such as @[Name](…) shows literally, brackets and all. Write just the name.",
    ]);
  });
});
