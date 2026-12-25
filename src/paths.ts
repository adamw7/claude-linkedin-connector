import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

/** `path` with a leading `~` replaced by the home directory. */
export function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? homedir() + path.slice(1) : path;
}

/**
 * Whether merely looking at `path` may contact another computer: Windows opens `\\server\share` over the network, and
 * may send the user's credentials along. `\\?\` and `\\.\` paths count too, as they can name a share as well.
 */
export function isNetworkPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /^[\\/](?:[\\/]|\?\?)/.test(path);
}

/** Whether `path` is `dir` or lies somewhere below it. */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Whether the system refused access to a file or folder: EACCES for its permissions, EPERM for macOS's privacy settings. */
export function isDenied(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'EACCES' || code === 'EPERM';
}

/** What to do when access was refused: macOS asks once whether an app may use Downloads or Desktop, and remembers a "Don't Allow". */
export const DENIED_HINT =
  'On a Mac, turn the folder on for the app Claude runs in (such as Claude or Terminal) under System Settings → Privacy & Security → Files & Folders, then restart that app.';

/**
 * For a message about something not found in `dirs`: which of them couldn't be looked in, and what to do about it.
 * Otherwise it reads as if the file weren't there. Starts with a space; empty when all could be looked in.
 */
export async function unsearchedFolders(dirs: string[]): Promise<string> {
  const missing: string[] = [];
  const denied: string[] = [];
  for (const dir of dirs) {
    await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (isDenied(error)) denied.push(dir);
      else if (error.code === 'ENOENT' || error.code === 'ENOTDIR') missing.push(dir);
    });
  }
  const notAllowed = denied.length > 0 ? ` The connector isn't allowed to look in ${denied.join(' or ')}, so it can't tell what is there. ${DENIED_HINT}` : '';
  const notThere = missing.length > 0 ? ` There is no folder ${missing.join(' or ')}: "Folders for local files" (LINKEDIN_FILE_DIRS) sets where to look.` : '';
  return notAllowed + notThere;
}

/** Those of `paths` that are existing files, most recently modified first. */
export async function newestFiles(paths: string[]): Promise<string[]> {
  const found: Array<{ path: string; modified: number }> = [];
  for (const path of paths) {
    const info = await stat(path).catch(() => undefined);
    if (info?.isFile()) found.push({ path, modified: info.mtimeMs });
  }
  return found.sort((a, b) => b.modified - a.modified).map(({ path }) => path);
}
