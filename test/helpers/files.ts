import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A new, empty folder. `name` tells whose it is, should it be left behind. */
export const tempDir = (name: string): Promise<string> => mkdtemp(join(tmpdir(), `linkedin-${name}-`));
