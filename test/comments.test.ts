import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { findCommentsExports, parseComments } from '../src/linkedin/comments.js';
import { MissingDataError } from '../src/linkedin/data-export.js';
import { commentLink, COMMENTS_CSV } from './helpers/comments.js';
import { tempDir } from './helpers/files.js';
import { zipArchive } from './helpers/zip.js';

describe('parseComments', () => {
  const comments = [
    { url: commentLink('activity:7123', '42'), id: '42', postUrn: 'urn:li:activity:7123', text: 'Congrats, Łukasz!\nWell "deserved"', commentedAt: '2026-03-02T08:30:15.000Z' },
    { url: 'https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A7300000000000000002', postUrn: 'urn:li:ugcPost:7300000000000000002', text: 'See you there', commentedAt: '2025-10-20T14:00:00.000Z' },
    { url: 'https://www.linkedin.com/pulse/on-engines-ada-lovelace', text: 'Good read', commentedAt: '2024-01-05T10:00:00.000Z' },
  ];

  it('reads the comments of an export, from the file or the archive it comes in', () => {
    expect(parseComments(Buffer.from(COMMENTS_CSV))).toEqual(comments);
    for (const name of ['Comments.csv', 'export/comments.csv', 'Comments_123.csv']) {
      expect(parseComments(zipArchive({ 'Connections.csv': 'x', [name]: COMMENTS_CSV })), name).toEqual(comments);
    }
  });

  it('goes by the names of the columns, and leaves out rows without a link', () => {
    const rows = ['Other;LINK;message', 'x; https://www.linkedin.com/x ;Hi', 'x; ;Lost', 'Lost', '', ';https://www.linkedin.com/y'];
    expect(parseComments(Buffer.from(rows.join('\n')))).toEqual([
      { url: 'https://www.linkedin.com/x', text: 'Hi' },
      { url: 'https://www.linkedin.com/y', text: '' },
    ]);
  });

  it('says why other files cannot be read, without quoting them', () => {
    const other = new UserInputError('This is not a LinkedIn Comments.csv: it has no header row with Link and Message.');
    for (const text of ['', 'Date,Comments\n1,100', 'Link,Date\nx,y']) expect(() => parseComments(Buffer.from(text)), text).toThrow(other);
    expect(() => parseComments(zipArchive({ 'Connections.csv': 'x', 'My Comments.csv': COMMENTS_CSV }))).toThrow(new MissingDataError('This zip archive has no Comments.csv.'));
    expect(() => parseComments(Buffer.alloc(20 * 1024 * 1024 + 1, ' '))).toThrow(new UserInputError('The file is larger than 20 MB.'));
  });
});

describe('findCommentsExports', () => {
  it('finds archives, the file itself and extracted folders, newest first', async () => {
    const dir = await tempDir('comments');
    const folder = 'Complete_LinkedInDataExport_01-02-2026';
    await mkdir(join(dir, folder));
    const names = ['Complete_LinkedInDataExport_10-01-2026.zip', 'Comments (1).csv', join(folder, 'Comments.csv')];
    for (const [age, name] of [...names, 'My Comments.csv', join(folder, 'Shares.csv')].entries()) {
      await writeFile(join(dir, name), 'x');
      await utimes(join(dir, name), new Date(), new Date(Date.now() - age * 60_000));
    }
    expect(await findCommentsExports([dir])).toEqual(names.map((name) => join(dir, name)));
  });
});
