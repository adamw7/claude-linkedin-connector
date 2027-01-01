import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserInputError } from '../errors.js';
import { DENIED_HINT, expandHome, isDenied, isInside, isNetworkPath, newestFiles, unsearchedFolders } from '../paths.js';
import { foldText, matchesWords } from './search-text.js';
import { straightApostrophes } from './text.js';

// The files on the user's computer that may be read: only those in the folders that are allowed, of which nothing outside is told either.

/** How many files with similar names an error about a missing one lists. */
const MAX_SIMILAR_FILES = 5;

/** The local path a file: URL names; one with a host (a network share) or an encoded slash names none. */
function fileUrlPath(url: string): string {
  try {
    return fileURLToPath(url);
  } catch (error) {
    throw new UserInputError(`"${url}" is not a local file URL (${(error as Error).message}). Pass the file's path instead.`);
  }
}

/** Whether `path` lies in one of `dirs` as it is spelled: a link there may still lead outside, see {@link inAllowedDir}. */
const spelledInside = (path: string, dirs: string[]): boolean => dirs.some((dir) => isInside(resolve(dir), path));

/** Whether `path` (already resolved) lies in one of `dirs`, comparing real paths so symlinks can't lead outside. */
async function inAllowedDir(path: string, dirs: string[]): Promise<boolean> {
  const real = await Promise.all(dirs.map((dir) => realpath(dir).catch(() => undefined)));
  return real.some((dir) => dir !== undefined && isInside(dir, path));
}

/** The real path of the folder `path` is in; undefined when it isn't there, or not in one of `dirs`. */
async function allowedFolder(path: string, dirs: string[]): Promise<string | undefined> {
  const folder = await realpath(dirname(path)).catch(() => undefined);
  return folder !== undefined && (await inAllowedDir(folder, dirs)) ? folder : undefined;
}

/** A file name as people, and Claude, type it: with ordinary spaces and apostrophes, and accents in one form. */
function typedName(name: string): string {
  return straightApostrophes(name).normalize('NFC').replace(/\s/g, ' ');
}

/**
 * The one file in the folder of `path` whose name looks the same as the one typed, for a name that can't be typed as
 * it is: macOS puts a narrow no-break space before the AM or PM in "Screenshot 2026-12-20 at 3.15.02 PM.png".
 * Undefined without looking when the folder isn't in one of `dirs`.
 */
async function lookAlike(path: string, dirs: string[]): Promise<string | undefined> {
  const folder = await allowedFolder(path, dirs);
  if (folder === undefined) return undefined;
  const wanted = typedName(basename(path));
  const names = (await readdir(folder).catch(() => [])).filter((name) => typedName(name) === wanted);
  return names.length === 1 ? join(dirname(path), names[0]!) : undefined;
}

/** The words of a file name without its extension: "Q3_results (1).pdf" is "q3 results 1". */
function nameWords(name: string): string {
  return foldText(basename(name, extname(name)))
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/**
 * For the error about a file that isn't there: the files one of whose name and the wanted name has all words of the
 * other ("slides.pdf" was "Slides-final.pdf"), newest first. Looks directly in `dirs` and in the folder of `path` if
 * it is inside one of them, so it tells nothing about other folders. Empty when there are none.
 */
async function similarFiles(path: string, dirs: string[]): Promise<string> {
  const wanted = nameWords(path);
  if (!wanted) return '';
  const folders = new Set(dirs.map((dir) => resolve(dir)));
  if (await allowedFolder(path, dirs)) folders.add(resolve(dirname(path)));
  const similar: string[] = [];
  for (const folder of folders) {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const words = nameWords(entry.name);
      if (entry.isFile() && words && (matchesWords(words, wanted) || matchesWords(wanted, words))) similar.push(join(folder, entry.name));
    }
  }
  const newest = (await newestFiles(similar)).slice(0, MAX_SIMILAR_FILES);
  return newest.length > 0 ? ` Files with similar names: ${newest.join(', ')}. Check with the user before using one of them.` : '';
}

const describeFolders = (dirs: string[]): string => `the folders this connector may read files from (${dirs.join(', ') || 'none'})`;

/**
 * The file a relative path such as "photo.jpg" or "Downloads/photo.jpg" names. The working directory comes first, as
 * Claude Code starts the server in the project; but Claude Desktop starts it in /, so otherwise the one file by that
 * path in the allowed folders, or under the home folder, is meant. Names that only look the same count when no file has
 * exactly that one. Nothing outside the folders is looked at.
 */
