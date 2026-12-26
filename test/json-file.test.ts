import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readJsonFile, withFileLock, writePrivateJsonFile } from '../src/auth/json-file.js';

/** The real file system, with what the tests make fail, or look at, observable: what a crash would leave is decided before `rename`. */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename), rm: vi.fn(actual.rm), writeFile: vi.fn(actual.writeFile) };
});

describe('JSON files', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'linkedin-json-'));
  });

  it('round-trips values, creating missing folders', async () => {
    const path = join(dir, 'a', 'b', 'value.json');
    expect(await readJsonFile(path)).toBeUndefined();
    await writePrivateJsonFile(path, { version: 1, list: ['x'] });
    expect(await readJsonFile(path)).toEqual({ version: 1, list: ['x'] });
    expect(await readFile(path, 'utf8')).toBe('{\n  "version": 1,\n  "list": [\n    "x"\n  ]\n}\n');
  });

  it.skipIf(process.platform === 'win32')('makes files and new folders private to the user, also when they existed', async () => {
    const path = join(dir, 'private', 'value.json');
    await writePrivateJsonFile(path, 1);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'private'))).mode & 0o777).toBe(0o700);
    await chmod(path, 0o644);
    await writePrivateJsonFile(path, 2);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('writes to a file that was private from the start, as it can hold a token', async () => {
    const path = join(dir, 'value.json');
    const seen: Array<[string, number]> = [];
    const { rename: real } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      seen.push([await readFile(from, 'utf8'), (await stat(from)).mode & 0o777]);
      await real(from, to);
    });
    await writePrivateJsonFile(path, 'token');
    expect(seen).toEqual([['"token"\n', 0o600]]);
  });

  it('reads files that are not JSON as missing', async () => {
    const path = join(dir, 'broken.json');
    await writeFile(path, '{"half": ');
    expect(await readJsonFile(path)).toBeUndefined();
  });

  it('reports other read errors', async () => {
    await expect(readJsonFile(dir)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('leaves no temporary file behind when it cannot replace the file', async () => {
    // A folder (with something in it) where the file should go: the final rename fails.
    const path = join(dir, 'taken');
    await mkdir(path);
    await writeFile(join(path, 'keep'), '');
    await expect(writePrivateJsonFile(path, { lost: true })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['taken']);
  });
});

describe('writing a file when something is in the way', () => {
  let dir: string;
  let path: string;
  const failure = (code: string) => Object.assign(new Error(code), { code });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'linkedin-json-'));
    path = join(dir, 'value.json');
    await writePrivateJsonFile(path, 'before');
    vi.mocked(rename).mockClear();
    vi.mocked(writeFile).mockClear();
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('replaces it once another program has closed it (%s)', async (code) => {
    vi.mocked(rename).mockRejectedValueOnce(failure(code)).mockRejectedValueOnce(failure(code));
    await writePrivateJsonFile(path, 'after');
    expect(rename).toHaveBeenCalledTimes(3);
    expect(await readJsonFile(path)).toBe('after');
    expect(await readdir(dir)).toEqual(['value.json']);
  });

  it('gives up on one that stays open after about half a second, keeping what it held', async () => {
    for (let i = 0; i < 7; i++) vi.mocked(rename).mockRejectedValueOnce(failure('EBUSY'));
    const start = performance.now();
    await expect(writePrivateJsonFile(path, 'after')).rejects.toThrow('EBUSY');
    expect(performance.now() - start).toBeGreaterThan(600);
    expect(rename).toHaveBeenCalledTimes(7);
    expect(await readJsonFile(path)).toBe('before');
    expect(await readdir(dir)).toEqual(['value.json']);
  });

  it('does not try again after another failure', async () => {
    vi.mocked(rename).mockRejectedValueOnce(failure('EXDEV'));
    await expect(writePrivateJsonFile(path, 'after')).rejects.toThrow('EXDEV');
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('leaves nothing behind when the disk is full, and writes to the disk before it replaces the file', async () => {
    const { writeFile: real } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(writeFile).mockImplementationOnce(async (file) => {
      await real(file, '"ha');
      throw failure('ENOSPC');
    });
    await expect(writePrivateJsonFile(path, 'half')).rejects.toThrow('ENOSPC');
    expect(await readdir(dir)).toEqual(['value.json']);
    expect(await readJsonFile(path)).toBe('before');
    expect(writeFile).toHaveBeenCalledWith(expect.any(String), '"half"\n', { mode: 0o600, flush: true });
  });
});

describe('withFileLock', () => {
  let path: string;

  beforeEach(async () => {
    path = join(await mkdtemp(join(tmpdir(), 'linkedin-lock-')), 'nested', 'value.json');
  });

  it('runs one operation at a time and leaves no lock behind', async () => {
    let running = 0;
    let most = 0;
    const operation = async (result: number) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return result;
    };
    expect(await Promise.all([1, 2, 3].map((n) => withFileLock(path, () => operation(n))))).toEqual([1, 2, 3]);
    expect(most).toBe(1);
    expect(await readdir(join(path, '..'))).toEqual([]);
  });

  it('releases the lock when the operation fails', async () => {
    await expect(withFileLock(path, () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await readdir(join(path, '..'))).toEqual([]);
  });

  it('takes over the lock of a process that died, but waits for one still in use', async () => {
    await mkdir(join(path, '..'));
    await writeFile(`${path}.lock`, '');
    let done = false;
    const waiting = withFileLock(path, async () => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    const old = new Date(Date.now() - 6_000);
    await utimes(`${path}.lock`, old, old);
    const start = performance.now();
    expect(await waiting).toBe(true);
    // At once, rather than after waiting out the time a process may hold a lock.
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it('waits as long for each lock when others keep getting theirs first, rather than taking one still in use', async () => {
    await mkdir(join(path, '..'));
    // Dated ahead, so that only how long it has been waited for tells that it was left behind.
    const lockedUntil = async (ahead: number) => {
      await writeFile(`${path}.lock`, '');
      const date = new Date(Date.now() + ahead);
      await utimes(`${path}.lock`, date, date);
    };
    await lockedUntil(3_600_000);
    let passed = 0;
    const real = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + passed);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    try {
      let done = false;
      const waiting = withFileLock(path, async () => (done = true));
      await pause();
      passed = 4_000;
      await lockedUntil(7_200_000);
      await pause();
      passed = 8_000;
      await pause();
      expect(done).toBe(false);
      passed = 9_000;
      expect(await waiting).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('lets only one of those waiting take over a lock left behind', async () => {
    await mkdir(join(path, '..'));
    const old = new Date(Date.now() - 6_000);
    // Without a lock on the lock, about every second round had two at once.
    for (let round = 0; round < 20; round++) {
      await writeFile(`${path}.lock`, '');
      await utimes(`${path}.lock`, old, old);
      let running = 0;
      let most = 0;
      const operation = async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running -= 1;
      };
      await Promise.all(Array.from({ length: 5 }, () => withFileLock(path, operation)));
      expect(most).toBe(1);
      expect(await readdir(join(path, '..'))).toEqual([]);
    }
  });

  it('leaves alone the lock of a process that took it over', async () => {
    await withFileLock(path, async () => {
      // As when the computer slept meanwhile, and another process took the lock for left behind.
      await rm(`${path}.lock`);
      await writeFile(`${path}.lock`, '');
      const later = new Date(Date.now() + 1_000);
      await utimes(`${path}.lock`, later, later);
    });
    expect(await readdir(join(path, '..'))).toEqual(['value.json.lock']);
  });

  it('succeeds when the operation did, also if its lock cannot be removed', async () => {
    vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
    expect(await withFileLock(path, async () => 'done')).toBe('done');
    expect(await readdir(join(path, '..'))).toEqual(['value.json.lock']);
  });

  it('fails when the lock cannot be made, rather than waiting for one nobody holds', async () => {
    const operation = vi.fn(async () => 'done');
    const unlockable = join(path, '..', 'x'.repeat(300));
    await expect(withFileLock(unlockable, operation)).rejects.toMatchObject({ syscall: 'open' });
    expect(operation).not.toHaveBeenCalled();
  });

  it('takes over a lock that seems to be from the future, after waiting as long', async () => {
    await mkdir(join(path, '..'));
    await writeFile(`${path}.lock`, '');
    const future = new Date(Date.now() + 3_600_000);
    await utimes(`${path}.lock`, future, future);
    let passed = 0;
    const real = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + passed);
    try {
      const waiting = withFileLock(path, async () => 'done');
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await readdir(join(path, '..'))).toEqual(['value.json.lock']);
      passed = 5_000;
      expect(await waiting).toBe('done');
    } finally {
      clock.mockRestore();
    }
  });
});
