import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from './helpers/files.js';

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

/** Answers as GitHub does, by what \$STATE has for the first argument that is a part of the call, and notes the call in \$CALLS. */
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$CALLS"
answer="$(jq -c --arg call "$*" 'to_entries | map(.key as $part | select($call | contains($part))) | first.value' "$STATE")"
case "$answer" in null) exit 0 ;; '"refused"') exit 1 ;; esac
filter=.
while [ $# -gt 0 ]; do if [ "$1" = --jq ]; then filter="$2"; fi; shift; done
jq -r "$filter" <<<"$answer"
`;

// Runs the workflow's own script, which takes bash and jq, as GitHub's Linux runners have them.
describe.skipIf(process.platform === 'win32' || spawnSync('jq', ['--version']).status !== 0)('What Automerge does', () => {
  const workflow = readFileSync(join(WORKFLOWS, 'automerge.yml'), 'utf8');
  const script = /^ {8}run: \|\n((?: {10}.*\n|\n)+)/m.exec(workflow)![1]!.replaceAll(/^ {10}/gm, '');
  const setting = (name: string) => new RegExp(`^ {6}${name}: (.*)$`, 'm').exec(workflow)![1]!;
  const PULL_REQUEST = { number: 7, headRefName: 'claude/topic', headRefOid: 'old', baseRefName: 'main', isDraft: false, isCrossRepository: false, labels: [] };
  const run = (workflow: string, more: object = {}) => ({ path: `.github/workflows/${workflow}.yml`, event: 'pull_request', conclusion: 'success', created_at: '2027-01-01T11:00:00Z', ...more });
  const green = [run('ci'), run('audit')];

  /** What the script did and said for a pull request with these `runs` on its head, that lacks `behind` of main's commits. */
  async function automerge({ runs = green, behind = 0, state = {}, token = '' }: { runs?: object[]; behind?: number; state?: object; token?: string }) {
    const dir = await tempDir('automerge');
    const [calls, answers, output] = ['calls', 'state.json', 'env'].map((name) => join(dir, name)) as [string, string, string];
    writeFileSync(join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
    writeFileSync(calls, '');
    writeFileSync(answers, JSON.stringify({ 'pr list': [PULL_REQUEST], 'actions/runs?': { workflow_runs: runs }, 'compare/main...old': { behind_by: behind }, ...state, 'repos/o/r/pulls/7 ': { head: { sha: 'new' } } }));
    const { status, stdout } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`, CALLS: calls, STATE: answers, GITHUB_ENV: output, GH_REPO: 'o/r', SHA: 'old', MERGE_TOKEN: token,
        REQUIRED: setting('REQUIRED'), REQUIRED_IF_RUN: setting('REQUIRED_IF_RUN'), NEVER_DISPATCHED: setting('NEVER_DISPATCHED'),
      },
    });
    // What it changed, without what it only looked at.
    const changes = readFileSync(calls, 'utf8').split('\n').filter((call) => /^(pr merge|workflow run|api -X)/.test(call));
    return { status, said: stdout.trim(), changes };
  }
  const MERGE = 'pr merge 7 --squash --match-head-commit old';
  const UPDATE = 'api -X PUT repos/o/r/pulls/7/update-branch -f expected_head_sha=old --silent';

  it('is to merge one that is green and has all of main', async () => {
    expect(await automerge({})).toEqual({ status: 0, said: 'Merged #7 at old.', changes: [MERGE] });
    // As the checks run on a branch it has updated.
    expect((await automerge({ runs: green.map((check) => ({ ...check, event: 'workflow_dispatch' })) })).changes).toEqual([MERGE]);
  });

  it('is to merge main into one that lacks some of it, and run its checks again instead', async () => {
    const waits = '#7 was 2 commit(s) behind main. It merges once its checks pass on both together.';
    expect(await automerge({ behind: 2 })).toEqual({ status: 0, said: waits, changes: [UPDATE, 'workflow run ci.yml --ref claude/topic', 'workflow run audit.yml --ref claude/topic'] });
    // Those that ran only for what the pull request changes do so again, but never the one that then gets the sign-in to LinkedIn.
    const all = await automerge({ behind: 2, runs: [...green, run('setup-script'), run('live-test')] });
    expect(all.changes).toEqual([UPDATE, ...['ci', 'audit', 'setup-script'].map((name) => `workflow run ${name}.yml --ref claude/topic`)]);
    // A push made with a token of its own starts them by itself.
    expect(await automerge({ behind: 2, token: 'secret' })).toEqual({ status: 0, said: waits, changes: [UPDATE] });
  });

  it('is to fail when main has conflicts with it', async () => {
    expect(await automerge({ behind: 1, state: { 'update-branch': 'refused' } })).toEqual({
      status: 1,
      said: '::error::#7 is 1 commit(s) behind main, which could not be merged into it. Do that by hand.',
      changes: [UPDATE],
    });
  });

  it('is nothing before all checks have passed, or for one that is to stay open', async () => {
    const failed = run('ci', { conclusion: 'failure', created_at: '2027-01-01T12:00:00Z' });
    expect(await automerge({ behind: 2, runs: [...green, failed] })).toEqual({ status: 0, said: 'ci.yml is failure on old; #7 waits for it.', changes: [] });
    // A push to the branch has a run of its own, which says nothing about the pull request.
    expect((await automerge({ runs: [run('audit'), run('ci', { event: 'push' })] })).said).toBe('ci.yml is not run on old; #7 waits for it.');
    expect((await automerge({ state: { 'pr list': [{ ...PULL_REQUEST, isDraft: true }] } })).changes).toEqual([]);
    expect((await automerge({ state: { 'pr list': [{ ...PULL_REQUEST, labels: [{ name: 'no-automerge' }] }] } })).changes).toEqual([]);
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
