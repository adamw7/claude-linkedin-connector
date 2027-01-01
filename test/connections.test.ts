import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  companyFinder,
  connectedDay,
  countCompanies,
  findConnectionsExports,
  foldField,
  foldPosition,
  foldText,
  matchesWordStart,
  parseConnectedOn,
  parseConnections,
  positionWords,
  searchConnections,
  similarFinder,
  titleWords,
  type Connection,
} from '../src/linkedin/connections.js';
import { MissingDataError, parseCsv } from '../src/linkedin/data-export.js';
import { CONNECTIONS_CSV } from './helpers/connections.js';
import { tempDir, writeAged } from './helpers/files.js';
import { zipArchive } from './helpers/zip.js';

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, embedded line breaks and a missing final newline', () => {
    expect([...parseCsv('a,"b,c","d ""e""\nf"\r\n1,2,3')]).toEqual([
      ['a', 'b,c', 'd "e"\nf'],
      ['1', '2', '3'],
    ]);
  });

  it('keeps a quote within an unquoted cell as text, rather than reading the rows after it as one cell', () => {
    expect([...parseCsv('Ada,5" screens,x\nBob, "a, b","",y')]).toEqual([
      ['Ada', '5" screens', 'x'],
      ['Bob', ' a, b', '', 'y'],
    ]);
    expect([...parseCsv('"a" "b",\ta"\n"c"')]).toEqual([['a "b"', '\ta"'], ['c']]);
  });

  it('leaves out empty lines but keeps empty cells, and ends lines at any line break', () => {
    expect([...parseCsv('\n\r\na\r\rb,\n,\n""\n \n')]).toEqual([['a'], ['b', ''], ['', ''], [' ']]);
    expect([...parseCsv('')]).toEqual([]);
    expect([...parseCsv('a,')]).toEqual([['a', '']]);
  });

  it('reads a quoted field that is never closed to the end', () => {
    expect([...parseCsv('a,"b,""c""\nd')]).toEqual([['a', 'b,"c"\nd']]);
    expect([...parseCsv('"a,b')]).toEqual([['a,b']]);
  });

  it('splits at another separator, of which a comma is then no part', () => {
    expect([...parseCsv('a,b;"c;d"; "e";5" f\n;', ';')]).toEqual([['a,b', 'c;d', ' e', '5" f'], ['', '']]);
    expect([...parseCsv('a,b\t"c\td"\t\r\n;', '\t')]).toEqual([['a,b', 'c\td', ''], [';']]);
  });
});

describe('parseConnectedOn', () => {
  it('reads the export date formats', () => {
    expect(parseConnectedOn('15 Oct 2026')).toBe('2026-10-15');
    expect(parseConnectedOn('3-Feb-24')).toBe('2024-02-03');
    expect(parseConnectedOn('2024-02-03')).toBe('2024-02-03');
    expect(parseConnectedOn('31 Feb 2024')).toBeUndefined();
    expect(parseConnectedOn('yesterday')).toBeUndefined();
  });

  it('reads month names however long, and refuses ones that are not months', () => {
    expect(parseConnectedOn('5 September 2025')).toBe('2025-09-05');
    expect(parseConnectedOn(' 5 Sept. 2025 ')).toBe('2025-09-05');
    expect(parseConnectedOn('29 FEB 2024')).toBe('2024-02-29');
    expect(parseConnectedOn('5 Foo 2025')).toBeUndefined();
    expect(parseConnectedOn('5 Sep 202')).toBeUndefined();
    expect(parseConnectedOn('2025-13-01')).toBeUndefined();
  });

  it.each(['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'sv', 'da', 'nb'])('reads the months in the language "%s", short and in full', (language) => {
    for (let month = 1; month <= 12; month++) {
      for (const length of ['short', 'long'] as const) {
        const parts = new Intl.DateTimeFormat(language, { day: 'numeric', month: length, timeZone: 'UTC' }).formatToParts(Date.UTC(2025, month - 1, 9));
        const name = parts.find(({ type }) => type === 'month')!.value;
        expect(parseConnectedOn(`9 ${name} 2025`), name).toBe(`2025-${String(month).padStart(2, '0')}-09`);
      }
    }
  });

  it('reads dates as spreadsheets save them again, in the ways of other countries', () => {
    for (const date of [
      '15. Sep 26', '15-sept.-26', '15.wrz.26', '15/set/26', '15\u00a0sep\u00a026', '15 WRZ 2026',
      '15.09.2026', '15.9.26', '15. 9. 2026', '2026/09/15', '2026.9.15', '2026-9-15',
    ]) {
      expect(parseConnectedOn(date), date).toBe('2026-09-15');
    }
    // An accent that is a character of its own, as macOS writes some.
    expect(parseConnectedOn('15-aou\u0302t-26')).toBe('2026-08-15');
    expect(parseConnectedOn('3 Mrz 26')).toBe('2026-03-03');
  });

  it('does not guess at a date that can be read in two ways, or is none', () => {
    for (const date of ['03/04/2026', '15/09/2026', '03-04-2026', '2026-09/15', '15.13.2026', '31.02.2026', '15.09.202', '15 jui 26', '15Sep26', '15 Sep', 'x15 Sep 2026', '15 Sep 2026x', '12026-09-15', '2026-09-155', '']) {
      expect(parseConnectedOn(date), date).toBeUndefined();
    }
  });
});

