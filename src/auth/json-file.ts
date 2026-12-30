import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseJson } from '../json.js';

/** Parses a JSON file; undefined when it doesn't exist or isn't valid JSON. */
export async function readJsonFile(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    // A missing file reads as empty, which isn't valid JSON either.
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return parseJson(text);
}

/** Waits before a file that couldn't be replaced is tried again. */
const REPLACE_DELAYS_MS = [10, 20, 40, 80, 160, 320];

/** Moves a file in the place of another. Windows refuses to while another program, such as a virus scanner, has that open, which is soon over. */
async function replaceFile(from: string, to: string): Promise<void> {
  for (const wait of REPLACE_DELAYS_MS) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      await sleep(wait);
    }
  }
  return rename(from, to);
}

/** Writes JSON readable only by the current user, through a temporary file so a crash never leaves half of it. */
export async function writePrivateJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // On the disk before it takes the file's place: after a power cut, the file could otherwise be empty.
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flush: true });
    await replaceFile(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  // writeFile's mode only applies to new files; enforce it for overwritten ones too.
  await chmod(path, 0o600).catch(() => {});
}

/** Keeps a file that is damaged, or from a newer version, under another name, instead of overwriting what it holds. */
export async function setAside(path: string, now: number): Promise<void> {
  await rename(path, `${path}.unreadable-${now}`).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/** Reading and writing one small file takes milliseconds: a lock this old was left by a process that died holding it. */
const STALE_LOCK_MS = 5_000;
const LOCK_RETRY_MS = 20;

/** The lock file at `path`, if there is one: when it was made, and what tells it from one made later in its place. */
async function lockAt(path: string): Promise<{ id: string; madeAt: number } | undefined> {
  const info = await stat(path).catch(() => undefined);
  return info && { id: `${info.ino} ${info.mtimeMs}`, madeAt: info.mtimeMs };
}

/** Removes the lock file at `path` if it is still the one with `id`. */
async function removeLock(path: string, id: string | undefined): Promise<void> {
  if ((await lockAt(path))?.id === id) await rm(path, { force: true });
}

/**
 * Runs `operation` while no other one, in this process or another, holds the lock on `path`: Claude Desktop and each
 * Claude Code session run a connector of their own on the same files, and what one reads, changes and writes back
 * would otherwise undo what another wrote meanwhile. The lock is a `.lock` file next to `path`.
 */
export async function withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  /** The lock being waited for, and since when. */
  let waiting: { id: string | undefined; since: number } = { id: undefined, since: Date.now() };
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const found = await lockAt(lock);
      if (found?.id !== waiting.id) waiting = { id: found?.id, since: Date.now() };
      // By how long it has been waited for too, as the file's time can't be relied on when the clock was changed.
      const late = Date.now() - waiting.since >= STALE_LOCK_MS;
      // Windows answers EPERM while a lock just released is still being deleted.
      if (code !== 'EEXIST' && !(code === 'EPERM' && process.platform === 'win32' && !late)) throw error;
      // One at a time, under a lock on the lock: of several that find it left behind, the second would otherwise remove
      // the one the first has made in its place, and both would go ahead.
      if (found && (late || Date.now() - found.madeAt > STALE_LOCK_MS)) await withFileLock(lock, () => removeLock(lock, found.id));
      else await sleep(LOCK_RETRY_MS);
    }
  }
  const own = await lockAt(lock);
  try {
    return await operation();
  } finally {
    // Another process may have taken it over, as when the computer slept meanwhile: the lock is then that one's. What the
    // operation did counts also if its lock can't be removed, which the next one to need it does then.
    await removeLock(lock, own?.id).catch(() => {});
  }
}
