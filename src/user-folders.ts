import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

type Env = Record<string, string | undefined>;

/** The folders where downloads, screenshots and photos usually land, by the name they have in English. */
export const USER_FOLDERS = ['Downloads', 'Desktop', 'Pictures'] as const;
export type UserFolders = Partial<Record<(typeof USER_FOLDERS)[number], string>>;

const XDG_NAMES = { DOWNLOAD: 'Downloads', DESKTOP: 'Desktop', PICTURES: 'Pictures' } as const;

/** Reads a Linux desktop's `user-dirs.dirs`, with lines such as `XDG_DOWNLOAD_DIR="$HOME/Pobrane"`. */
export function parseUserDirs(text: string, home: string): UserFolders {
  const folders: UserFolders = {};
  for (const [, name, quoted] of text.matchAll(/^[ \t]*XDG_(DOWNLOAD|DESKTOP|PICTURES)_DIR[ \t]*=[ \t]*"((?:[^"\\\n]|\\.)*)"/gm)) {
    // Only what the file says is escaped, not a backslash in the home folder's own path.
    const [, inHome, rest] = /^(\$HOME(?=\/|$))?(.*)$/.exec(quoted!)!;
    const path = (inHome ? home : '') + rest!.replace(/\\(.)/g, '$1');
    if (isAbsolute(path)) folders[XDG_NAMES[name as keyof typeof XDG_NAMES]] = path;
  }
  return folders;
}

/** Where Windows keeps the folders' places: they move with OneDrive's folder backup, or when the user moves them. */
const SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const SHELL_NAMES: Record<string, keyof UserFolders> = {
  '{374DE290-123F-4565-9164-39C4925E467B}': 'Downloads',
  Desktop: 'Desktop',
  'My Pictures': 'Pictures',
};

/** Reads that registry key as `reg export` writes it: values with variables, such as %USERPROFILE%, as the bytes of their text. */
export function parseShellFolders(exported: string, env: Env): UserFolders {
  const variables = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  const folders: UserFolders = {};
  // A long value goes on in the next line after a backslash.
  for (const [, name, hex, plain] of exported.replace(/\\\r?\n\s*/g, '').matchAll(/^"([^"]+)"=(?:hex\(2\):([0-9a-f,]*)|"(.*)")\r?$/gim)) {
    const folder = SHELL_NAMES[name!];
    if (!folder) continue;
    const value = plain?.replace(/\\(.)/g, '$1') ?? Buffer.from(hex!.replaceAll(',', ''), 'hex').toString('utf16le').replace(/\0+$/, '');
    const path = value.replace(/%([^%]+)%/g, (match, variable: string) => variables.get(variable.toUpperCase()) ?? match);
    // Not one with a variable that isn't set.
    if (/^[a-z]:\\/i.test(path) && !path.includes('%')) folders[folder] = path;
  }
  return folders;
}

function readShellFolders(env: Env): UserFolders {
  const dir = mkdtempSync(join(tmpdir(), 'linkedin-connector-'));
  try {
    // A file, as `reg query` prints names in an encoding of its own that lacks many letters. By its full path, as
    // Windows would otherwise look for a reg.exe in the project the connector runs in first.
    const file = join(dir, 'folders.reg');
    const reg = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    execFileSync(reg, ['export', SHELL_FOLDERS_KEY, file, '/y'], { stdio: 'ignore', timeout: 5_000, windowsHide: true });
    return parseShellFolders(readFileSync(file, 'utf16le'), env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Where the system says the user's folders are; without those it doesn't say, which then are where they usually are. */
export function userFolders(home: string, env: Env, platform: NodeJS.Platform): UserFolders {
  try {
    if (platform === 'win32') return readShellFolders(env);
    // macOS translates only the names it shows.
    if (platform === 'darwin') return {};
    return parseUserDirs(readFileSync(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'user-dirs.dirs'), 'utf8'), home);
  } catch {
    return {};
  }
}