describe('connectedDay', () => {
  it('is the day, unless the export has none that can be read', () => {
    expect(connectedDay({ connectedOn: '2026-10-15' })).toBe('2026-10-15');
    for (const connectedOn of [undefined, 'unknown', '31/12/2019', '2026-10-15 08:30', 'on 2026-10-15']) expect(connectedDay({ connectedOn }), connectedOn).toBeUndefined();
  });
});

describe('parseConnections', () => {
  it('skips the notes preamble and blank rows', () => {
    const connections = parseConnections(Buffer.from(CONNECTIONS_CSV));
    expect(connections).toHaveLength(3);
    expect(connections[0]).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
      name: 'Ada Lovelace',
      profileUrl: 'https://www.linkedin.com/in/ada',
      email: 'ada@example.com',
      company: 'Analytical Engines',
      position: 'Engineer, Lead',
      connectedOn: '2026-10-15',
    });
    expect(connections[1]).toMatchObject({ email: undefined, position: 'Rear Admiral "Amazing Grace"', connectedOn: '2024-02-03' });
    expect(connections[2]!.connectedOn).toBe('2023-06-12');
  });

  it('finds columns by name and keeps unrecognized dates as written', () => {
    const [connection] = parseConnections('Connected On,Last Name,First Name\nsometime,Doe,Jane');
    const days = parseConnections('First Name,Last Name,Connected On\nA,L,15 Oct 2026\nB,L,sometime\nC,L,15 Oct 2026\nD,L,sometime\nE,L,16 Oct 2026');
    expect(days.map(({ connectedOn }) => connectedOn)).toEqual(['2026-10-15', 'sometime', '2026-10-15', 'sometime', '2026-10-16']);
    expect(connection).toMatchObject({ name: 'Jane Doe', connectedOn: 'sometime', company: undefined });
  });

  it('reads a file saved by another program, with padded cells and a byte order mark, and no notes', () => {
    const [connection, ...others] = parseConnections(Buffer.from('\ufeffFirst Name , Last Name , Company \n Ada , Lovelace , Acme '));
    expect(connection).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace', name: 'Ada Lovelace', company: 'Acme' });
    expect(others).toEqual([]);
  });

  /** CONNECTIONS_CSV as a spreadsheet saves it: with `separator`, the notes padded to the table's width, and only the quotes that takes. */
  const saved = (separator: string) => {
    const quoted = (cell: string) => (cell.includes('"') || cell.includes(separator) ? `"${cell.replaceAll('"', '""')}"` : cell);
    return [...parseCsv(CONNECTIONS_CSV.slice(1))]
      .map((row) => Array.from({ length: 7 }, (_, index) => quoted(row[index] ?? '')).join(separator))
      .join('\r\n');
  };

  it('reads a file Excel saved with semicolons, or text copied from a sheet, as the one from LinkedIn', () => {
    const original = parseConnections(CONNECTIONS_CSV);
    expect(saved(';')).toContain('Ada;Lovelace;https://www.linkedin.com/in/ada;ada@example.com;Analytical Engines;Engineer, Lead;15 Oct 2026');
    expect(parseConnections(saved(';'))).toEqual(original);
    expect(parseConnections(`sep=;\r\n${saved(';')}`)).toEqual(original);
    expect(parseConnections(saved('\t'))).toEqual(original);
    // Another separator in a cell is just text.
    expect(parseConnections('First Name,Last Name,Position\nAda,L,Engineer; Writer\tand more')[0]!.position).toBe('Engineer; Writer\tand more');
    expect(parseConnections('First Name;Last Name;Position\nAda;L;"Engineer; Writer"')[0]!.position).toBe('Engineer; Writer');
  });

  it('dates everyone in a file of which Excel rewrote only the dates it recognized in its language', () => {
    const german = 'First Name;Last Name;Connected On\nA;L;15 Oct 2025\nB;L;15. Sep 25\nC;L;15 Mar 2025\nD;L;02. Nov 25';
    expect(parseConnections(german).map(({ connectedOn }) => connectedOn)).toEqual(['2025-10-15', '2025-09-15', '2025-03-15', '2025-11-02']);
  });

  it('reads a file saved in UTF-16, as Excel does as "Unicode Text"', () => {
    const table = 'First Name\tLast Name\tCompany\nZoë\tŻak\t日立';
    const utf16 = Buffer.from(`\ufeff${table}`, 'utf16le');
    const expected = [expect.objectContaining({ firstName: 'Zoë', lastName: 'Żak', company: '日立' })];
    expect(parseConnections(utf16)).toEqual(expected);
    expect(parseConnections(Buffer.from(utf16).swap16())).toEqual(expected);
    // Pasted, with the mark still there.
    expect(parseConnections(`\ufeff${table}`)).toEqual(expected);
  });

  it('names people who have only one name without a stray space, and takes a header only with both columns', () => {
    const csv = 'First Name,Company\nLast Name,Company\nFirst Name,Last Name\nCher,\n,Plato';
    expect(parseConnections(csv).map(({ name }) => name)).toEqual(['Cher', 'Plato']);
  });

  it('rejects other files without revealing their content', () => {
    const refusal = new UserInputError(
      'This is not a LinkedIn Connections.csv: no "First Name,Last Name,..." header row was found. Download it from LinkedIn under Settings → Data privacy → Get a copy of your data.',
    );
    for (const text of ['secret=hunter2\n', 'First Name|Last Name\nhunter2|x', '']) expect(() => parseConnections(text)).toThrow(refusal);
  });

  it("reads Connections.csv from LinkedIn's export archive", () => {
    const archive = zipArchive({ 'Profile.csv': 'First Name,Last Name\nNot,This', 'Connections.csv': CONNECTIONS_CSV });
    expect(parseConnections(archive).map((connection) => connection.name)).toEqual(['Ada Lovelace', 'Grace Hopper', 'Alan Turing']);
    expect(() => parseConnections(zipArchive({ 'Profile.csv': 'x' }))).toThrow(
      'This zip archive has no Connections.csv. Request your data again on LinkedIn under Settings → Data privacy → Get a copy of your data, and include Connections.',
    );
    for (const name of ['Profile.csv', 'Connections.csv.bak', 'MyConnections.csv']) {
      expect(() => parseConnections(zipArchive({ [name]: CONNECTIONS_CSV })), name).toThrow(MissingDataError);
    }
  });

  it('refuses a file with far more connections than LinkedIn allows, which would fill the memory', () => {
    const csv = (count: number) => `First Name,Last Name\n${'a,b\n'.repeat(count)}`;
    expect(parseConnections(csv(100_000))).toHaveLength(100_000);
    expect(() => parseConnections(csv(100_001))).toThrow(
      new UserInputError('The file lists more than 100,000 connections, far more than LinkedIn allows, so it is not a LinkedIn Connections.csv.'),
    );
  });

  it('finds the header whatever surrounds the names of its columns', () => {
    const ada = { firstName: 'Ada', lastName: 'L' };
    for (const separator of [',', ';', '\t']) {
      const header = (...cells: string[]) => parseConnections(`${cells.join(separator)}\n${['Ada', 'L'].join(separator)}`);
      expect(header('First Name', 'Last Name')).toMatchObject([ada]);
      expect(header('"FIRST NAME" ', 'last name')).toMatchObject([ada]);
      expect(header('" First Name\n"', '"Last Name"')).toMatchObject([ada]);
      // The first name comes last, and the notes mention a column with another separator after it.
      expect(parseConnections(`Notes: first name, last name; first name\t\n${['Last Name', 'First Name'].join(separator)}\n${['L', 'Ada'].join(separator)}`)).toMatchObject([ada]);
    }
  });

  it('turns down a large file that is no export quickly, whatever is in it', () => {
    const megabytes = 20 * 1024 * 1024;
    const start = performance.now();
    for (const text of ['" ', 'a,b;c\td\n', 'first name', 'last name \n', '\t']) {
      expect(() => parseConnections(text.repeat(megabytes / text.length)), text).toThrow(UserInputError);
    }
    // About half a second; reading each cell by cell would take ten.
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it('refuses files larger than 20 MB', () => {
    expect(() => parseConnections(Buffer.alloc(20 * 1024 * 1024 + 1))).toThrow('The file is larger than 20 MB.');
  });
});

