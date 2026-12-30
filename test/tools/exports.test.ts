import { mkdir, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONNECTIONS_CSV } from '../helpers/connections.js';
import { ARCHIVE, call, connectionNames, failsWith, files, folderWith, harness, namesIn, offeredTools, web, withWebAndFiles } from '../helpers/connector.js';
import { tempDir, writeAged } from '../helpers/files.js';
import { serve } from '../helpers/http.js';
import { PROFILE, PROFILE_FILES } from '../helpers/profile.js';
import { zipArchive } from '../helpers/zip.js';

withWebAndFiles();

describe('linkedin_read_exported_profile', () => {
  /** A connector whose folder has these files, the first the newest. */
  const withExports = async (exports: Record<string, string | Buffer>) => {
    const folder = await folderWith(exports);
    const h = await harness({ localFileDirs: [folder] });
    return { h, folder, read: (args = {}) => call(h, 'linkedin_read_exported_profile', args) };
  };

  it('reads the profile from the newest export that has it, without signing in', async () => {
    const { h, folder, read } = await withExports({
      'Basic_LinkedInDataExport_12-01-2026.zip': zipArchive({ 'Connections.csv': CONNECTIONS_CSV }),
      'Complete_LinkedInDataExport_11-01-2026.zip': zipArchive(PROFILE_FILES).subarray(0, 500),
      'Old_LinkedInDataExport.zip': 'Not an archive',
      [ARCHIVE]: zipArchive({ ...PROFILE_FILES, 'Projects.csv': 'Projekt' }),
    });
    expect((await read()).data).toEqual({
      file: join(folder, ARCHIVE),
      sections: PROFILE,
      unreadableSections: ['projects'],
      unreadableExports: [
        { file: join(folder, 'Complete_LinkedInDataExport_11-01-2026.zip'), reason: 'The archive is damaged or incomplete: it has to be downloaded from LinkedIn again.' },
        { file: join(folder, 'Old_LinkedInDataExport.zip'), reason: 'This is not a zip archive.' },
      ],
    });
    expect((await read({ sections: ['skills', 'patents'] })).data).toMatchObject({ sections: { skills: PROFILE.skills } });
    expect((await read({ section: 'skills' })).text).toContain('Unrecognized key: "section"');
    expect(h.linkedin.requests).toEqual([]);
  });

  it('reads an export that was extracted', async () => {
    const { folder, read } = await withExports({});
    const extracted = join(folder, 'Complete_LinkedInDataExport_10-01-2026');
    await mkdir(extracted);
    for (const [name, content] of Object.entries(PROFILE_FILES)) await writeFile(join(extracted, name), content);
    const { data } = await read();
    expect(data!.sections).toEqual(PROFILE);
    expect(data!.file.startsWith(join(extracted, ''))).toBe(true);
  });

  it('says how to get an export when there is none it can read', async () => {
    const how = 'To get one, choose the larger archive at https://www.linkedin.com/mypreferences/d/download-my-data, and save the zip archive LinkedIn emails you in one of those folders.';
    const none = await withExports({ 'Skills.csv': 'Name\nMathematics' });
    expect(await none.read()).toEqual(failsWith(`No LinkedIn data export with the user's profile was found in ${none.folder}. ${how}`));
    const damaged = await withExports({ [ARCHIVE]: zipArchive(PROFILE_FILES).subarray(0, 500) });
    expect((await damaged.read()).text).toBe(
      `No LinkedIn data export with the user's profile was found in ${damaged.folder}. ${join(damaged.folder, ARCHIVE)}: The archive is damaged or incomplete: it has to be downloaded from LinkedIn again. ${how}`,
    );
    expect((await call(await harness({ localFileDirs: [] }), 'linkedin_read_exported_profile')).text).toBe(
      `No LinkedIn data export with the user's profile was found in any folder: local files are disabled. ${how}`,
    );
    expect((await offeredTools(none.h)).linkedin_read_exported_profile!.description).toContain('(the larger archive) and save it in one of the folders local files may come from.');
  });

  it('is offered only on the computer that has the export', async () => {
    const [local, remote] = [await offeredTools(await harness()), await offeredTools(await harness({ mode: 'remote' }))];
    expect(remote).not.toHaveProperty('linkedin_read_exported_profile');
    const basic = "Returns the signed-in LinkedIn member's basic profile: name, email, profile photo URL, locale and member URN.";
    expect(remote.linkedin_get_profile!.description).toBe(basic);
    expect(local.linkedin_get_profile!.description).toBe(`${basic} linkedin_read_exported_profile has the rest, such as their positions and skills.`);
  });
});

