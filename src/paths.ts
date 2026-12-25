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