describe('findConnectionsExports', () => {
  it('finds export archives, Connections.csv files and extracted export folders, newest first', async () => {
    const downloads = await tempDir('downloads');
    const desktop = await tempDir('desktop');
    expect(await findConnectionsExports([downloads, desktop, join(downloads, 'missing')])).toEqual([]);

    await writeAged(join(downloads, 'report.zip'), 0);
    // A download under way, and a folder that has nothing to do with LinkedIn.
    await writeAged(join(downloads, 'Basic_LinkedInDataExport_05-06-2026.zip.crdownload'), 0);
    await writeAged(join(downloads, 'CRM', 'Connections.csv'), 0);
    await writeAged(join(downloads, 'Basic_LinkedInDataExport_01-02-2026.zip'), 30);
    expect(await findConnectionsExports([downloads, desktop])).toEqual([join(downloads, 'Basic_LinkedInDataExport_01-02-2026.zip')]);

    await writeAged(join(desktop, 'connections.csv'), 20);
    expect(await findConnectionsExports([downloads, desktop])).toEqual([join(desktop, 'connections.csv'), join(downloads, 'Basic_LinkedInDataExport_01-02-2026.zip')]);

    // Browsers number a file saved next to one of the same name.
    const saved = await tempDir('saved');
    const copies = ['Connections (1).csv', 'Connections(2).csv', 'Connections-3.csv', 'connections 4.csv', 'Connections.csv'];
    for (const [index, name] of copies.entries()) await writeAged(join(saved, name), index);
    await writeAged(join(saved, 'Connections list.csv'), 0);
    await writeAged(join(saved, 'My Connections (1).csv'), 0);
    expect(await findConnectionsExports([saved])).toEqual(copies.map((name) => join(saved, name)));

    const extracted = join(downloads, 'Complete_LinkedInDataExport_03-04-2026');
    await mkdir(extracted);
    expect(await findConnectionsExports([downloads, desktop])).toHaveLength(2);
    await writeAged(join(extracted, 'Connections.csv'), 10);
    expect(await findConnectionsExports([downloads, desktop])).toEqual([
      join(extracted, 'Connections.csv'),
      join(desktop, 'connections.csv'),
      join(downloads, 'Basic_LinkedInDataExport_01-02-2026.zip'),
    ]);
  });
});

