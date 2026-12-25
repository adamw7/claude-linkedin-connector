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

/** Whether the system refused access: macOS answers EPERM when its privacy settings keep an app out of a folder. */
export function isDenied(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'EACCES' || code === 'EPERM';
}

/** What to do about a file or folder the system refused access to. */
export function accessHint(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin'
    ? 'Allow it in System Settings → Privacy & Security → Files & Folders, for Claude or, with Claude Code, for the app it runs in (such as Terminal), then restart that app.'
    : 'Check that your user account has permission to read it.';
}

/**
 * For the error about a file that wasn't found: which of `dirs` the system doesn't let the connector list, where the
 * file may be after all. Empty when it can list them; one that doesn't exist holds no files.
 */
export async function blockedFolders(dirs: string[]): Promise<string> {
  const blocked: string[] = [];
  for (const dir of dirs) await readdir(dir).catch((error: unknown) => isDenied(error) && blocked.push(dir));
  if (blocked.length === 0) return '';
  return ` The system doesn't let the connector look in ${blocked.join(', ')}, so it can't see files there. ${accessHint()}`;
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
