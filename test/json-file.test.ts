import { chmod, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readJsonFile, withFileLock, writePrivateJsonFile } from '../src/auth/json-file.js';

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
    expect(await waiting).toBe(true);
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
