import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOWS = join(import.meta.dirname, '..', '.github', 'workflows');

/** Every `uses:` of a published action in the workflows, as `<file>: <action>`. */
const uses = readdirSync(WORKFLOWS)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    [...readFileSync(join(WORKFLOWS, file), 'utf8').matchAll(/^\s*(?:-\s+)?uses:(?!\s*\.\/)\s*(.+?)\s*$/gm)].map((match) => `${file}: ${match[1]!}`),
  );

describe('GitHub Actions', () => {
  it('are used by their major version tag, not pinned to a release or a commit', () => {
    expect(uses).not.toEqual([]);
    expect(uses.filter((use) => !/@v\d+$/.test(use))).toEqual([]);
  });
});
