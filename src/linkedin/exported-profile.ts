import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { UserInputError } from '../errors.js';
import { exportedText, findExports, isExportedCsv, MissingDataError, parseCsv, SEPARATORS } from './data-export.js';
import { isZip } from './zip.js';

/**
 * The parts of a profile that LinkedIn's "Get a copy of your data" export has a file of each, named like it, with column names to tell
 * the header row by. LinkedIn documents the files, but not their columns: this goes by others who read its exports, and passes on all there are.
 */
const SECTIONS = {
  profile: ['first name', 'headline'],
  positions: ['company name', 'title'],
  education: ['school name'],
  skills: ['name'],
  certifications: ['name', 'authority'],
  languages: ['name'],
  projects: ['title'],
  courses: ['name'],
  honors: ['title'],
  publications: ['name', 'title'],
  patents: ['title', 'number'],
  organizations: ['name', 'position'],
  volunteering: ['role', 'company name', 'organization'],
};

export type ProfileSection = keyof typeof SECTIONS;
export const PROFILE_SECTIONS = Object.keys(SECTIONS) as ProfileSection[];

/** What of Profile.csv is on the profile. It also has the member's address and date of birth, which are nobody's business here. */
const PUBLIC_COLUMNS = new Set([
  'first name', 'last name', 'headline', 'summary', 'industry', 'geo location', 'location', 'websites', 'twitter handles', 'public profile url',
]);

/** Cells by the name of their column, without the empty ones. */
type Entry = Record<string, string>;

export interface ExportedProfile {
  sections: Partial<Record<ProfileSection, Entry[]>>;
  /** Those in whose file no header row was found. */
  unreadable: ProfileSection[];
}

/** Far more than a profile has room for. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** LinkedIn puts a few lines of notes above the header row of some files. */
const MAX_ROWS_ABOVE_HEADER = 10;

/** The rows of a file under its header, which has one of the names in `header`; undefined when no row does. */
function readEntries(text: string, header: string[]): Entry[] | undefined {
  for (const separator of SEPARATORS) {
    const rows = parseCsv(text, separator);
    // Not with for...of, which would end the generator along with the loop.
    for (let above = 0; above <= MAX_ROWS_ABOVE_HEADER; above++) {
      const { done, value } = rows.next();
      if (done) break;
      const names = value.map((cell) => cell.trim());
      if (!names.some((name) => header.includes(name.toLowerCase()))) continue;
      const entries = Array.from(rows, (row) => Object.fromEntries(names.map((name, index) => [name, row[index]?.trim() ?? '']).filter(([name, cell]) => name && cell)) as Entry);
      return entries.filter((entry) => Object.keys(entry).length > 0);
    }
  }
  return undefined;
}

const withoutPrivate = (entry: Entry): Entry => Object.fromEntries(Object.entries(entry).filter(([name]) => PUBLIC_COLUMNS.has(name.toLowerCase())));

/** Opens an export archive, or the folder one was extracted to that `file` is in: gives a function for the text of a section's file. */
async function openExport(file: string, read: (path: string) => Promise<Buffer>): Promise<(section: ProfileSection) => Promise<string | undefined>> {
  if (/\.zip$/i.test(file)) {
    const data = await read(file);
    if (!isZip(data)) throw new UserInputError('This is not a zip archive.');
    return async (section) => exportedText(data, isExportedCsv(section), MAX_FILE_BYTES);
  }
  const folder = dirname(file);
  const names = await readdir(folder);
  return async (section) => {
    const name = names.find(isExportedCsv(section));
    return name === undefined ? undefined : exportedText(await read(join(folder, name)), isExportedCsv(section), MAX_FILE_BYTES);
  };
}

/** Reads these sections of the member's profile from the export `file` is, or is in; `read` gives the bytes of a file. */
export async function readExportedProfile(file: string, sections: ProfileSection[], read: (path: string) => Promise<Buffer>): Promise<ExportedProfile> {
  const textOf = await openExport(file, read);
  const profile: ExportedProfile = { sections: {}, unreadable: [] };
  let hasProfile = false;
  for (const section of PROFILE_SECTIONS) {
    const text = await textOf(section);
    if (text === undefined) continue;
    hasProfile = true;
    if (!sections.includes(section)) continue;
    const entries = readEntries(text, SECTIONS[section]);
    if (entries === undefined) profile.unreadable.push(section);
    else if (entries.length > 0) profile.sections[section] = section === 'profile' ? entries.map(withoutPrivate) : entries;
  }
  if (!hasProfile) throw new MissingDataError('This export has none of the files of a profile.');
  return profile;
}

/** Finds the exports in these folders that may have the profile, newest first. Not files on their own, whose names, such as Skills.csv, are anyone's. */
export const findProfileExports = (dirs: string[]): Promise<string[]> =>
  findExports(dirs, () => false, (name) => PROFILE_SECTIONS.some((section) => isExportedCsv(section)(name)));
