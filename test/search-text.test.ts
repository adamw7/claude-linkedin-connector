import { describe, expect, it } from 'vitest';
import { foldField, foldText, matchesWordStart } from '../src/linkedin/search-text.js';

describe('foldText', () => {
  it('spells letters that are no letter plus an accent as people type them', () => {
    expect(foldText('Guðmundur Þórsson, Ħamrun, Ŧŧ')).toBe('gudmundur thorsson, hamrun, tt');
    expect(foldText('Łđøßæœı')).toBe('ldossaeoei');
  });

  it('straightens apostrophes and takes hyphenated words apart, keeping other dashes', () => {
    expect(foldText('L’Oréal')).toBe("l'oreal");
    expect(foldText('O‘Brien Oʼbrien')).toBe("o'brien o'brien");
    expect(foldText('Coca-Cola Rolls‑Royce 2024–2025')).toBe('coca cola rolls royce 2024 2025');
    expect(foldText('Acme - Labs -')).toBe('acme - labs -');
    expect(foldText(' Coca-Cola \t HBC\n')).toBe('coca cola hbc');
  });

  it('writes out an ampersand between words, but not one within a word or on its own', () => {
    expect(foldText('Johnson & Johnson')).toBe('johnson and johnson');
    expect(foldText('Foo &  Bar ＆ Bąz')).toBe('foo and bar and baz');
    // The start of a name still finds the whole.
    expect(foldText('Johnson & ')).toBe('johnson and');
    expect(foldText('AT&T, R &D')).toBe('at&t, r &d');
    expect(foldText('&')).toBe('&');
  });

  it('ignores case, accents and spacing, including letters Unicode does not decompose', () => {
    expect(foldText('  ŁÓDŹ  Software  ')).toBe('lodz software');
    expect(foldText('Zażółć gęślą jaźń')).toBe('zazolc gesla jazn');
    expect(foldText('Øresund Straße Æther Œuvre')).toBe('oresund strasse aether oeuvre');
    expect(foldText('Société Générale')).toBe('societe generale');
  });

  it('reads letters styled with Unicode, as some members write their name, as ordinary ones', () => {
    expect(foldText('𝐉𝐨𝐡𝐧 𝓢𝓶𝓲𝓽𝓱')).toBe('john smith');
    expect(foldText('ＡＣＭＥ')).toBe('acme');
    expect(foldText('İstanbul')).toBe('istanbul');
  });
});

describe('foldText in other scripts', () => {
  it('spells letters as keyboards without them do', () => {
    expect(foldText('Əliyev Ŋoma Ɓala Ɖede Ɗangote Ɛdem Ƒo Ɣe Ƙaura Ɲaŋ Ɔla Ʋɔ Ƴar')).toBe('eliyev noma bala dede dangote edem fo ge kaura nan ola vo yar');
    expect(foldText('Marcel·lí')).toBe('marcelli');
    expect(foldText('Ґудзь Әлия Ғани Қанат Аңсар Өмір Нұр Үміт Һади Ҳасан')).toBe('гудзь алия гани канат ансар омір нур уміт хади хасан');
    expect(foldText('Пётр Байков')).toBe('петр баиков');
  });

  it('knows a Greek sigma and an Armenian ev in each of their forms', () => {
    expect(foldText('Νίκος ΚΩΣΤΑΣ')).toBe('νικοσ κωστασ');
    expect(foldText('Սևան')).toBe(foldText('ՍԵՎԱՆ'));
  });

  it('leaves out the vowel signs of Hebrew and Arabic, and lines that only stretch a word', () => {
    expect(foldText('דָּוִד')).toBe('דוד');
    expect(foldText('مُحَمَّد')).toBe('محمد');
    expect(foldText('محـــمد')).toBe('محمد');
    expect(foldText('ܫܠܳܡܳܐ')).toBe('ܫܠܡܐ');
  });

  it.each([
    ['a Hebrew abbreviation', 'בע״מ', 'בע"מ'],
    ['a Hebrew foreign name', 'ג׳ורג׳', "ג'ורג'"],
    ['Hebrew words joined', 'בר־לב', 'בר לב'],
    ['an Arabic alef with hamza', 'أحمد إبراهيم آمال', 'احمد ابراهيم امال'],
    ['an Arabic alef wasla', '\u0671\u0644', '\u0627\u0644'],
    ['an Arabic teh marbuta', 'فاطمة', 'فاطمه'],
    ['an Arabic final yeh', 'مصطفى', 'مصطفي'],
    ['Persian yeh and kaf', '\u06a9\u0631\u06cc\u0645\u06cc', '\u0643\u0631\u064a\u0645\u064a'],
    ["Urdu's heh", '\u0634\u0627\u06c1', '\u0634\u0627\u0647'],
    ["Kurdish's heh", '\u0646\u06d5', '\u0646\u0647'],
    ["Hindi's dots", 'फ़िरोज़', 'फिरोज'],
    ["Hindi's nasal sign", 'पाँडे', 'पांडे'],
    ['a foreign name in Japanese', 'レオナルド・ディカプリオ', 'レオナルド ディカプリオ'],
    ['a foreign name in Chinese', '列奥纳多·迪卡普里奥', '列奥纳多 迪卡普里奥'],
    ['another dot in Chinese', '列奧納多‧狄卡皮歐', '列奧納多 狄卡皮歐'],
    ['half-width Japanese', 'ｶﾞｽ', 'ガス'],
    ['joined after a mark', 'श्री-राम', 'श्री राम'],
    ['Hawaiian and Uzbek', 'Oʻzbek', "O'zbek"],
    ['characters that do not show', 'A\u200bc\u00adm\u200ee', 'acme'],
  ])('takes %s for the same', (_, written, typed) => {
    expect(foldText(written)).toBe(foldText(typed));
  });

  it.each([
    ['Hindi', 'राम', 'रमा'],
    ['Tamil', 'கவி', 'கோவை'],
    ['Thai', 'กิน', 'กัน'],
    ['Japanese', 'ガス', 'カス'],
    ['half-width Japanese', 'ﾊﾟｽ', 'バス'],
  ])('keeps the marks that make another word in %s', (_, one, other) => {
    expect(foldText(one)).toBe(one.normalize('NFKC'));
    expect(foldText(one)).not.toBe(foldText(other));
  });
});