describe('linkedin_read_connections', () => {
  it('finds names however they are typed: other apostrophes and hyphens, words in another order or left out', async () => {
    const names = await connectionNames(['Jean-Luc,O’Brien,,,L’Oréal,CTO,', 'Ann Marie,Smith,,,Coca-Cola HBC,VP Sales,', 'Joanna,Smithson,,,Acme,VP of Sales,']);
    expect(await names({ query: "O'Brien" })).toEqual(['Jean-Luc O’Brien']);
    expect(await names({ query: 'jean luc o‘brien' })).toEqual(['Jean-Luc O’Brien']);
    expect(await names({ company: "L'Oreal" })).toEqual(['Jean-Luc O’Brien']);
    expect(await names({ company: 'Coca Cola' })).toEqual(['Ann Marie Smith']);
    expect(await names({ query: 'Ann Smith' })).toEqual(['Ann Marie Smith']);
    expect(await names({ query: 'Smith, Ann' })).toEqual(['Ann Marie Smith']);
    expect(await names({ query: 'smith joanna' })).toEqual(['Joanna Smithson']);
    // Only names: other text is still searched as a phrase.
    expect(await names({ query: 'VP Sales' })).toEqual(['Ann Marie Smith']);
  });

  it('finds companies and positions in other scripts, joined to another word or not', async () => {
    const names = await connectionNames(['Ada,L,,,日本IBM,,', 'Bob,J,,,هم\u200cیار,برنامه\u200cنویس,', 'Cy,K,,,राम,,', 'Di,M,,,रमा,,']);
    expect(await names({ company: 'ibm' })).toEqual(['Ada L']);
    expect(await names({ company: 'همیار' })).toEqual(['Bob J']);
    expect(await names({ company: 'یار' })).toEqual(['Bob J']);
    expect(await names({ position: 'نویس' })).toEqual(['Bob J']);
    expect(await names({ company: 'राम' })).toEqual(['Cy K']);
  });

  it('reads a local file newest first, without signing in', async () => {
    const h = await harness();
    h.auth.signedIn = false;
    const { isError, data } = await call(h, 'linkedin_read_connections', { file: join(files, 'Connections.csv') });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ total: 3, matched: 3, offset: 0 });
    expect(namesIn(data)).toEqual(['Ada Lovelace', 'Grace Hopper', 'Alan Turing']);
    expect(data!.nextOffset).toBeUndefined();
    expect(h.linkedin.requests).toHaveLength(0);
  });

  it('filters by text, company and date, and pages', async () => {
    const h = await harness();
    const read = async (args: Record<string, unknown>) =>
      (await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, ...args })).data!;
    expect(namesIn(await read({ query: 'ADMIRAL' }))).toEqual(['Grace Hopper']);
    expect(namesIn(await read({ company: 'analytical' }))).toEqual(['Ada Lovelace', 'Alan Turing']);
    expect(namesIn(await read({ connectedAfter: '2024-01-01', connectedBefore: '2025-12-31' }))).toEqual(['Grace Hopper']);
    const first = await read({ limit: 2 });
    expect(first).toMatchObject({ matched: 3, nextOffset: 2 });
    expect(namesIn(await read({ limit: 2, offset: first.nextOffset }))).toEqual(['Alan Turing']);
  });

  it('refuses a period that ends before it starts instead of finding nobody', async () => {
    const h = await harness();
    const read = (connectedAfter: string, connectedBefore: string) =>
      call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, connectedAfter, connectedBefore });
    expect(await read('2025-12-31', '2024-01-01')).toEqual(failsWith('connectedAfter (2025-12-31) is later than connectedBefore (2024-01-01), so nothing can match. Swap the dates.'));
    // A single day is a period too.
    expect((await read('2024-02-03', '2024-02-03')).data).toMatchObject({ matched: 1 });
  });

  it('lists undated connections last, and leaves them out when filtering by date', async () => {
    const names = await connectionNames([
      'Undated,One,,,,,',
      'Old,Friend,,,,,01 Jan 2020',
      'Unreadable,Date,,,,,sometime in 2023',
      'New,Friend,,,,,01 Jan 2026',
    ]);
    expect(await names({})).toEqual(['New Friend', 'Old Friend', 'Undated One', 'Unreadable Date']);
    expect(await names({ connectedAfter: '2019-01-01' })).toEqual(['New Friend', 'Old Friend']);
    expect(await names({ connectedBefore: '2030-01-01' })).toEqual(['New Friend', 'Old Friend']);
  });

  it('says how many connections a filter by date left out because their date is missing or cannot be read', async () => {
    const h = await harness();
    const csv = [
      'First Name,Last Name,Company,Connected On',
      'New,Friend,Acme,01 Jan 2026',
      'Old,Friend,Acme,01 Jan 2020',
      'No,Date,Acme,',
      'Which,Month,Acme,03/04/2026',
      'Other,Company,Globex,yesterday',
    ].join('\n');
    const read = async (args: Record<string, unknown>) => (await call(h, 'linkedin_read_connections', { csv, limit: 0, ...args })).data!;
    expect(await read({ connectedAfter: '2026-01-01' })).toMatchObject({ matched: 1, undated: 3 });
    expect(await read({ connectedBefore: '2025-12-31' })).toMatchObject({ matched: 1, undated: 3 });
    // Only those that the other filters would find.
    expect(await read({ connectedAfter: '2026-01-01', company: 'acme' })).toMatchObject({ matched: 1, undated: 2 });
    // None were left out: without a period, or where all have a date.
    expect(await read({ company: 'acme' })).toEqual({ total: 5, latestConnectedOn: '2026-01-01', matched: 4, offset: 0, connections: [] });
    expect(await read({ connectedAfter: '2026-01-01', query: 'friend' })).toEqual({ total: 5, latestConnectedOn: '2026-01-01', matched: 1, offset: 0, connections: [] });
  });

  it('says how recent the export is, whatever the filters, as newer connections are missing from it', async () => {
    const h = await harness();
    const latest = async (...dates: string[]) => {
      const csv = ['First Name,Last Name,Connected On', ...dates.map((date, n) => `Person,${n},${date}`)].join('\n');
      return (await call(h, 'linkedin_read_connections', { csv, query: 'nobody' })).data!.latestConnectedOn;
    };
    expect(await latest('01 Jan 2020', '05 Mar 2024', '', '28 Feb 2023', 'yesterday')).toBe('2024-03-05');
    expect(await latest('', 'yesterday')).toBeUndefined();
  });

  it('matches companies and text regardless of accents, and any of several companies', async () => {
    const names = await connectionNames([
      'Zofia,Wójcik,,,Łódzka Spółka,Księgowa,01 Oct 2026',
      'Jan,Kowalski,,,XYZ Sp. z o.o.,Engineer,02 Sep 2026',
      'Anna,Nowak,,,abc Group,Designer,03 Aug 2026',
      'Piotr,Zieliński,,,Other,Engineer,04 Jul 2026',
    ]);
    expect(await names({ company: 'lodzka spolka' })).toEqual(['Zofia Wójcik']);
    expect(await names({ query: 'WOJCIK' })).toEqual(['Zofia Wójcik']);
    expect(await names({ query: 'zielinski' })).toEqual(['Piotr Zieliński']);
    expect(await names({ company: ['xyz', 'ABC'] })).toEqual(['Jan Kowalski', 'Anna Nowak']);
    expect(await names({ company: ['xyz', 'abc'], query: 'engineer' })).toEqual(['Jan Kowalski']);
  });

  it('finds names of scripts without spaces as they are written, family name first, and in parts', async () => {
    const names = await connectionNames([
      '小龙,李,,,Acme,Engineer,01 Oct 2026',
      '太郎,山田,,,Acme,Designer,02 Sep 2026',
      '철수,김,,,Other,Engineer,03 Aug 2026',
      // Entered the other way round.
      'さくら,すずき,,,Other,Analyst,04 Jul 2026',
      'タナカ,ケン,,,Other,Analyst,05 Jun 2026',
      'Ann,Lee,,,Other,Analyst,06 May 2026',
    ]);
    for (const query of ['李小龙', '李小', '李 小龙', '小龙 李', '小龙李', '小龙']) expect(await names({ query })).toEqual(['小龙 李']);
    expect(await names({ query: '山田太郎' })).toEqual(['太郎 山田']);
    expect(await names({ query: '김철수' })).toEqual(['철수 김']);
    expect(await names({ query: 'すずきさくら' })).toEqual(['さくら すずき']);
    expect(await names({ query: 'タナカケン' })).toEqual(['タナカ ケン']);
    // With words from other places, too.
    expect(await names({ query: '李小龙 acme' })).toEqual(['小龙 李']);
    expect(await names({ query: '李小龙 other' })).toEqual([]);
    expect(await names({ query: '李太郎' })).toEqual([]);
    // Elsewhere, a name is only ever its words.
    expect(await names({ query: 'LeeAnn' })).toEqual([]);
    expect(await names({ query: 'AnnLee' })).toEqual([]);
  });

  it('matches the start of words, so a short company name finds only that company', async () => {
    const names = await connectionNames([
      'Anna,Bank,,,ING Bank,Analyst,01 Oct 2026',
      'Joanna,Boe,,,Boeing,Engineer,02 Sep 2026',
      'Marek,Agent,,,Digital Marketing Agency,Lead,03 Aug 2026',
      'Ewa,Young,,,EY,Consultant,04 Jul 2026',
      'Dan,Mouse,,,Disney,Producer,05 Jun 2026',
    ]);
    expect(await names({ company: 'ING' })).toEqual(['Anna Bank']);
    expect(await names({ company: ['ey', 'boeing'] })).toEqual(['Joanna Boe', 'Ewa Young']);
    expect(await names({ query: 'ann' })).toEqual(['Anna Bank']);
    expect(await names({ query: 'ey' })).toEqual(['Ewa Young']);
  });

  it('finds the words of a query in different fields when nobody matches it as a phrase', async () => {
    const names = await connectionNames([
      'Ann,Smith,https://www.linkedin.com/in/annsmith,ann@acme.com,Acme Corp,VP of Engineering,05 Oct 2026',
      'Bob,Jones,https://www.linkedin.com/in/bobjones,,Google,Software Engineer,04 Oct 2026',
      'Cy,Lee,https://www.linkedin.com/in/cylee,,Google,Software Sales,03 Oct 2026',
      'Dan,Poe,https://www.linkedin.com/in/danpoe,,Engineer Software Google,,02 Oct 2026',
    ]);
    expect(await names({ query: 'ann acme' })).toEqual(['Ann Smith']);
    expect(await names({ query: 'Software Engineer at Google' })).toEqual(['Bob Jones', 'Dan Poe']);
    expect(await names({ query: 'vice president acme' })).toEqual(['Ann Smith']);
    // Every word counts.
    expect(await names({ query: 'software engineer at acme' })).toEqual([]);
    // Someone matches the phrase, so the words on their own don't count, even when another filter leaves that someone out.
    expect(await names({ query: 'software engineer' })).toEqual(['Bob Jones']);
    expect(await names({ query: 'software engineer', connectedBefore: '2026-10-02' })).toEqual([]);
    // The other filters apply to what the words find too.
    expect(await names({ query: 'google engineer', connectedBefore: '2026-10-03' })).toEqual(['Dan Poe']);
  });

  it('tells by the address of a profile whether that person is a connection', async () => {
    const names = await connectionNames([
      'Ann,Smith,https://www.linkedin.com/in/annsmith,,Acme,,05 Oct 2026',
      'Łukasz,Żak,https://www.linkedin.com/in/%C5%82ukasz-%C5%BCak-1a2b,,LinkedIn,,04 Oct 2026',
      'No,Address,,,Acme,,03 Oct 2026',
    ]);
    for (const query of [
      'https://www.linkedin.com/in/annsmith',
      // As browsers show it, and with what links from LinkedIn's own pages add.
      'https://www.linkedin.com/in/annsmith/',
      ' https://pl.linkedin.com/in/AnnSmith/?originalSubdomain=pl ',
      'http://linkedin.com/in/annsmith/details/experience/',
      'linkedin.com/in/annsmith#about',
      'Ann Smith, linkedin.com/in/annsmith',
    ]) {
      expect(await names({ query }), query).toEqual(['Ann Smith']);
    }
    for (const query of ['https://www.linkedin.com/in/łukasz-żak-1a2b/', 'https://www.linkedin.com/in/%c5%82ukasz-%c5%bcak-1a2b/']) {
      expect(await names({ query }), query).toEqual(['Łukasz Żak']);
    }
    // Someone else, whose address starts the same.
    expect(await names({ query: 'https://www.linkedin.com/in/ann' })).toEqual([]);
    expect(await names({ query: 'https://www.linkedin.com/in/annsmith2' })).toEqual([]);
    // What names the member can be searched for as well, but not the rest of the address, which everyone has.
    expect(await names({ query: 'annsmith' })).toEqual(['Ann Smith']);
    expect(await names({ query: 'LinkedIn' })).toEqual(['Łukasz Żak']);
  });

  it('says how to write a date it cannot read', async () => {
    const h = await harness();
    for (const connectedAfter of ['December 2026', '2026-02-30']) {
      expect(await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, connectedAfter })).toEqual(failsWith(
        `Input validation error: Invalid arguments for tool linkedin_read_connections: connectedAfter: "${connectedAfter}" is not a date. Write it as YYYY-MM-DD, such as 2026-12-31.`,
      ));
    }
  });

  it('finds positions by their words in any order, for any of several names of the job', async () => {
    const names = await connectionNames([
      'Ann,Smith,,,Acme,Director of Marketing,05 Oct 2026',
      'Bob,Jones,,,Acme,"Senior Software Development Engineer",04 Oct 2026',
      'Cy,Lee,,,Marketing Directors Ltd,CTO,03 Oct 2026',
      'Zofia,Lis,,,Other,Chief Technology Officer,02 Oct 2026',
      'Dan,Poe,,,Acme,,01 Oct 2026',
    ]);
    expect(await names({ position: 'marketing director' })).toEqual(['Ann Smith']);
    expect(await names({ position: 'Software Engineer' })).toEqual(['Bob Jones']);
    expect(await names({ position: ['CTO', 'chief technology officer'] })).toEqual(['Cy Lee', 'Zofia Lis']);
    expect(await names({ position: 'engineer', company: 'other' })).toEqual([]);
    // Matched from the start of words, as elsewhere: "rector" is not a director.
    expect(await names({ position: 'rector' })).toEqual([]);
    expect(await names({ position: ' ' })).toHaveLength(5);
  });

  it('finds positions with little words left out and titles abbreviated', async () => {
    const names = await connectionNames([
      'Ann,Smith,,,Acme,VP Engineering,05 Oct 2026',
      'Bob,Jones,,,Acme,"Vice President, Engineering",04 Oct 2026',
      'Cy,Lee,,,Acme,Engineering Director,03 Oct 2026',
    ]);
    expect(await names({ position: 'VP of Engineering' })).toEqual(['Ann Smith', 'Bob Jones']);
    expect(await names({ position: ['Director of Engineering', 'president'] })).toEqual(['Bob Jones', 'Cy Lee']);
  });

  it('finds a company however its name is written, and a job by its plural', async () => {
    const names = await connectionNames([
      'Ann,Smith,,,Open AI,Recruiter,05 Oct 2026',
      'Bob,Jones,,,OpenAI,Senior Recruiter,04 Oct 2026',
      'Cy,Lee,,,"Acme, Inc.",CTO,03 Oct 2026',
      'Dan,Poe,,,Acme,Recruiter,02 Oct 2026',
      'Eve,Roe,,,,Recruiter,01 Oct 2026',
    ]);
    expect(await names({ company: 'openai' })).toEqual(['Ann Smith', 'Bob Jones']);
    expect(await names({ company: 'Acme LLC' })).toEqual(['Cy Lee', 'Dan Poe']);
    expect(await names({ company: ['Acme LLC', 'open ai'], position: 'recruiters' })).toEqual(['Ann Smith', 'Bob Jones', 'Dan Poe']);
    expect(await names({ company: [' ', ''] })).toHaveLength(5);
  });

  it('suggests what a company or person nobody matches may be, whatever the other filters', async () => {
    const h = await harness();
    const csv = [
      'First Name,Last Name,Company,Position,Connected On',
      'Catherine,Miller,Goldman Sachs,Analyst,05 Oct 2026',
      'Bob,Jones,"Goldman Sachs & Co.",Analyst,04 Oct 2026',
      'Cy,Lee,Goldman Sachs,Analyst,03 Oct 2026',
      'Dan,Goldmann,Accenture,Analyst,02 Oct 2026',
    ].join('\n');
    const read = async (args: Record<string, unknown>) => (await call(h, 'linkedin_read_connections', { csv, limit: 0, ...args })).data!;
    expect(await read({ company: 'Goldmann Sachs' })).toEqual({
      total: 4,
      latestConnectedOn: '2026-10-05',
      matched: 0,
      offset: 0,
      connections: [],
      didYouMean: [{ searched: 'Goldmann Sachs', similar: ['Goldman Sachs'] }],
    });
    // One that isn't there, among others that are.
    expect(await read({ company: ['goldman', 'Accenure', 'Initech'] })).toMatchObject({ matched: 3, didYouMean: [{ searched: 'Accenure', similar: ['Accenture'] }] });
    // People and companies.
    expect((await read({ query: 'Katherine Miller' })).didYouMean).toEqual([{ searched: 'Katherine Miller', similar: ['Catherine Miller'] }]);
    expect((await read({ query: 'Accenure', company: 'goldmen' })).didYouMean).toEqual([
      { searched: 'Accenure', similar: ['Accenture'] },
      { searched: 'goldmen', similar: ['Goldman Sachs'] },
    ]);
    // Only for what nobody in the whole file matches, not for a combination of filters, and only names that are close.
    for (const args of [{}, { company: 'Accenture', query: 'Miller' }, { company: 'goldman', connectedAfter: '2027-01-01' }, { company: 'Initech' }, { query: 'nobody' }, { position: 'analist' }]) {
      expect((await read(args)).didYouMean, JSON.stringify(args)).toBeUndefined();
    }
    // The first ten of a long list.
    const many = (await read({ company: Array.from({ length: 11 }, () => 'Accenure') })).didYouMean;
    expect(many).toHaveLength(10);
  });

  it('lists 50 connections unless asked for more, up to 200, in as few characters as it can', async () => {
    const h = await harness();
    const csv = ['First Name,Last Name,Company', ...Array.from({ length: 250 }, (_, index) => `Ada,L${index},Acme`)].join('\n');
    const first = await call(h, 'linkedin_read_connections', { csv });
    expect(first.data).toMatchObject({ matched: 250, nextOffset: 50 });
    expect(first.data!.connections).toHaveLength(50);
    expect(first.data!.connections[0]).toEqual({ name: 'Ada L0', company: 'Acme' });
    expect(first.text).toBe(JSON.stringify(first.data));
    expect((await call(h, 'linkedin_read_connections', { csv, limit: 200 })).data!.connections).toHaveLength(200);
    expect((await call(h, 'linkedin_read_connections', { csv, limit: 201 })).isError).toBe(true);
  });

  it('refuses a filter it does not have, rather than returning every connection', async () => {
    const h = await harness();
    const { isError, text } = await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, title: 'engineer' });
    expect(isError).toBe(true);
    expect(text).toContain('Unrecognized key: "title"');
  });

  it('takes filters of up to 200 characters, alone or in a list', async () => {
    const h = await harness();
    const refused = 'A filter can have at most 200 characters. Shorten it: the first words are enough to match.';
    const read = (args: Record<string, unknown>) => call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, ...args });
    const long = 'x'.repeat(201);
    for (const [args, path] of [
      [{ query: long }, 'query'],
      [{ company: long }, 'company'],
      [{ company: ['acme', long] }, 'company.1'],
      [{ position: long }, 'position'],
      [{ position: ['cto', long] }, 'position.1'],
    ] as const) {
      expect(await read(args)).toEqual(failsWith(`Input validation error: Invalid arguments for tool linkedin_read_connections: ${path}: ${refused}`));
    }
    const longest = 'x'.repeat(200);
    expect((await read({ query: longest, company: [longest], position: longest })).data).toMatchObject({ total: 3, matched: 0 });
  });

  it('counts connections per company, optionally without listing them', async () => {
    const h = await harness();
    const { data } = await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, limit: 0, companyCounts: 1 });
    expect(data).toMatchObject({
      total: 3,
      matched: 3,
      connections: [],
      companies: [{ company: 'Analytical Engines', count: 2 }],
      companiesTotal: 2,
      withoutCompany: 0,
    });
    expect(data!.nextOffset).toBeUndefined();
    const filtered = await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV, query: 'grace', companyCounts: 10 });
    expect(filtered.data!.companies).toEqual([{ company: 'US Navy', count: 1 }]);
    expect((await call(h, 'linkedin_read_connections', { csv: CONNECTIONS_CSV })).data!.companies).toBeUndefined();
  });

  it('reads URLs, and refuses local files in remote mode', async () => {
    const remote = await harness({ mode: 'remote' });
    expect((await call(remote, 'linkedin_read_connections', { file: `${web.url}/Connections.csv` })).data!.total).toBe(3);
    const local = await call(remote, 'linkedin_read_connections', { file: join(files, 'Connections.csv') });
    expect(local.isError).toBe(true);
    expect(local.text).toMatch(/Local files cannot be read/);
  });

  it('opens no links in local mode, where it may run without asking the user', async () => {
    let visits = 0;
    const site = await serve((_req, res) => {
      visits += 1;
      res.end(CONNECTIONS_CSV);
    });
    const h = await harness();
    for (const file of [`${site.url}/?q=secret`, ` ${site.url.toUpperCase()}/`]) {
      expect(await call(h, 'linkedin_read_connections', { file })).toEqual(failsWith(
        `This doesn't open links. Have the user save the file in one of the folders local files may come from (${files}), and pass its name or path.`,
      ));
    }
    expect(visits).toBe(0);
    const { file } = (await offeredTools(h)).linkedin_read_connections!.inputSchema.properties as Record<string, { description: string }>;
    expect(file!.description).toBe(`Connections.csv or LinkedIn's export zip archive, as a local file in ${files} (its absolute path, or just its name) or a base64 data: URI.`);
  });

  it('reads the zip archive LinkedIn sends, and finds the newest export when given no file', async () => {
    const downloads = await folderWith({ [ARCHIVE]: zipArchive({ 'Profile.csv': 'First Name,Last Name', 'Connections.csv': CONNECTIONS_CSV }) });
    const archive = join(downloads, ARCHIVE);
    const h = await harness({ localFileDirs: [downloads] });
    expect((await call(h, 'linkedin_read_connections', { file: archive, limit: 0 })).data).toEqual({ total: 3, latestConnectedOn: '2026-10-15', matched: 3, offset: 0, connections: [] });
    expect((await call(h, 'linkedin_read_connections', { limit: 0 })).data).toEqual({ file: archive, total: 3, latestConnectedOn: '2026-10-15', matched: 3, offset: 0, connections: [] });
  });

  it('passes over a newer export without Connections.csv, such as one requested for messages', async () => {
    const newest = 'Basic_LinkedInDataExport_10-20-2026.zip';
    const downloads = await folderWith({ [newest]: zipArchive({ 'messages.csv': 'CONVERSATION ID,FROM' }), [ARCHIVE]: zipArchive({ 'Connections.csv': CONNECTIONS_CSV }) });
    const [newer, older] = [newest, ARCHIVE].map((name) => join(downloads, name));
    const h = await harness({ localFileDirs: [downloads] });
    expect((await call(h, 'linkedin_read_connections', { limit: 0 })).data).toEqual({ file: older, total: 3, latestConnectedOn: '2026-10-15', matched: 3, offset: 0, connections: [] });
    // Given by name, the archive without the connections is still refused.
    expect((await call(h, 'linkedin_read_connections', { file: newer })).text).toMatch(/^This zip archive has no Connections\.csv\./);
  });

  it('passes over newer files that only look like an export, and says which and why', async () => {
    const downloads = await tempDir('downloads');
    const paths = ['Basic_LinkedInDataExport_10-18-2026.zip', 'connections (1).csv', 'Basic_LinkedInDataExport_10-20-2026.zip'].map((name) => join(downloads, name));
    const [good, unrelated, large] = paths as [string, string, string];
    await writeAged(good, 2, zipArchive({ 'Connections.csv': CONNECTIONS_CSV }));
    await writeAged(unrelated, 1, 'Date,Amount\n2026-10-01,12.50\n');
    await writeFile(large, '');
    await truncate(large, 100 * 1024 * 1024 + 1);
    const h = await harness({ localFileDirs: [downloads] });
    const skippedFiles = [
      { file: large, reason: `${large} is larger than 100 MB.` },
      { file: unrelated, reason: expect.stringMatching(/^This is not a LinkedIn Connections\.csv: /) },
    ];
    expect((await call(h, 'linkedin_read_connections', { limit: 0 })).data).toMatchObject({ file: good, total: 3, skippedFiles });

    // Without one to read, it says what is wrong with each, so that the user can tell which they meant.
    const refusal = async () => (await call(h, 'linkedin_read_connections')).text;
    const reasons =
      `No LinkedIn data export that could be read was found in ${downloads}. ${large}: ${large} is larger than 100 MB. ${unrelated}: This is not a LinkedIn Connections.csv: ` +
      'no "First Name,Last Name,..." header row was found. Download it from LinkedIn under Settings → Data privacy → Get a copy of your data. ';
    const hint = "If the user has another export, pass its path; otherwise request one at https://www.linkedin.com/mypreferences/d/download-my-data (choose Connections).";
    await writeAged(good, 2, zipArchive({ 'messages.csv': 'CONVERSATION ID,FROM' }));
    expect(await refusal()).toBe(`${reasons}The other export there is damaged or without a Connections.csv. ${hint}`);
    await writeAged(join(downloads, 'Basic_LinkedInDataExport_10-01-2026.zip'), 3, 'PK\x03\x04');
    expect(await refusal()).toBe(`${reasons}The other 2 exports there are damaged or without a Connections.csv. ${hint}`);
    await rm(good);
    await rm(join(downloads, 'Basic_LinkedInDataExport_10-01-2026.zip'));
    expect(await refusal()).toBe(`${reasons}${hint}`);
  });

  it('passes over a newer export that is damaged, and says so', async () => {
    const downloads = await tempDir('downloads');
    const [oldest, damaged, newest] = [18, 19, 20].map((day) => join(downloads, `Basic_LinkedInDataExport_10-${day}-2026.zip`)) as [string, string, string];
    const archive = zipArchive({ 'Connections.csv': CONNECTIONS_CSV });
    await writeAged(oldest, 2, archive);
    await writeAged(damaged, 1, archive.subarray(0, archive.length - 10));
    await writeAged(newest, 0, zipArchive({ 'messages.csv': 'CONVERSATION ID,FROM' }));
    const h = await harness({ localFileDirs: [downloads] });
    expect((await call(h, 'linkedin_read_connections', { limit: 0 })).data).toEqual({
      file: oldest,
      damagedFiles: [damaged],
      total: 3,
      latestConnectedOn: '2026-10-15',
      matched: 3,
      offset: 0,
      connections: [],
    });
    // Given by name, it is the one the user wants.
    expect((await call(h, 'linkedin_read_connections', { file: damaged })).text).toBe('This zip archive is damaged or incomplete. Download it from LinkedIn again.');
  });

  it('names the damaged exports when no other has the connections', async () => {
    const downloads = await tempDir('downloads');
    const [first, second, third] = [20, 19, 18].map((day) => join(downloads, `Basic_LinkedInDataExport_10-${day}-2026.zip`)) as [string, string, string];
    const archive = zipArchive({ 'Connections.csv': CONNECTIONS_CSV });
    const h = await harness({ localFileDirs: [downloads] });
    const again =
      'Download the archive again at https://www.linkedin.com/mypreferences/d/download-my-data, or request a new one there (choose Connections), and save it in one of those folders.';
    await writeAged(first, 0, archive.subarray(0, archive.length - 10));
    expect(await call(h, 'linkedin_read_connections')).toEqual(failsWith(`The LinkedIn data export in ${downloads} (${first}) is damaged or incomplete. ${again}`));
    await writeAged(second, 1, archive.subarray(0, archive.length - 10));
    expect((await call(h, 'linkedin_read_connections')).text).toBe(
      `The LinkedIn data exports in ${downloads} (${first}, ${second}) are damaged or incomplete. ${again}`,
    );
    await writeAged(third, 2, zipArchive({ 'messages.csv': 'CONVERSATION ID,FROM' }));
    expect((await call(h, 'linkedin_read_connections')).text).toBe(
      `The LinkedIn data exports in ${downloads} (${first}, ${second}) are damaged or incomplete, and ${third} has no Connections.csv. ${again}`,
    );
    await writeAged(second, 1, zipArchive({ 'Profile.csv': 'First Name,Last Name' }));
    expect((await call(h, 'linkedin_read_connections')).text).toBe(
      `The LinkedIn data export in ${downloads} (${first}) is damaged or incomplete, and ${second}, ${third} have no Connections.csv. ${again}`,
    );
  });

  it('names the exports when none has Connections.csv', async () => {
    const downloads = await tempDir('downloads');
    const desktop = await tempDir('desktop');
    const archive = join(downloads, 'Basic_LinkedInDataExport_10-20-2026.zip');
    await writeFile(archive, zipArchive({ 'messages.csv': 'CONVERSATION ID,FROM' }));
    expect(await call(await harness({ localFileDirs: [downloads, desktop] }), 'linkedin_read_connections')).toEqual(failsWith(
      `The LinkedIn data export in ${downloads}, ${desktop} (${archive}) has no Connections.csv. Request your data again at ` +
        'https://www.linkedin.com/mypreferences/d/download-my-data, choose Connections, and save the zip archive LinkedIn emails you in one of those folders.',
    ));
    const second = join(desktop, 'Basic_LinkedInDataExport_10-19-2026.zip');
    await writeAged(second, 1, zipArchive({ 'Profile.csv': 'First Name,Last Name' }));
    expect((await call(await harness({ localFileDirs: [downloads, desktop] }), 'linkedin_read_connections')).text).toBe(
      `The LinkedIn data exports in ${downloads}, ${desktop} (${archive}, ${second}) have no Connections.csv. Request your data again at ` +
        'https://www.linkedin.com/mypreferences/d/download-my-data, choose Connections, and save the zip archive LinkedIn emails you in one of those folders.',
    );
  });

  it('says how to get an export when none is found', async () => {
    const empty = await tempDir('downloads');
    expect(await call(await harness({ localFileDirs: [empty] }), 'linkedin_read_connections')).toEqual(failsWith(
      `No LinkedIn data export was found in ${empty}. Request one at https://www.linkedin.com/mypreferences/d/download-my-data (choose Connections) ` +
        'and save the zip archive LinkedIn emails you in one of those folders, or pass its path.',
    ));
    // The export may be there already, in a folder the setting misspells: LinkedIn takes a while to make another.
    const typo = join(empty, 'Dowloads');
    expect((await call(await harness({ localFileDirs: [typo] }), 'linkedin_read_connections')).text).toBe(
      `No LinkedIn data export was found in ${typo}. There is no folder ${typo}: "Folders for local files" (LINKEDIN_FILE_DIRS) sets where to look. ` +
        'If you have none yet, request one at https://www.linkedin.com/mypreferences/d/download-my-data (choose Connections) ' +
        'and save the zip archive LinkedIn emails you in one of those folders, or pass its path.',
    );
    expect((await call(await harness({ localFileDirs: [] }), 'linkedin_read_connections')).text).toMatch(
      /^No LinkedIn data export was found in any folder: local files are disabled\. /,
    );
  });

  it('needs file or csv in remote mode, not both, and rejects other files', async () => {
    expect((await call(await harness({ mode: 'remote' }), 'linkedin_read_connections')).text).toBe('Pass either file or csv.');
    // Blank arguments are ones Claude left out.
    expect((await call(await harness({ mode: 'remote' }), 'linkedin_read_connections', { file: '', csv: ' ' })).text).toBe('Pass either file or csv.');
    const h = await harness();
    expect((await call(h, 'linkedin_read_connections', { file: '', csv: CONNECTIONS_CSV })).data!.total).toBe(3);
    expect((await call(h, 'linkedin_read_connections', { file: join(files, 'Connections.csv'), csv: CONNECTIONS_CSV })).text).toBe(
      'Pass either file or csv, not both.',
    );
    expect((await call(h, 'linkedin_read_connections', { file: join(files, 'photo.png') })).text).toMatch(/not a LinkedIn Connections\.csv/);
  });
});
