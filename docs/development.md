# Development

With Node.js 24 or later, `npm ci` installs the dependencies and builds `dist/`, and `npm run check` runs the typecheck and
tests: run it before every push. [`architecture.md`](architecture.md) has the code layout, its module layering and C4 diagrams.

[Commands](#commands) · [Making a change](#making-a-change) · [Tests](#tests) · [Benchmarks](#benchmarks) ·
[Real LinkedIn API](#testing-against-the-real-linkedin-api) · [Merging](#merging) · [Releasing](#releasing) ·
[Dependencies](#dependencies)

## Commands

| Command | What it does |
|---|---|
| `npm run check` | Typecheck and tests; `npm run typecheck` and `npm test` run them apart. There is no separate linter. The typecheck covers `scripts/` too, against the types of `dist/`: build first if `src/` has changed |
| `npx vitest run test/text.test.ts` | Runs one test file |
| `npm run test:coverage` | Tests, with a coverage report in `coverage/` |
| `npm run test:mutation` | Stryker mutation tests, with a report in `reports/mutation/` (slow); fails below a score of 92% |
| `npm run bench` | [Benchmarks](#benchmarks), about a minute |
| `npm run build` | Compiles `src/` to `dist/` |
| `npm run pack:mcpb` | Bundles the Claude Desktop extension, `claude-linkedin-connector.mcpb` |
| `npm run build:npm` | Builds the [npm package](#tests), with its dependencies bundled, in `npm-package/` |
| `node scripts/smoke-test-package.mjs` | Builds that, installs it and runs it |
| `docker build -t connector . && scripts/smoke-test-image.sh connector` | Builds the Docker image and checks that it runs |
| `node scripts/live-test.mjs` | Runs `dist/` against the [real LinkedIn API](#testing-against-the-real-linkedin-api); changes nothing there without options |

## Making a change

- **Keep to the layering** in [`architecture.md`](architecture.md#module-layering); a test fails otherwise.
- **To add or change a tool** (`linkedin_*`), follow the checklist in
  [`add-linkedin-tool`](../.claude/skills/add-linkedin-tool/SKILL.md), a skill that Claude Code uses by itself.
- **To word a question to the user**, or what a page of the remote server says (`pages`), add it to `Wording` in `src/mcp/wording/types.ts` and to each language next to it: it doesn't compile until all have
  it. A new language is one more file there and a line in `index.ts`; name it in the README and the usage guide too.
- **Test the exact requests and messages**, not fragments: the mutation tests show what a loose assertion misses.
- **Add a line to the [changelog](../CHANGELOG.md)** under `## [Unreleased]` for everything users would notice, saying what
  they can do now rather than which code changed.
- **Open the pull request as a draft, or label it `no-automerge`,** if it isn't ready: others [merge
  themselves](#merging) once green.

## Tests

Tests run against an in-memory fake of LinkedIn, including an end-to-end OAuth flow driven by the official MCP client SDK.
CI reports coverage on every push and pull request; the `Mutation tests` workflow runs nightly and on demand.

**The mutation score** has to be 92% at least (`thresholds.break` in `stryker.config.json`), or the workflow fails. It tests only what changed since the
night before, and on Sundays everything, for more than four hours, as Stryker otherwise keeps some mutants for survived that a new test catches. To have it test
everything at once, run it by hand with `full`.

**The CLI** runs in two ways in the tests: in a process of its own (`test/cli.test.ts`), as users have it, and in the test's own by `test/helpers/cli.ts`,
where the coverage and the mutation tests see what it does. The same goes for the thread that converts images (`test/image-worker.test.ts`).

**The npm package** is what `scripts/build-npm-package.mjs` puts in `npm-package/`: `dist/` with all dependencies bundled, their
licenses, and a `package.json` that lists none, so that `npx` fetches one package rather than 76. The dependencies stay under
`dependencies` in the repository's `package.json`, from which the `Audit` workflow and the Docker image tell what ships.

The tests run `src/`, so they can't tell whether that package works. `scripts/smoke-test-package.mjs`, which CI runs, builds and
installs it, then runs `setup` with a stand-in for Claude Code and, against a fake LinkedIn, sign-in, posting an image over stdio
and the remote server. It fails on a file left out of the package, a dependency that doesn't work bundled or a broken `bin`. To
test a release instead: `node scripts/smoke-test-package.mjs claude-linkedin-connector@<version>`.

**Images** are converted by `src/linkedin/image-worker.ts`, a thread with WebAssembly codecs. In a bundle, it and the codecs are files of their own, which
`scripts/image-worker.mjs` puts there. `libheif`, which reads HEIC, is under the LGPL, so it isn't bundled into the rest: anyone can replace its two files.

**The Claude Code plugin** is the npm package too: `scripts/build-npm-package.mjs` gives it a plugin manifest, with the settings of the Claude Desktop
extension from `mcpb/manifest.json`, and `.claude-plugin/marketplace.json` offers it. To check it, run `claude plugin validate npm-package` after
`npm run build:npm`. It is as new as the version on npm, not as `main`.

**The keychain** is a stand-in in the tests, except on CI on Windows and macOS, where one test uses the real one. To run it on your
computer: `TEST_KEYCHAIN=1 npx vitest run test/keychain.test.ts`. On Linux, that takes `secret-tool` and an unlocked keyring.

## Benchmarks

`npm run bench` times the connector against the fake LinkedIn, so the numbers are what it adds to LinkedIn's own response times.
To run one file: `npx vitest bench --run --reporter=default bench/remote.bench.ts`.

- `bench/tools.bench.ts`: the tools in local mode, through the MCP client SDK, with token and post history on disk.
- `bench/remote.bench.ts`: the remote server over loopback HTTP, from connecting Claude to tool calls.
- `bench/connections.bench.ts`: reading up to 30,000 connections, LinkedIn's limit, with each kind of filter and from an
  export archive.

Each first checks what the calls return and which LinkedIn requests they make, and fails if a call fails. `connections.bench.ts`
also fails when ten times the connections, or text ten times as long, takes more than 25 times as long, as a step that grows
quadratically would. CI runs them on every push; to see whether a change makes the connector slower, compare their tables before
and after it on the same machine.

## Testing against the real LinkedIn API

The fake LinkedIn is built from LinkedIn's documentation. `scripts/live-test.mjs` runs the built connector against the real API,
to catch LinkedIn retiring the API version the connector sends, or answering differently than documented. Run it with your own
LinkedIn app, for example before a release:

```sh
npm run build
LINKEDIN_ACCESS_TOKEN=<token> node scripts/live-test.mjs  # or after claude-linkedin-connector login
node scripts/live-test.mjs --login --upload --publish --remote
```

Get a token (with the `openid profile email w_member_social` scopes) from the OAuth 2.0 tools on your app's page in the developer
portal, or sign in with `--login`, which keeps the token apart from yours. Behind a proxy, set `NODE_USE_ENV_PROXY=1`.

Without options it changes nothing on LinkedIn: it checks how LinkedIn refuses made-up credentials and, signed in, reads your
profile and checks that LinkedIn accepts the API version the connector sends, and that the connector moves to a live version when
one is retired. The options add:

- `--statistics` reads the statistics of your posts (with `--publish` and `--video`, also those of the test video), `--profile-statistics`
  how many people follow you, and whether LinkedIn's numbers for each day are of new followers, which it doesn't document, and `--list-pages`
  lists the Pages you have a role on and reads the statistics, followers and visits of those you are super admin of (with `--publish` and
  `--page`, also the statistics of the Page's test post). `--read-pages <id>` reads the
  posts of the Page with that ID and the comments and reactions they got, and with `--list-pages` how its last video did (with `--page` and `--comments`, also a comment of its own, to see whether
  LinkedIn takes the escaping of posts in comments too). All need the Community Management API and a token with their scopes: sign in
  with `--login`.
- `--upload` uploads an image and a document without posting them, which nobody sees, and waits for LinkedIn to process them.
- `--publish` publishes test posts of each kind, visible to your connections, edits one and deletes them all; `--keep` leaves them
  up to check how they look. `--video <file>`, `--repost <post>` and `--tag "@[Page name](<ID>)"` also post that MP4 (with captions
  and a thumbnail), repost that public post and tag that company. `--comments` and `--page <id>` add comments, replies to one, both
  with an image too, reactions to the post and the comment, and turning comments off and on, and a post as a Page; both need the Community Management API.
- `--remote` connects to the remote server the way Claude does, through its consent screen and LinkedIn's in your
  browser. Add `http://localhost:3000/oauth/callback` to your app's redirect URLs first.

The `Live test` workflow runs it without options every Monday, and when the script, `src/linkedin/` or `src/mcp/errors.ts` changes.
Without a sign-in, it checks only how LinkedIn refuses made-up credentials, and that the API version is less than nine months old, as
LinkedIn retires one after about a year.

**Signed in, every week.** On Mondays, and when you start it by hand, the workflow also signs in, if the repository has a token for it. It then reads your
profile, and checks that LinkedIn accepts the API version the connector sends. Without one, it says in a warning that it didn't. To set it up:

1. On [the token generator](https://www.linkedin.com/developers/tools/oauth/token-generator) of LinkedIn's developer portal, choose your app and only the scopes
   `openid` and `profile`: with such a token, nobody could post in your name, should it leak.
2. Store it: `gh secret set LIVE_TEST_ACCESS_TOKEN`, or under **Settings → Secrets and variables → Actions**.
3. Store the app's Client ID and Client Secret as `LIVE_TEST_CLIENT_ID` and `LIVE_TEST_CLIENT_SECRET`, by which it finds out until when the token lasts.

A token lasts 60 days, and LinkedIn renews none of these by itself. In the last week, the workflow fails, for which GitHub sends you an email: do steps 1 and 2 again.
Pushes and pull requests never get the token.

When it says that it is time, run the script signed in with `LINKEDIN_API_VERSION` set to a
newer version, then make that the default in `src/linkedin/versions.ts`. Until then the connector switches to the closest version
LinkedIn still has.

## Merging

The `Automerge` workflow squash-merges a pull request once `CI` and `Audit` have passed on its head, and `Setup script` and `Live test`
when their paths changed. A draft merges once it is marked ready: that runs `Audit` once more, which wakes `Automerge`. Pull requests from forks and those
labelled `no-automerge` are left to a person.

It merges with the `AUTOMERGE_TOKEN` repository secret if set (a token allowed to merge pull requests and change workflows), else with
`GITHUB_TOKEN`. That one can't merge changes to `.github/workflows/`, which then wait for a person, and its merges start no workflow, so
`Automerge` dispatches `CI` on `main` itself. The workflow runs `main`'s copy of itself, so a change to it applies from the next pull
request on.

## Releasing

Follow the [`release`](../.claude/skills/release/SKILL.md) skill, as Claude Code does when you ask it to "release a new version". It
covers choosing the version, checking what was published and recovering from a failed release. In short: set the version in
`package.json`, `package-lock.json`, `mcpb/manifest.json`, `src/version.ts` and `server.json`, move the `Unreleased` notes in the
[changelog](../CHANGELOG.md) under it, merge to `main` and push the tag `v<version>`.

The tag starts the `Release` workflow, which audits and tests, creates the GitHub release with the `.mcpb` and then publishes to:

- **The Docker registry**, as `<version>`, `<major.minor>` and `latest`, after a smoke test. The package has to be public in its settings on
  GitHub, or the job fails.
- **npm**, with provenance, after a smoke test. It needs the `NPM_TOKEN` repository secret: an npm automation or granular access token
  allowed to publish `claude-linkedin-connector`. A version can only be published once.
- **The [MCP Registry](https://registry.modelcontextprotocol.io)**, after npm, as `io.github.adamw7/claude-linkedin-connector`. `server.json`
  is the listing. The job signs in as this repository, so it needs no secret, and the registry checks that `mcpName` in the npm package is
  the listing's name. Renovate proposes new versions of the registry's publisher, which the workflow installs.

Pre-releases such as `1.2.0-rc.1` are marked as such on GitHub, and get npm's `next` tag, only the `<version>` tag of the image and no
MCP Registry listing.

## Dependencies

### Updates

Renovate proposes npm, base image and GitHub Actions updates weekly, once a release is a week old, by when a compromised one has
usually been found; security updates don't wait. Its pull requests merge on green like any other. The
[Dependency Dashboard](https://github.com/adamw7/claude-linkedin-connector/issues/33) lists what it finds and which updates are waiting.
It is self-hosted, and its own settings enable other package managers and leave lock files alone, so `.github/renovate.json` sets
`enabledManagers` and `skipArtifactsUpdate` itself; a new kind of dependency needs its manager added there. The version of the MCP Registry's publisher in the `Release` workflow is found by a pattern
of its own under `customManagers`, which `test/workflows.test.ts` checks against the workflow.

Workflows use actions by their major version tag (`actions/checkout@v7`), never an exact release or a commit SHA;
`test/workflows.test.ts` checks this, and `pinDigests` is off for them in `.github/renovate.json`.

### Node.js versions

The connector supports Node.js 24 and later (`engines` in `package.json`). `CI` tests it on Node.js 24, which the Docker image also
runs, on Linux, Windows and macOS, and on Node.js 26 on Linux; the other workflows use Node.js 26. Renovate proposes new majors for the
workflows' `node-version`, but leaves those of the base image and `@types/node` alone: move them by hand, together with `engines` and `CI`.

### Vulnerabilities

The `Audit` workflow runs `npm audit --omit=dev --audit-level=high` on every push to `main`, every pull request and every day, so it fails
when a dependency that ships has a known high or critical vulnerability. The fix usually is `npm audit fix`, then a new release: the npm
package, the `.mcpb` and the Docker image all have the dependencies in them, so nobody gets the fix without one. Advisories on development
tools wait for the tools' own releases.

The `overrides` in `package.json` move development tools' own dependencies to versions without known vulnerabilities that the tools
don't allow yet: `qs` and `minimatch` (Stryker), and `zod` and `@inquirer/prompts` (`mcpb`). Drop each once `npm audit` no longer reports
it without the override.

Report vulnerabilities as described in [`SECURITY.md`](../SECURITY.md).
