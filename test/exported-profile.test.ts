import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { MissingDataError } from '../src/linkedin/data-export.js';
import { findProfileExports, PROFILE_SECTIONS, type ProfileSection, readExportedProfile } from '../src/linkedin/exported-profile.js';
import { DamagedZipError } from '../src/linkedin/zip.js';
import { tempDir } from './helpers/files.js';
import { PROFILE, PROFILE_FILES } from './helpers/profile.js';
import { zipArchive } from './helpers/zip.js';

const readZip = (data: Buffer, sections: ProfileSection[] = PROFILE_SECTIONS) => readExportedProfile('export.zip', sections, async () => data);
const readFiles = (files: Record<string, string | Buffer>, sections?: ProfileSection[]) => readZip(zipArchive(files), sections);

describe('readExportedProfile', () => {
  it('reads what the export has of the profile, but no address or date of birth', async () => {
    expect(await readFiles(PROFILE_FILES)).toEqual({ sections: PROFILE, unreadable: [] });
    expect(await readFiles({ 'Connections.csv': 'x', 'data/positions_12.csv': PROFILE_FILES['Positions.csv'], 'My Skills.csv': 'x' })).toEqual({ sections: { positions: PROFILE.positions }, unreadable: [] });
  });

  it('reads every section by the header that tells it', async () => {
    const files = {
      'Education.csv': 'School Name,Degree Name\nCambridge,None',
      'Certifications.csv': 'Authority,Url\nAcme,x',
      'Projects.csv': 'Title\nNote G',
      'Courses.csv': 'Name,Number\nAlgebra,1',
      'Honors.csv': 'Title,Issued On\nMedal,Jan 1843',
      'Publications.csv': 'Name,Publisher\nSketch,Taylor',
      'Patents.csv': 'Title,Number\nLoop,7',
      'Organizations.csv': 'Name,Position\nSociety,Member',
      'Volunteering.csv': 'Company Name,Role\nSchool,Teacher',
    };
    expect(await readFiles(files)).toEqual({
      sections: {
        education: [{ 'School Name': 'Cambridge', 'Degree Name': 'None' }],
        certifications: [{ Authority: 'Acme', Url: 'x' }],
        projects: [{ Title: 'Note G' }],
        courses: [{ Name: 'Algebra', Number: '1' }],
        honors: [{ Title: 'Medal', 'Issued On': 'Jan 1843' }],
        publications: [{ Name: 'Sketch', Publisher: 'Taylor' }],
        patents: [{ Title: 'Loop', Number: '7' }],
        organizations: [{ Name: 'Society', Position: 'Member' }],
        volunteering: [{ 'Company Name': 'School', Role: 'Teacher' }],
      },
      unreadable: [],
    });
  });

  it('reads only the sections asked for, and tells an export without them from one without a profile', async () => {
    expect(await readFiles(PROFILE_FILES, ['skills', 'patents'])).toEqual({ sections: { skills: PROFILE.skills }, unreadable: [] });
    expect(await readFiles(PROFILE_FILES, ['patents'])).toEqual({ sections: {}, unreadable: [] });
    await expect(readFiles({ 'Connections.csv': 'x', 'Shares.csv': 'x' })).rejects.toEqual(new MissingDataError('This export has none of the files of a profile.'));
  });

  it('names the sections it cannot make out, after ten lines of notes at most', async () => {
    const notes = (lines: number) => `${'Note\n'.repeat(lines)}Name\nMathematics`;
    expect(await readFiles({ 'Skills.csv': notes(10), 'Languages.csv': notes(11), 'Positions.csv': 'Firma,Stelle\nAcme,Chef' })).toEqual({
      sections: { skills: [{ Name: 'Mathematics' }] },
      unreadable: ['positions', 'languages'],
    });
  });

  it('reads files that a spreadsheet saved again, by the names of the columns', async () => {
    const { sections } = await readFiles({ 'Positions.csv': 'TITLE ;Other;;Company Name\n Chef ;;lost;Acme\n;;;\nCook', 'Languages.csv': 'Proficiency\tName\nFluent\tFrench' });
    expect(sections).toEqual({ positions: [{ TITLE: 'Chef', 'Company Name': 'Acme' }, { TITLE: 'Cook' }], languages: [{ Proficiency: 'Fluent', Name: 'French' }] });
  });

  it('says why other archives cannot be read', async () => {
    await expect(readZip(Buffer.from(PROFILE_FILES['Skills.csv']))).rejects.toEqual(new UserInputError('This is not a zip archive.'));
    await expect(readZip(zipArchive(PROFILE_FILES).subarray(0, 100))).rejects.toThrow(DamagedZipError);
    await expect(readFiles({ 'Skills.csv': 'x'.repeat(2 * 1024 * 1024 + 1) })).rejects.toEqual(new UserInputError('Skills.csv in this zip archive is larger than 2 MB.'));
  });

  it('reads an export that was extracted, from the folder of the file that was found', async () => {
    const dir = await tempDir('profile');
    for (const [name, content] of Object.entries({ ...PROFILE_FILES, 'Connections.csv': 'x' })) await writeFile(join(dir, name), content);
    const read: string[] = [];
    const load = (path: string) => {
      read.push(path);
      return readFile(path);
    };
    expect(await readExportedProfile(join(dir, 'Profile.csv'), PROFILE_SECTIONS, load)).toEqual({ sections: PROFILE, unreadable: [] });
    expect(read.sort()).toEqual(Object.keys(PROFILE_FILES).map((name) => join(dir, name)).sort());
  });
});

describe('findProfileExports', () => {
  it('finds archives and extracted folders, newest first, but no files on their own', async () => {
    const dir = await tempDir('profiles');
    const folder = 'Complete_LinkedInDataExport_01-02-2026';
    await mkdir(join(dir, folder));
    const names = ['Basic_LinkedInDataExport_10-01-2026.zip', join(folder, 'Skills.csv'), join(folder, 'Profile.csv')];
    for (const [age, name] of [...names, 'Skills.csv', 'Profile.csv', join(folder, 'Connections.csv'), 'other.zip'].entries()) {
      await writeFile(join(dir, name), 'x');
      await utimes(join(dir, name), new Date(), new Date(Date.now() - age * 60_000));
    }
    expect(await findProfileExports([dir, join(dir, 'missing')])).toEqual(names.map((name) => join(dir, name)));
  });
});
