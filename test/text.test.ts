import { describe, expect, it } from 'vitest';
import { companyTags, edits, escapeLittleText, escapePostText, opening, plainPostText, textWarnings, wordChanges } from '../src/linkedin/text.js';

describe('edits', () => {
  it('counts the letters to add, remove or replace to get each start of a word', () => {
    expect(edits('cat', 'cart')).toEqual([3, 2, 1, 1, 1]);
    expect(edits('lgoin', 'login').at(-1)).toBe(2);
    expect(edits('kitten', 'sitting').at(-1)).toBe(3);
    expect(edits('', 'ab')).toEqual([0, 1, 2]);
    expect(edits('ab', '')).toEqual([2]);
    expect(edits('same', 'same')).toEqual([4, 3, 2, 1, 0]);
  });

  it('gives Infinity where that takes more than asked for', () => {
    expect(edits('cat', 'cart', 1)).toEqual([Infinity, Infinity, 1, 1, 1]);
    expect(edits('cat', 'cart', 0)).toEqual([Infinity, Infinity, Infinity, Infinity, Infinity]);
    expect(edits('cat', 'cats', 0)).toEqual([Infinity, Infinity, Infinity, 0, Infinity]);
    expect(edits('ab', 'ba', 1)).toEqual([Infinity, 1, Infinity]);
    expect(edits('abcdef', 'ab', 2)).toEqual([Infinity, Infinity, Infinity]);
    expect(edits('ab', 'abcdef', 2)).toEqual([2, 1, 0, 1, 2, Infinity, Infinity]);
    expect(edits('goldmannsachs', 'goldmansachsgroup', 2).indexOf(1)).toBe('goldmansachs'.length);
  });
});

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

  it('sees that a word goes on before # when its last letter has a mark of its own, or takes two UTF-16 units', () => {
    expect(escapeLittleText('दी#tag e\u0301#tag 𝐁#tag')).toBe('दी\\#tag e\u0301\\#tag 𝐁\\#tag');
    // Emoji have marks too, but are no letters, not even 1️⃣.
    expect(escapeLittleText('❤️#love 1️⃣#one 🚀#launch \u0301#tag')).toBe('❤️#love 1️⃣#one 🚀#launch \u0301#tag');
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

  it('flags the other Markdown LinkedIn would show literally', () => {
    const italics = ['The text uses Markdown italics (*like this* or _like this_), which LinkedIn shows literally, asterisks or underscores and all.'];
    for (const text of ['This is *big* news', '_Really_ big', '(*a, b*)', '*A whole sentence.*']) expect(textWarnings(text, 'post'), text).toEqual(italics);
    const bold = ['The text uses Markdown bold (__like this__), which LinkedIn shows literally, underscores and all.'];
    for (const text of ['This is __Big__ news', '__two words__']) expect(textWarnings(text, 'post'), text).toEqual(bold);
    expect(textWarnings('Now ~~five~~ four', 'post')).toEqual([
      'The text uses Markdown strikethrough (~~like this~~), which LinkedIn shows literally, tildes and all.',
    ]);
    const table = ['The text has a Markdown table, which LinkedIn shows literally, bars and dashes and all. Use short lines or an image instead.'];
    for (const text of ['| a | b |\n|---|:--:|\n| 1 | 2 |', 'a | b\n--- | ---\n1 | 2']) expect(textWarnings(text, 'post'), text).toEqual(table);
    const divider = ['A line is just "---", a Markdown divider, which LinkedIn shows literally. An empty line separates parts too.'];
    for (const text of ['One\n\n---\n\nTwo', 'One\r\n***\r\nTwo', '___  ']) expect(textWarnings(text, 'post'), text).toEqual(divider);
    expect(textWarnings('***Big*** news', 'post')).toEqual(['The text uses Markdown bold (**like this**), which LinkedIn shows literally, asterisks and all.']);
  });

  it.each([
    ['footnotes', 'Prices* and terms* apply\n*until May'],
    ['a list with asterisks', '* one\n* two'],
    ['stars and products', 'A 5* hotel, a 4* one and 2*3*4'],
    ['names with underscores', 'snake_case_name, __init__ and #_launch_'],
    ['underscores in a link', 'https://example.com/_next_/a_b_c'],
    ['a fill-in blank', 'I am ______ today'],
    ['tildes for about', '~5 to ~6, ~~ maybe ~~'],
    ['a drawn line', 'One\n----------\nTwo -- three\n--'],
    ['a dash between words', 'One --- two'],
    ['bars', 'Lead | Speaker | Author'],
  ])('does not take %s for Markdown', (_name, text) => {
    expect(textWarnings(text, 'post')).toEqual([]);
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

  it('takes names with brackets in them, as some companies have', () => {
    const text = 'With @[[24]7.ai](7), @[Beta [EU]](urn:li:organization:13) and @[A [b] c [d]](8)';
    expect(escapePostText(text)).toBe('With @[\\[24\\]7.ai](urn:li:organization:7), @[Beta \\[EU\\]](urn:li:organization:13) and @[A \\[b\\] c \\[d\\]](urn:li:organization:8)');
    expect(companyTags(text).map(({ name }) => name)).toEqual(['[24]7.ai', 'Beta [EU]', 'A [b] c [d]']);
    expect(textWarnings(text, 'post')).toEqual([]);
    expect(opening(`${text}\n\n\nMore`)).toBe('With [24]7.ai, Beta [EU] and A [b] c [d]');
    expect(companyTags('@[Acme [E\nU]](42)')).toEqual([]);
    // The tag within is one, whatever is around it.
    expect(companyTags('@[see @[Acme](42)](note)')).toEqual([{ name: 'Acme', organization: 'urn:li:organization:42' }]);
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
    ['a bracket that is never closed', '@[Acme [EU](42)'],
    ['a bracket that was never opened', '@[Acme EU]](42)'],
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

describe('plainPostText', () => {
  const read = (little: string) => plainPostText(little);

  it('gives the text as it was written, ready to be published again', () => {
    for (const text of [
      'Plain',
      'All of \\ | { } @ [ ] ( ) < > # * _ ~',
      'C# and #AI, #2026goals\n\n**bold** (or not) 🎨',
      'With @[Acme (UK) *Ltd*](urn:li:organization:42), and an e-mail: ada@example.com',
      'With @[[24]7.ai](urn:li:organization:7) and @[Beta [EU]](urn:li:organization:13)',
    ]) {
      expect(read(escapePostText(text)), text).toEqual({ text, tagsMembers: false });
    }
  });

  it("reads what LinkedIn's own editor and other apps write", () => {
    expect(read('For {hashtag|\\#|MyTestTag} and {hashtag|#|c\\_d}, {hashtag|＃|日本}')).toEqual({ text: 'For #MyTestTag and #c_d, ＃日本', tagsMembers: false });
    // Only named: the connector can't tag people.
    expect(read('Thanks, @[Ada \\(she\\)](urn:li:person:a-B_1)!')).toEqual({ text: 'Thanks, Ada (she)!', tagsMembers: true });
    expect(read('@[Eddy](urn:li:person:1) of @[Acme](urn:li:organization:2)')).toEqual({ text: 'Eddy of @[Acme](urn:li:organization:2)', tagsMembers: true });
    // What is no markup stays as it is.
    for (const text of ['', 'a \\ b', '{hashtag|x}', '@[Ada] (not a tag)', '@[Ada](https://example.com)', '50% {off}']) {
      expect(read(text), text).toEqual({ text, tagsMembers: false });
    }
  });
});

describe('wordChanges', () => {
  it.each<[string, string, string, Array<[removed: string, added: string]>]>([
    ['a word replaced', 'on Tuesday at 5', 'on Wednesday at 5', [['Tuesday', 'Wednesday']]],
    ['words replaced by fewer', 'We are very happy', 'We rejoice', [['are very happy', 'rejoice']]],
    ['words added at the start, inside and at the end', 'b d', 'a b c d e f', [['', 'a'], ['', 'c'], ['', 'e f']]],
    ['words removed at the start, inside and at the end', 'a b c d e f', 'b d', [['a', ''], ['c', ''], ['e f', '']]],
    ['several places at once', 'teh cat sat on a mat', 'the cat sat on mat today', [['teh', 'the'], ['a', ''], ['', 'today']]],
    ['as little as possible, whatever is repeated', 'a b a c a', 'a c a', [['b a', '']]],
    ['a word that moved', 'one two three', 'two three one', [['one', ''], ['', 'one']]],
    ['another text', 'a b', 'c d', [['a b', 'c d']]],
    ['nothing before', ' \n', 'a b', [['', 'a b']]],
    ['nothing after', 'a b', '', [['a b', '']]],
    ['only spaces and line breaks', 'a b c', ' a\n\nb  c\n', []],
    ['nothing at all', 'a b', 'a b', []],
    ['a word in Chinese', '我们周二发布新产品，欢迎参加', '我们周三发布新产品，欢迎参加', [['周二', '周三']]],
    ['a word in Japanese', '火曜日に会いましょう', '水曜日に会いましょう', [['火曜日', '水曜日']]],
    ['a word in Thai', 'พบกันวันอังคาร', 'พบกันวันพุธ', [['อังคาร', 'พุธ']]],
    ['Chinese words added, spaced as they are written', '我们发布', '我们 今天在 上海 发布', [['', '今天在 上海']]],
    ['words around Chinese ones', 'see 北京 now', 'visit 上海 now', [['see 北京', 'visit 上海']]],
    ['a word with its punctuation in Arabic', 'نلتقي يوم الثلاثاء، جميعا', 'نلتقي يوم الأربعاء، جميعا', [['الثلاثاء،', 'الأربعاء،']]],
  ])('finds %s', (_, before, after, changes) => {
    expect(wordChanges(before, after)).toEqual(changes.map(([removed, added]) => ({ removed, added })));
  });
});

describe('opening', () => {
  it('is nothing for a text that is shown in full', () => {
    expect(opening('Short')).toBeUndefined();
    expect(opening('x'.repeat(200))).toBeUndefined();
    expect(opening('One\r\nTwo\nThree\n')).toBeUndefined();
  });

  it('ends after three lines, empty ones included', () => {
    expect(opening('One\nTwo\nThree\nFour')).toBe('One\nTwo\nThree');
    expect(opening('One\n\nTwo\nThree')).toBe('One\n\nTwo');
  });

  it('ends after 200 characters, between words where there are any', () => {
    const words = 'abcd '.repeat(60);
    expect(opening(words)).toBe('abcd '.repeat(40).trim());
    expect(opening(`x${words}`)).toBe(`x${'abcd '.repeat(39).trim()}`);
    expect(opening('字'.repeat(300))).toBe('字'.repeat(200));
    expect(opening('😀'.repeat(201))).toBe('😀'.repeat(200));
    expect(opening(`${'a '.repeat(80)}${'b'.repeat(80)}`)).toBe(`${'a '.repeat(80)}${'b'.repeat(40)}`);
  });

  it('has the names of tagged companies, as readers see them', () => {
    expect(opening('Hello @[Acme](urn:li:organization:12)\n\nand\nall')).toBe('Hello Acme\n\nand');
  });
});