describe('positions', () => {
  const finds = (title: string, position: string) => positionWords(foldText(title)).every((word) => matchesWordStart(foldPosition(position), word));

  it('leaves out the words that carry no meaning', () => {
    expect(positionWords('head of the data and ai team, for emea (interim) & more')).toEqual(['head', 'data', 'ai', 'team', 'emea', 'interim', 'more']);
    // Nothing else to go by: the words themselves.
    expect(positionWords('of the')).toEqual(['of the']);
    expect(positionWords('&')).toEqual(['&']);
  });

  it.each([
    ['VP of Engineering', 'VP Engineering'],
    ['VP Engineering', 'Vice President of Engineering'],
    ['Vice President, Engineering', 'VP Engineering'],
    ['vice-presidents', 'Senior V.P. Sales'],
    ['V.P.', 'Vice President'],
    ['Senior Software Engineer', 'Sr. Software Engineer'],
    ['Sr Software Engineer', 'Senior Software Engineer'],
    ['Junior Designer', 'Jr.Designer'],
    ['jr. designer', 'Junior Designer'],
    ['Director of Engineering', 'Engineering Director'],
    ['President', 'Vice President'],
    ['C++ developer', 'Developer, C++'],
    ['cofounder', 'CEO & Co-Founder'],
    ['co-founders', 'Cofounders'],
    ['founder', 'Cofounder & CTO'],
    ['frontend engineer', 'Front-End Engineer'],
    ['front-end engineer', 'Senior Frontend Engineer'],
    ['backend developer', 'Back End Developer'],
    ['back-end developer', 'Backend Developer'],
    ['fullstack', 'Full-Stack Developer'],
    ['full stack', 'Fullstack Developer'],
  ])('finds "%s" in "%s"', (title, position) => expect(finds(title, position)).toBe(true));

  it.each([
    ['President', 'VP Engineering'],
    ['Vice President', 'President and Vice Chair'],
    ['Sr Engineer', 'SRE Engineer'],
    ['VP of Engineering', 'VP Sales'],
    ['end', 'Backendless Developer'],
    ['stack', 'Fullstacked Shelves'],
    ['founder', 'Discofounder'],
    ['end', 'Playbackend'],
  ])('does not find "%s" in "%s"', (title, position) => expect(finds(title, position)).toBe(false));

  it('keeps a title that has one spelling as it is', () => {
    expect(foldPosition('Director, Łódź')).toBe('director, lodz');
    expect(foldPosition('Sr. Engineer')).toBe('sr. engineer senior  engineer');
    expect(foldPosition('Cofounder')).toBe('cofounder co founder');
  });
});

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

