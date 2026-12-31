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

describe('Automerge', () => {
  const read = (file: string) => readFileSync(join(WORKFLOWS, file), 'utf8');

  it('hears of a draft that is marked ready, by a workflow that runs then and wakes it', () => {
    const wakes = /^ {2}workflow_run:\n {4}workflows: \[(.*)\]$/m.exec(read('automerge.yml'))![1]!.split(', ');
    const audit = read('audit.yml');
    expect(wakes).toContain(/^name: (.*)$/m.exec(audit)![1]);
    // Naming any replaces the defaults, which are the first three.
    expect(/^ {2}pull_request:\n(?: {4}#.*\n)* {4}types: \[(.*)\]$/m.exec(audit)![1]!.split(', ')).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review']);
  });

  it('and all others do without pull_request_target, which GitHub blocks by default in public repositories', () => {
    for (const file of readdirSync(WORKFLOWS)) expect(read(file), file).not.toMatch(/^\s*pull_request_target:/m);
  });
});

describe('Live test', () => {
  it('gets the sign-in to LinkedIn only on its schedule or by hand, never for a push or a pull request', () => {
    const workflow = readFileSync(join(WORKFLOWS, 'live-test.yml'), 'utf8');
    // Indented as the variables of a step: those of the job would be there for what npm ci runs too.
    const secrets = workflow.split('\n').filter((line) => line.includes('secrets.'));
    const only = (name: string, secret: string) => `          ${name}: \${{ (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && secrets.${secret} || '' }}`;
    expect(secrets).toEqual([
      only('LINKEDIN_ACCESS_TOKEN', 'LIVE_TEST_ACCESS_TOKEN'),
      only('LINKEDIN_CLIENT_ID', 'LIVE_TEST_CLIENT_ID'),
      only('LINKEDIN_CLIENT_SECRET', 'LIVE_TEST_CLIENT_SECRET'),
      "          SIGNED_IN: ${{ secrets.LIVE_TEST_ACCESS_TOKEN != '' }}",
    ]);
  });
});

describe('Renovate', () => {
  it("finds the version of the MCP Registry's publisher, which no manager of its own looks for", () => {
    const { customManagers, enabledManagers } = JSON.parse(readFileSync(join(WORKFLOWS, '..', 'renovate.json'), 'utf8')) as { customManagers: Array<{ managerFilePatterns: string[]; matchStrings: string[] }>; enabledManagers: string[] };
    expect(enabledManagers).toContain('custom.regex');
    const [{ managerFilePatterns, matchStrings }] = customManagers as [(typeof customManagers)[0]];
    // Patterns between slashes are regular expressions.
    expect('.github/workflows/release.yml').toMatch(new RegExp(managerFilePatterns[0]!.slice(1, -1)));
    const found = [...readFileSync(join(WORKFLOWS, 'release.yml'), 'utf8').matchAll(new RegExp(matchStrings[0]!, 'g'))];
    expect(found.map(({ groups }) => ({ ...groups }))).toEqual([{ depName: 'github.com/modelcontextprotocol/registry', currentValue: expect.stringMatching(/^v\d+\.\d+\.\d+$/) }]);
  });
});