describe('foldField', () => {
  it('has a word that Persian joins without showing it as one word and as two', () => {
    expect(foldField('علی\u200cرضا')).toBe(foldText('علیرضا علی رضا'));
    expect(foldField('Łódź Labs')).toBe('lodz labs');
  });
});

describe('matchesWordStart', () => {
  it('matches the start of a word, not the middle of one', () => {
    expect(matchesWordStart('ing bank', 'ing')).toBe(true);
    expect(matchesWordStart('boeing', 'ing')).toBe(false);
    expect(matchesWordStart('digital marketing agency', 'ing')).toBe(false);
    expect(matchesWordStart('ey', 'ey')).toBe(true);
    expect(matchesWordStart('disney', 'ey')).toBe(false);
    // A later occurrence can still start a word.
    expect(matchesWordStart('boeing ing', 'ing')).toBe(true);
    expect(matchesWordStart('jane doe', 'doe')).toBe(true);
    expect(matchesWordStart('google llc', 'goo')).toBe(true);
    expect(matchesWordStart('https://www.linkedin.com/in/jane-doe', 'jane-doe')).toBe(true);
    expect(matchesWordStart('jane@gmail.com', 'gmail')).toBe(true);
    expect(matchesWordStart('acme', 'acme corp')).toBe(false);
  });

  it('goes on after the word an occurrence is within, at whatever ends it', () => {
    expect(matchesWordStart('xaaaa', 'aa')).toBe(false);
    expect(matchesWordStart('xaaaa aa', 'aa')).toBe(true);
    expect(matchesWordStart('xaaaa.aa', 'aa')).toBe(true);
    expect(matchesWordStart('xaa🚀aa', 'aa')).toBe(true);
    // A letter outside Unicode's basic plane, two UTF-16 units long, is one like any other.
    expect(matchesWordStart('xaa𐍈aa', 'aa')).toBe(false);
    expect(matchesWordStart('xaa𐍈aa aa', 'aa')).toBe(true);
    // The term itself goes over the end of the word.
    expect(matchesWordStart('xa a a b', 'a a b')).toBe(true);
    // One search does not affect where the next one starts.
    expect(matchesWordStart('xaaaaaaaaaa aa', 'aa')).toBe(true);
    expect(matchesWordStart('xa a', 'a')).toBe(true);
  });

  it('takes time in proportion to the text, however often the term is within a word', () => {
    const start = performance.now();
    expect(matchesWordStart(`x${'a'.repeat(1_000_000)}`, 'a'.repeat(500_000))).toBe(false);
    // Milliseconds; trying the term at each letter took over a minute.
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it('lets a term that starts with a symbol match anywhere', () => {
    expect(matchesWordStart('jane@gmail.com', '@gmail')).toBe(true);
    expect(matchesWordStart('jane@gmail.com', '@yahoo')).toBe(false);
  });
});

describe('matchesWordStart in scripts without spaces', () => {
  it.each([
    ['株式会社東京電力', '東京電力'],
    ['株式会社ソニー', 'ソニー'],
    ['株式会社みずほ', 'みずほ'],
    ['บริษัทไทย', 'ไทย'],
  ])('finds the word anywhere in %s', (text, term) => {
    expect(matchesWordStart(foldText(text), foldText(term))).toBe(true);
  });

  it('still needs the word to be there', () => {
    expect(matchesWordStart('株式会社東京電力', '大阪')).toBe(false);
    expect(matchesWordStart(foldText('บริษัทกัน'), foldText('กิน'))).toBe(false);
    // A term that starts with a spaced word is matched like one.
    expect(matchesWordStart('nippon東京', 'pon東京')).toBe(false);
  });
});

describe('matchesWordStart where scripts meet', () => {
  it.each([
    ['日本IBM', 'IBM'],
    ['ソニーPlayStation', 'PlayStation'],
    ['บริษัทGoogle', 'Google'],
    ['한국IBM', 'IBM'],
    ['SK하이닉스', '하이닉스'],
    ['네이버D2SF', 'D2'],
  ])('finds the word within %s', (text, term) => {
    expect(matchesWordStart(foldText(text), foldText(term))).toBe(true);
  });

  it('does not take a mark, or Korean after Korean, for the start of a word', () => {
    expect(matchesWordStart('현대자동차', '자동차')).toBe(false);
    expect(matchesWordStart('कीर्ति', 'र्ति')).toBe(false);
    expect(matchesWordStart('कीर्ति', 'ति')).toBe(false);
    expect(matchesWordStart('日本xibm', 'ibm')).toBe(false);
  });
});