describe('searchConnections in other scripts', () => {
  const person = (firstName: string, lastName: string, more: Partial<Connection> = {}): Connection => ({ firstName, lastName, name: `${firstName} ${lastName}`, ...more });
  const people = [
    person('राम', 'शर्मा'),
    person('रमा', 'शर्मा'),
    person('영희', '이'),
    person('철수', '임'),
    person('علی\u200cرضا', 'کریمی'),
    person('Νίκος', 'Κωσταντίνου'),
    person('Ada', 'Lovelace', { company: 'هم\u200cیار', position: 'برنامه\u200cنویس' }),
    person('Bob', 'Jones', { position: 'エンジニア、デザイナー' }),
  ];
  const found = (query: string) => searchConnections(people, query).map(({ name }) => name);

  it.each([
    ['राम', ['राम शर्मा']],
    ['शर्मा', ['राम शर्मा', 'रमा शर्मा']],
    ['이', ['영희 이']],
    ['임철수', ['철수 임']],
    ['علیرضا', ['علی\u200cرضا کریمی']],
    ['رضا كريمي', ['علی\u200cرضا کریمی']],
    ['ΚΩΣ', ['Νίκος Κωσταντίνου']],
    ['یار', ['Ada Lovelace']],
    ['نویس', ['Ada Lovelace']],
    ['همیار برنامه', ['Ada Lovelace']],
    ['یار ada', ['Ada Lovelace']],
    ['デザイナー', ['Bob Jones']],
  ])('finds %s', (query, names) => {
    expect(found(query)).toEqual(names);
  });

  it.each(['、', '،', '؛'])('takes a position apart at %s', (mark) => {
    expect(positionWords(foldText(`ab${mark}cd`))).toEqual(['ab', 'cd']);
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

const person = (name: string, more: Partial<Connection> = {}): Connection => {
  const [firstName = '', ...rest] = name.split(' ');
  return { firstName, lastName: rest.join(' '), name, ...more };
};

describe('companyFinder', () => {
  const finds = (typed: string, company: string) => companyFinder([person('Ada', { company })])(typed).has(company);

  it.each([
    // The legal form, which people leave out or write in another way.
    ['Acme Inc.', 'Acme'],
    ['acme, inc', 'ACME'],
    ['Acme Ltd', 'Acme GmbH'],
    ['Acme GmbH & Co. KG', 'Acme'],
    ['Acme Sp. z o.o.', 'Acme'],
    ['Acme S.A.', 'Acme SA'],
    ['Novo Nordisk A/S', 'Novo Nordisk'],
    ['Infosys Private Limited', 'Infosys'],
    ['Infosys', 'Infosys Pvt. Ltd.'],
    ['McKinsey & Company', 'McKinsey'],
    ['The Walt Disney Company', 'Walt Disney'],
    ['Home Depot', 'The Home Depot'],
    // Spaces and marks.
    ['open ai', 'OpenAI'],
    ['openai', 'Open AI'],
    ['jp morgan', 'J.P. Morgan'],
    ['j.p. morgan', 'JP Morgan'],
    ['jpmorgan', 'J.P. Morgan Chase & Co.'],
    ['jp morgan', 'JPMorganChase'],
    ['mcdonalds', 'McDonald’s Polska'],
    ["mcdonald's", 'McDonalds'],
    ['loreal', "L'Oréal"],
    ['cocacola', 'Coca-Cola HBC'],
    ['morganchase', 'J.P. Morgan Chase'],
    ['at & t', 'AT&T'],
    ['h and m', 'H&M'],
    ['yahoo!', 'Yahoo'],
    // The "and" between words, however it is written, which many leave out.
    ['Procter Gamble', 'Procter & Gamble'],
    ['procter-gamble', 'Procter and Gamble Polska'],
    ['Ernst Young', 'Ernst & Young LLP'],
    ['ErnstYoung', 'Ernst & Young Global'],
    ['Smith Jones Partners', 'Smith, Jones & Partners'],
    ['att', 'AT&T'],
    ['Müller Söhne', 'Mueller & Soehne'],
    // Umlauts, and what people write for them.
    ['wuerth', 'Würth Group'],
    ['WÜRTH', 'Wuerth'],
    ['wurth', 'Würth'],
    ['Orsted', 'Ørsted'],
    ['Oersted', 'Ørsted'],
    ['aalesund', 'Ålesund Kommune'],
  ])('finds "%s" in "%s"', (typed, company) => expect(finds(typed, company)).toBe(true));

  it.each([
    // Only whole words count together, and only the start of one on its own.
    ['ing', 'In General'],
    ['ing', 'Boeing'],
    ['ann', 'An Nguyen'],
    ['openai', 'Open Air'],
    ['en ai', 'OpenAI'],
    ['penai', 'Open AI'],
    // With its legal form, a name is whole: Bain Capital is another company.
    ['Bain & Company', 'Bain Capital'],
    ['Acme Inc.', 'Acme Bricks'],
    // Nothing would be left of these, or only "the".
    ['The Limited', 'The Walt Disney Company'],
    ['The Company', 'Acme'],
    // One word finds the start of another only as it is written, and several only of a single one.
    ['acme!', 'Acmesoft'],
    ['do it al', 'Doi Talent'],
    // An "and" that was typed counts, and so does one within a word.
    ['H&M', 'HM Treasury'],
    ['Procter & Gamble', 'Procter Gamble Works'],
    ['Srer', 'Sander'],
    ['s ers', 'Sanders'],
    ['!!!', 'Acme Labs'],
  ])('does not find "%s" in "%s"', (typed, company) => expect(finds(typed, company)).toBe(false));

  it('gives every company meant, as the export writes it, and only those of these connections', () => {
    const at = (company?: string) => person('Ada', { company });
    const find = companyFinder([at('Acme'), at('ACME, Inc.'), at('Globex'), at(), at('Acme')]);
    expect(find('acme ltd')).toEqual(new Set(['Acme', 'ACME, Inc.']));
    expect(find('globex')).toEqual(new Set(['Globex']));
    expect(find('initech')).toEqual(new Set());
  });

  it('takes a server little time for text far longer than a name, which is only looked through as it is', () => {
    const start = performance.now();
    const long = `Acme${' Inc'.repeat(1_000_000)}`;
    expect(finds('acme', long)).toBe(true);
    expect(finds('acmeinc', long)).toBe(false);
    expect(countCompanies([person('Ada', { company: long })])).toEqual([{ company: long, count: 1 }]);
    expect(performance.now() - start).toBeLessThan(5_000);
    // The longest that is taken apart.
    expect(finds('open ai', `OpenAI ${'x'.repeat(93)}`)).toBe(true);
    expect(finds('open ai', `OpenAI ${'x'.repeat(94)}`)).toBe(false);
  });
});

describe('searchConnections for names spelled otherwise', () => {
  const finds = (query: string, name: string) => searchConnections([person(name)], query).length > 0;

  it.each([
    ['obrien', "Sean O'Brien"],
    ['o’brien', 'Sean OBrien'],
    ['JR Smith', 'J.R. Smith'],
    ['j.r. smith', 'JR Smith'],
    ['jeanluc picard', 'Jean-Luc Picard'],
    ['Jean-Luc', 'Jeanluc Picard'],
    ['thomas mueller', 'Thomas Müller'],
    ['Müller', 'Thomas Mueller'],
    ['muller', 'Thomas Müller'],
    ['MUELLER', 'Thomas MÜLLER'],
    ['Joergensen', 'Søren Jørgensen'],
    ['Åse', 'Aase Lund'],
    ['jaeger', 'Jäger Schmidt'],
    ['joerg', 'Jörg Weber'],
  ])('finds "%s" in "%s"', (query, name) => expect(finds(query, name)).toBe(true));

  it.each([
    // Words stay apart: Li Na is not Lina.
    ['Li Na', 'Lina Smith'],
    ['Anna', 'An Na'],
    ['brienx', "Sean O'Brien"],
    ['mullerr', 'Thomas Müller'],
  ])('does not find "%s" in "%s"', (query, name) => expect(finds(query, name)).toBe(false));

  it('finds a company by any of its spellings too, and a plural job title along with words from elsewhere', () => {
    const people = [person('Ada L', { company: 'Open AI', position: 'Software Engineer' }), person('Bob J', { company: 'Acme', position: 'Recruiter' })];
    const found = (query: string) => searchConnections(people, query).map(({ name }) => name);
    expect(found('OpenAI')).toEqual(['Ada L']);
    expect(found('recruiters at acme')).toEqual(['Bob J']);
    expect(found('acmes engineer')).toEqual([]);
    expect(searchConnections([person('Cy L', { company: 'Acme', position: 'Vice President, Sales' })], 'VPs at Acme')).toHaveLength(1);
  });
});

describe('titleWords', () => {
  it('has the singular of each word, which also starts the plural, but leaves short words and those in -ss alone', () => {
    expect(titleWords('product managers')).toEqual(['product', 'manager']);
    expect(titleWords('ctos, sales of apis')).toEqual(['cto', 'sale', 'api']);
    expect(titleWords('aws business boss')).toEqual(['aws', 'business', 'boss']);
    expect(titleWords('vice presidents')).toEqual(['vp']);
    expect(titleWords('vps of sales')).toEqual(['vp', 'sale']);
  });
});

describe('similarFinder', () => {
  it.each([
    ['Goldmann Sachs', ['Goldman Sachs']],
    ['goldman sax', []],
    ['Accenure', ['Accenture Poland']],
    ['Acenture Ltd.', ['Accenture Poland']],
    // Within a name, from the start of a word to the end of one.
    ['obrian', ["Sean O'Brien"]],
    ['sach', ['Goldman Sachs']],
    ['cent', []],
    ['katherine smith', ['Catherine Smith-Jones']],
    // Two letters off is too many for a short name, three for a long one.
    ['acentur', []],
    ['xatharyne smith', []],
    ['katharine smith', ['Catherine Smith-Jones']],
    ['mikrosovt', []],
    ['mikrosooft', ['Microsoft']],
    // Also without the "and" that a name has.
    ['Proctor Gamble', ['Procter & Gamble']],
    ['Proctor & Gamble', ['Procter & Gamble']],
    // Too short to tell.
    ['Ibn', []],
    ['IBMM', ['IBM']],
  ])('suggests for "%s" %j', (typed, similar) => {
    expect(similarFinder(['IBM', 'Accenture Poland', 'Goldman Sachs', "Sean O'Brien", 'Catherine Smith-Jones', 'Microsoft', 'Procter & Gamble', '!!'])(typed)).toEqual(similar);
  });

  it('suggests the five nearest, each once, in the order given when they are as near', () => {
    const find = similarFinder(['Marten', 'Marken', 'Martin', 'Marten', 'Merten', 'Marte', 'Marteen', 'Martex', 'Harten']);
    expect(find('martem')).toEqual(['Marten', 'Marte', 'Martex']);
    expect(find('marten')).toEqual(['Marten', 'Marken', 'Martin', 'Merten', 'Marte']);
    expect(similarFinder(['Alexandra Berg', 'Alexandre Berg', 'Alexander Berg'])('alexandar berg')).toEqual(['Alexander Berg', 'Alexandra Berg', 'Alexandre Berg']);
  });

  it('suggests a name that is as many letters shorter as may differ, but looks no further than a server has time for', () => {
    expect(similarFinder(['Goldman Sac'])('goldman sachs')).toEqual(['Goldman Sac']);
    // Each has a part of the name, and one word it could start at.
    const others = (count: number) => Array.from({ length: count }, (_, index) => `Goldman Bank ${index}`);
    expect(similarFinder([...others(19_999), 'Goldman Sachs'])('goldmann sachs')).toEqual(['Goldman Sachs']);
    expect(similarFinder([...others(20_000), 'Goldman Sachs'])('goldmann sachs')).toEqual([]);
    // Names without any part of it take no time worth counting.
    const unlike = Array.from({ length: 20_000 }, (_, index) => `Initech Bank ${index}`);
    expect(similarFinder([...unlike, 'Goldman Sachs'])('goldmann sachs')).toEqual(['Goldman Sachs']);
  });
});

describe('countCompanies', () => {
  const at = (company?: string): Connection => ({ firstName: 'A', lastName: 'B', name: 'A B', company });

  it('groups spellings that differ in case or accents, most connections first', () => {
    const counts = countCompanies([at('Łódź Labs'), at('Lodz Labs'), at('Łódź Labs'), at('Acme'), at('Beta'), at(), at('Acme')]);
    expect(counts).toEqual([
      { company: 'Łódź Labs', count: 3 },
      { company: 'Acme', count: 2 },
      { company: 'Beta', count: 1 },
    ]);
  });

  it('shows a company under its most common spelling, whichever came first, and breaks ties by name', () => {
    const counts = countCompanies([at('ACME'), at('Acme'), at('Acme'), at('Zeta'), at('Beta'), at('acme'), at('Acme')]);
    expect(counts).toEqual([
      { company: 'Acme', count: 5 },
      { company: 'Beta', count: 1 },
      { company: 'Zeta', count: 1 },
    ]);
    // With another legal form or none, spelled with other marks, or in letters only a symbol of which tells them apart.
    expect(countCompanies([at('Acme Inc.'), at('Acme'), at('Acme'), at('Acme, LLC'), at('Acme Bricks')])).toEqual([
      { company: 'Acme', count: 4 },
      { company: 'Acme Bricks', count: 1 },
    ]);
    expect(countCompanies([at('JP Morgan'), at('J.P. Morgan'), at('JPMorgan')])).toEqual([{ company: 'JP Morgan', count: 3 }]);
    expect(countCompanies([at('!!'), at('??'), at('Inc.')])).toEqual([{ company: '!!', count: 1 }, { company: '??', count: 1 }, { company: 'Inc.', count: 1 }]);
    expect(countCompanies([at('Acme Co., Ltd.'), at('Acme Sp. zo.o.'), at('Acme')])).toEqual([{ company: 'Acme Co., Ltd.', count: 3 }]);
    expect(countCompanies([at('Bank of the West'), at('Bank of West')])).toHaveLength(2);
    // Text longer than a name is compared as it is.
    const longest = 'x'.repeat(96);
    expect(countCompanies([at(longest), at(`${longest} Inc`)])).toEqual([{ company: longest, count: 2 }]);
    expect(countCompanies([at(longest), at(`${longest} GmbH`)])).toHaveLength(2);
    // Equally common spellings: the first one seen.
    expect(countCompanies([at('Łódź Labs'), at('Lodz Labs')])).toEqual([{ company: 'Łódź Labs', count: 2 }]);
    expect(countCompanies([at('Marks & Spencer'), at('Marks and Spencer')])).toEqual([{ company: 'Marks & Spencer', count: 2 }]);
    expect(countCompanies([at('राम'), at('रमा'), at('राम')])).toEqual([{ company: 'राम', count: 2 }, { company: 'रमा', count: 1 }]);
  });
});

describe('parseCsv on hostile input', () => {
  it('takes time in proportion to the text, however many quotes a cell holds', () => {
    const text = 'a"'.repeat(500_000);
    const start = performance.now();
    expect([...parseCsv(text)]).toEqual([[text]]);
    expect([...parseCsv('" " '.repeat(500_000))]).toHaveLength(1);
    // Well under a second; looking through the cell at each quote took minutes.
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it('starts quoting after spaces, and again in a cell left empty', () => {
    expect([...parseCsv('  "a,b", "" "c,d",x "y"\n"e"" ""f"')]).toEqual([['  a,b', '  c,d', 'x "y"'], ['e" "f']]);
  });
});
