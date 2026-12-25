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

/** Writes JSON readable only by the current user, through a temporary file so a crash never leaves half of it. */
export async function writePrivateJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  // writeFile's mode only applies to new files; enforce it for overwritten ones too.
  await chmod(path, 0o600).catch(() => {});
}

/** Reading and writing one small file takes milliseconds: a lock this old was left by a process that died holding it. */
const STALE_LOCK_MS = 5_000;
const LOCK_RETRY_MS = 20;

/**
 * Runs `operation` while no other one, in this process or another, holds the lock on `path`: Claude Desktop and each
 * Claude Code session run a connector of their own on the same files, and what one reads, changes and writes back
 * would otherwise undo what another wrote meanwhile. The lock is a `.lock` file next to `path`.
 */
export async function withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STALE_LOCK_MS;
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const late = Date.now() >= deadline;
      // Windows answers EPERM while a lock just released is still being deleted.
      if (code !== 'EEXIST' && !(code === 'EPERM' && process.platform === 'win32' && !late)) throw error;
      const since = await stat(lock).then(({ mtimeMs }) => mtimeMs, () => Date.now());
      // `late` too, as the file's time can't be relied on when the clock was changed.
      if (late || Date.now() - since > STALE_LOCK_MS) await rm(lock, { force: true });
      else await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return await operation();
  } finally {
    await rm(lock, { force: true });
  }
}
