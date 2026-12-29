import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { MissingDataError } from '../src/linkedin/data-export.js';
import { findSharesExports, parseShares } from '../src/linkedin/shares.js';
import { DamagedZipError } from '../src/linkedin/zip.js';
import { tempDir } from './helpers/files.js';
import { SHARES_CSV } from './helpers/shares.js';
import { zipArchive } from './helpers/zip.js';

const HEADER = 'Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility';
const LINK = 'https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A';
const parse = (...rows: string[]) => parseShares(Buffer.from([HEADER, ...rows].join('\r\n')));
const texts = (...cells: string[]) => parse(...cells.map((cell, index) => `2026-01-01 00:00:00,${LINK}${index},${cell},,,`)).map(({ text }) => text);

describe('parseShares', () => {
  const posts = [
    {
      postUrn: 'urn:li:share:7300000000000000003',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:7300000000000000003/',
      text: 'Hiring in Łódź!\n\nTwo "senior" roles, one team.\nApply by Friday',
      publishedAt: '2026-03-02T08:30:15.000Z',
    },
    {
      postUrn: 'urn:li:ugcPost:7300000000000000002',
      url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:7300000000000000002/',
      text: 'Our Q3 results, in short',
      publishedAt: '2025-10-20T14:00:00.000Z',
    },
    { postUrn: 'urn:li:share:7300000000000000001', url: 'https://www.linkedin.com/feed/update/urn:li:share:7300000000000000001/', text: '', publishedAt: '2024-01-05T10:00:00.000Z' },
  ];

  it('reads the posts of an export, from the file or the archive it comes in', () => {
    expect(parseShares(Buffer.from(SHARES_CSV))).toEqual(posts);
    for (const name of ['Shares.csv', 'export/shares.csv', 'Shares_123.csv']) {
      expect(parseShares(zipArchive({ 'Connections.csv': 'x', 'InstantReposts.csv': 'x', [name]: SHARES_CSV })), name).toEqual(posts);
    }
  });

  it('takes off the quotes LinkedIn puts around each line, and only those', () => {
    expect(texts('"One""\r\n""""\r\n""Two"')).toEqual(['One\n\nTwo']);
    // Quotes the member wrote, at the start and end of lines too.
    expect(texts('"He said """"hi""""""\n""""""Hi"""" yourself"')).toEqual(['He said ""hi""\n""Hi"" yourself']);
    // Written without them.
    expect(texts('"One\nTwo"', '"""Quoted""\nplain"', '"plain\n""Quoted"""', '"""One line"""')).toEqual(['One\nTwo', '"Quoted"\nplain', 'plain\n"Quoted"', '"One line"']);
  });

  it('reads times in UTC, and leaves out those it cannot read', () => {
    const times = (...dates: string[]) => parse(...dates.map((date, index) => `${date},${LINK}${index},Hi,,,`)).map(({ publishedAt }) => publishedAt);
    expect(times('2026-10-15 08:30:01', '2026-10-15T08:30', ' 2026-10-15 08:30:01 UTC')).toEqual(['2026-10-15T08:30:01.000Z', '2026-10-15T08:30:00.000Z', '2026-10-15T08:30:01.000Z']);
    expect(times('', '15/10/2026 08:30', '2026-13-45 08:30:01', '2026-10-15')).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('leaves out rows whose link names no post, and lists a post once', () => {
    expect(parse(',https://www.linkedin.com/in/ada,Hi,,,', ',,Hi,,,', '', `,${LINK}1,First,,,`, `,${LINK}1,Last,,,`, '2026-01-01').map(({ postUrn, text }) => [postUrn, text])).toEqual([['urn:li:share:1', 'Last']]);
  });

  it('goes by the names of the columns, not their order', () => {
    expect(parseShares(Buffer.from(`sharecommentary;Other;ShareLink\nHi;x;${LINK}1`))).toEqual([
      { postUrn: 'urn:li:share:1', url: 'https://www.linkedin.com/feed/update/urn:li:share:1/', text: 'Hi', publishedAt: undefined },
    ]);
  });

  it('says why other files cannot be read, without quoting them', () => {
    const other = new UserInputError('This is not a LinkedIn Shares.csv: it has no header row with ShareLink and ShareCommentary.');
    for (const text of ['', 'Ticker,Shares\nACME,100', 'ShareLink,Date\nx,y']) expect(() => parseShares(Buffer.from(text)), text).toThrow(other);
    expect(() => parseShares(zipArchive({ 'Connections.csv': 'x', 'My Shares.csv': SHARES_CSV }))).toThrow(new MissingDataError('This zip archive has no Shares.csv.'));
    expect(() => parseShares(zipArchive({ 'Shares.csv': SHARES_CSV }).subarray(0, 60))).toThrow(DamagedZipError);
    expect(() => parseShares(Buffer.alloc(20 * 1024 * 1024 + 1, ' '))).toThrow(new UserInputError('The file is larger than 20 MB.'));
  });
});

describe('findSharesExports', () => {
  it('finds archives, the file itself and extracted folders, newest first', async () => {
    const dir = await tempDir('shares');
    const names = ['Complete_LinkedInDataExport_10-01-2026.zip', 'Shares.csv', 'Shares (1).csv', join('Basic_LinkedInDataExport_01-02-2026', 'Shares_12.csv')];
    await mkdir(join(dir, 'Basic_LinkedInDataExport_01-02-2026'));
    for (const [age, name] of [...names, 'My Shares.csv', 'Shares.csv.bak', 'Shares.xlsx', 'Connections.csv', join('Basic_LinkedInDataExport_01-02-2026', 'Connections.csv')].entries()) {
      await writeFile(join(dir, name), 'x');
      await utimes(join(dir, name), new Date(), new Date(Date.now() - age * 60_000));
    }
    expect(await findSharesExports([dir, join(dir, 'missing')])).toEqual(names.map((name) => join(dir, name)));
  });

  it('does not take long over a name made to be slow', () => {
    const start = performance.now();
    expect(() => parseShares(zipArchive({ [`Shares${'1'.repeat(60_000)}x`]: 'x' }))).toThrow(MissingDataError);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
