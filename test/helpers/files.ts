import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A new, empty folder. `name` tells whose it is, should it be left behind. */
export const tempDir = (name: string): Promise<string> => mkdtemp(join(tmpdir(), `linkedin-${name}-`));

/** Writes a file last changed so many minutes ago, and its folder if there is none. Returns its path. */
export async function writeAged(path: string, minutesAgo: number, content: string | Buffer = 'x'): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const date = new Date(Date.now() - minutesAgo * 60_000);
  await utimes(path, date, date);
  return path;
}