async function locate(path: string, dirs: string[], cwd: string, home: string): Promise<string> {
  /** The real path of an existing candidate inside the folders. */
  const existing = async (candidate: string) => (spelledInside(candidate, dirs) ? realpath(candidate).catch(() => undefined) : undefined);
  const inCwd = resolve(cwd, path);
  const elsewhere = [home, ...dirs].map((base) => resolve(base, path));
  for (const spelled of [async (candidate: string) => candidate, (candidate: string) => lookAlike(candidate, dirs)]) {
    const here = await spelled(inCwd);
    if (here !== undefined && (await existing(here)) !== undefined) return here;
    // By real path, so a folder listed twice, or linked from another, doesn't make the file look ambiguous.
    const found = new Map<string, string>();
    for (const base of elsewhere) {
      const candidate = await spelled(base);
      const real = candidate && (await existing(candidate));
      if (candidate && real && !found.has(real)) found.set(real, candidate);
    }
    const matches = [...found.values()];
    if (matches.length > 1) {
      throw new UserInputError(`"${path}" matches more than one file: ${matches.join(', ')}. Pass the full path of the one you mean.`);
    }
    if (matches.length === 1) return matches[0]!;
  }
  const notFound = `Cannot find "${path}" in ${describeFolders(dirs)}.${await unsearchedFolders(dirs)}${await similarFiles(inCwd, dirs)}`;
  throw new UserInputError(`${notFound} If it is somewhere else, pass its full path.`);
}

/** The error about a file outside `dirs`, which says how to have it read all the same. */
function outsideFolders(file: string, dirs: string[], home: string): UserInputError {
  const folder = dirname(file);
  // Allowing the home folder, or one holding it such as /, would let a page Claude reads get any of the user's files posted.
  if (isInside(folder, home)) {
    return new UserInputError(
      `${file} is outside ${describeFolders(dirs)}. Move or copy the file into one of them: allowing ${folder} would let the connector read every file in your home folder.`,
    );
  }
  return new UserInputError(
    `${file} is outside ${describeFolders(dirs)}. Move the file into one of them, or allow its folder by setting ` +
      `"Folders for local files" (LINKEDIN_FILE_DIRS) to ${[...dirs, folder].join(',')}: ` +
      'the setting replaces the folders allowed now rather than adding to them, so this keeps them.',
  );
}

export interface LocalFile {
  data: Buffer;
  filename: string;
  /** The folder it is in. */
  place: string;
}

/** Reads up to `maxBytes` from the file a path or file: URL names, if it is in one of `dirs`. */
export async function readLocalFile(source: string, maxBytes: number, dirs: string[], options: { cwd?: string; home?: string }): Promise<LocalFile> {
  const path = /^file:\/\//i.test(source) ? fileUrlPath(source) : expandHome(source);
  const home = options.home ?? homedir();
  // Not even looked at: whoever wrote what Claude reads could make the computer connect to theirs.
  if (isNetworkPath(path) && !spelledInside(path, dirs)) throw outsideFolders(path, dirs, home);
  const absolute = isAbsolute(path)
    ? await realpath(path).then(() => path, async () => (await lookAlike(path, dirs)) ?? path)
    : await locate(path, dirs, options.cwd ?? process.cwd(), home);
  const lexicallyInside = spelledInside(absolute, dirs);
  try {
    const real = await realpath(absolute);
    // Checked before anything else about the file, so a path outside the folders reveals nothing about it.
    if (!(await inAllowedDir(real, dirs))) {
      if (!lexicallyInside) throw outsideFolders(absolute, dirs, home);
      // Allowing its folder wouldn't help: it is allowed, but the path leads out of it.
      throw new UserInputError(`${absolute} links to a file outside ${describeFolders(dirs)}. Move or copy the file itself into one of them.`);
    }
    const info = await stat(real);
    if (!info.isFile()) throw new UserInputError(`${absolute} is not a file.`);
    if (info.size > maxBytes) throw new UserInputError(`${absolute} is larger than ${maxBytes / 1024 / 1024} MB.`);
    return { data: await readFile(real), filename: basename(absolute), place: dirname(absolute) };
  } catch (error) {
    if (error instanceof UserInputError) throw error;
    // Not even whether it exists.
    if (!lexicallyInside) throw outsideFolders(absolute, dirs, home);
    if (isDenied(error)) throw new UserInputError(`Cannot read ${absolute}: permission denied. ${DENIED_HINT}`);
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT') throw new UserInputError(`Cannot read ${absolute}: ${message}.`);
    throw new UserInputError(`Cannot read ${absolute}: the file does not exist.${await similarFiles(absolute, dirs)}`);
  }
}
