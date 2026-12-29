# Development

With Node.js 24 or later:

```sh
npm ci                 # also builds dist/
npm run check          # typecheck + tests; run it before every push
```

[Commands](#commands) · [Making a change](#making-a-change) · [Tests](#tests) · [Benchmarks](#benchmarks) ·
[Real LinkedIn API](#testing-against-the-real-linkedin-api) · [Merging](#merging) · [Releasing](#releasing) ·
[Dependencies](#dependencies)

[`architecture.md`](architecture.md) has the code layout, its module layering and C4 diagrams.

## Commands

| Command | What it does |
|---|---|
| `npm run check` | Typecheck and tests; `npm run typecheck` and `npm test` run them apart. There is no separate linter |
| `npx vitest run test/text.test.ts` | Runs one test file |
| `npm run test:coverage` | Tests, with a coverage report in `coverage/` |
| `npm run test:mutation` | Stryker mutation tests, with a report in `reports/mutation/` (slow) |
| `npm run bench` | [Benchmarks](#benchmarks), about a minute |
| `npm run build` | Compiles `src/` to `dist/` |
| `npm run pack:mcpb` | Bundles the Claude Desktop extension, `claude-linkedin-connector.mcpb` |
| `npm run build:npm` | Builds the [npm package](#tests), with its dependencies bundled, in `npm-package/` |
| `node scripts/smoke-test-package.mjs` | Builds that, installs it and runs it |
| `docker build -t connector . && scripts/smoke-test-image.sh connector` | Builds the Docker image and checks that it runs |
| `node scripts/live-test.mjs` | Runs `dist/` against the [real LinkedIn API](#testing-against-the-real-linkedin-api); changes nothing there without options |

## Making a change

- **Keep to the layering** in [`architecture.md`](architecture.md#module-layering); a test fails otherwise.
- **Tools** (`linkedin_*`) touch the code, tests, docs, the extension's manifest and more. The checklist for adding or
  changing one is [`add-linkedin-tool`](../.claude/skills/add-linkedin-tool/SKILL.md), a skill that Claude Code follows by
  itself and people can read too.
- **Test the exact requests and messages**, not fragments: the mutation tests show what a loose assertion misses.
- **Add a line to the [changelog](../CHANGELOG.md)** under `## [Unreleased]` for everything users would notice, saying what
  they can do now rather than which code changed.
- **Open the pull request as a draft, or label it `no-automerge`,** if it isn't ready: others [merge
  themselves](#merging) once green.

[`CLAUDE.md`](../CLAUDE.md) has the same conventions in short, for Claude Code.

## Tests

Tests run against an in-memory fake of LinkedIn, including an end-to-end OAuth flow driven by the official MCP
client SDK. `test/architecture.test.ts` keeps the layering in place with
[ArchUnitTS](https://github.com/LukasNiessen/ArchUnitTS). CI reports coverage on every push and pull request;
mutation tests run nightly (and on demand) in the `Mutation tests` workflow.

The tests run `src/`, so they can't tell whether the npm package works. `scripts/smoke-test-package.mjs`, which CI
runs, builds and packs it, installs the tarball and runs the installed command: `setup` with a
stand-in for Claude Code, then, against a fake LinkedIn, signing in from the terminal, publishing a post with an image
over stdio, signing in through a stand-in browser on the way to a first post, and starting and stopping the remote server.
It fails on a file left out of the package, a dependency that doesn't work bundled or a broken `bin`. To test a
release instead:
`node scripts/smoke-test-package.mjs claude-linkedin-connector@<version>`.

The npm package isn't the repository as it is, but what `scripts/build-npm-package.mjs` puts in `npm-package/`: `dist/` with
all dependencies bundled, their licenses, and a `package.json` that lists none. A new user then waits for one package rather
than 76, and so does Claude Code, which starts the connector with `npx`. The dependencies stay under `dependencies` in the
repository's `package.json`, from which the `Audit` workflow and the Docker image tell what ships.

## Benchmarks

`npm run bench` times the connector against the fake LinkedIn, so the numbers are what the connector adds to
LinkedIn's own response times; `npx vitest bench --run --reporter=default bench/remote.bench.ts` runs one file.

- `bench/tools.bench.ts` previews, publishes, lists, edits and deletes posts and reads the profile and sign-in status in
  local mode through the MCP client SDK, with the connector composed as `stdio` composes it (token and post history on
  disk). The posts include ones with a 1 MB image, a 1 MB PDF and a link preview.
- `bench/remote.bench.ts` runs the remote server over loopback HTTP: connecting Claude (registration, consent, LinkedIn
  sign-in and token) and tool calls, each authenticated and served by a connector server of its own.
- `bench/connections.bench.ts` reads up to 30,000 connections, LinkedIn's limit, with each kind of filter and from an
  export archive.

Each is also a test: it first checks what the calls return and which LinkedIn requests they make, and fails if a call
fails. `connections.bench.ts` also fails when parsing or searching ten times the connections, or text ten times as long,
takes more than 25 times as long, as a step that grows quadratically would. CI runs them on every push; to see whether a
change makes the connector slower, compare their tables before and after it on the same machine.

## Testing against the real LinkedIn API

The fake LinkedIn is built from LinkedIn's documentation. `scripts/live-test.mjs` runs the built connector against
the real API, to catch what the fake can't: LinkedIn retiring the API version the connector sends, or answering
differently than documented. Run it with your own LinkedIn app, for example before a release:

```sh
npm run build
LINKEDIN_ACCESS_TOKEN=<token> node scripts/live-test.mjs  # or after claude-linkedin-connector login
node scripts/live-test.mjs --login --upload --publish --remote
```

Without options it changes nothing on LinkedIn. It checks how LinkedIn refuses made-up credentials and, signed in,
reads your profile, checks that LinkedIn accepts the API version the connector sends, and that the connector moves
to a live version when one is retired. Get a token from the OAuth 2.0 tools on your app's page in the developer
portal (with the `openid profile email w_member_social` scopes), or sign in with `--login`, which keeps the token
apart from yours. The `Live test` workflow runs it without options every Monday, and when the script,
`src/linkedin/` or `src/mcp/errors.ts` changes. It has no sign-in, so it checks only how LinkedIn refuses made-up
credentials (LinkedIn checks the token before the version), and that the API version the connector sends is less than nine
months old. LinkedIn retires one after about a year; when the workflow says that it is time, run the script signed in with
`LINKEDIN_API_VERSION` set to a newer version, then make that the default in `src/linkedin/versions.ts`. Until then the
connector goes on working: it switches to the closest version LinkedIn still has.

- `--statistics` reads the statistics of your posts, in all and day by day, and `--list-pages` lists the Pages you have a role on and
  reads the statistics of those you are super admin of; with `--publish` and `--page`, also those of the Page's test post. Both need
  the Community Management API, and a token with their scopes: sign in with `--login`.
- `--upload` uploads an image and a document without posting them, which nobody sees, and waits for LinkedIn to
  process them.
- `--publish` publishes test posts visible to your connections (text with every character LinkedIn treats as markup,
  one image, two images, a PDF, a link, a poll and one nobody can repost), edits one and deletes them all. `--video <file>`, `--repost <post>`
  and `--tag "@[Page name](<ID>)"` also post that MP4 (with captions and a thumbnail), repost that public post and tag that
  company.
  `--comments` and `--page <id>` add a comment, a reply to it and a reaction, and a post as a Page; both need the Community
  Management API. `--keep` leaves the posts up to check how they look.
- `--remote` connects to the remote server the way Claude does, through its consent screen and LinkedIn's in your
  browser. Add `http://localhost:3000/oauth/callback` to your app's redirect URLs first.

Behind a proxy, set `NODE_USE_ENV_PROXY=1`: Node doesn't use `HTTPS_PROXY` otherwise.

## Merging

The `Automerge` workflow squash-merges a pull request once the latest runs of `CI` and `Audit` on its head have
passed, and of `Setup script` and `Live test` when their paths changed. It runs whenever one of them finishes and
checks them all, so the last to finish merges and a later push is never merged unchecked. It tries up to three times,
as GitHub can fail for a moment. Pull requests from forks, drafts and pull requests labelled `no-automerge` are left to
a person.

It merges with the `AUTOMERGE_TOKEN` repository secret if set (a token allowed to merge pull requests and change
workflows), else with `GITHUB_TOKEN`. That one can't merge changes to `.github/workflows/`, such as Renovate's GitHub
Actions updates, which then wait for a person, and its merges start no workflow, so `Automerge` dispatches `CI` on
`main` itself. The workflow runs `main`'s copy of itself, so a change to it applies from the next pull request on.

## Releasing

In Claude Code, "release a new version" follows the [`release`](../.claude/skills/release/SKILL.md) skill, which also covers
choosing the version, checking what was published and recovering from a failed release. In short:

1. Set the new version in `package.json` (`npm version --no-git-tag-version <version>` also updates
   `package-lock.json`), `mcpb/manifest.json`, `src/version.ts` and, twice, `server.json`; a test fails if they disagree.
2. Move the `Unreleased` notes in [`CHANGELOG.md`](../CHANGELOG.md) under a `## [<version>] - <date>` heading.
3. Merge to `main`, then tag and push: `git tag v<version> && git push origin v<version>`. Only a tag that starts with `v`
   starts the workflow: a release made on GitHub's web page as `4.0`, say, publishes nothing and has no `.mcpb`.

The `Release` workflow checks the tag against the version, audits the dependencies that ship (as `Audit` does), runs
the tests, builds the `.mcpb` and publishes a GitHub release with it attached and the changelog entry as notes, marked as a
pre-release if it is one, such as `1.2.0-rc.1`, so that the README's download link keeps leading to the latest release. Then,
in parallel, it:

- smoke tests the Docker image (`scripts/smoke-test-image.sh`, as CI does) and pushes it for amd64 and arm64 to
  `ghcr.io/adamw7/claude-linkedin-connector` as `<version>`, `<major.minor>` and `latest`. Packages start out
  private: after the first push the job fails until you make the package public in its settings on GitHub, so
  `docker pull` works without signing in; then re-run only that job.
- builds and smoke tests the npm package as CI does, so a broken one is never published, and publishes it with provenance using
  the `NPM_TOKEN` repository secret (an npm automation or granular access token allowed to publish
  `claude-linkedin-connector`). Pre-releases such
  as `1.2.0-rc.1` get the `next` dist-tag, so `npm install` keeps getting the latest release. It then installs the
  published version, checks `--version` and `--help` and runs `npm audit signatures`. A version can only be
  published once: to fix a broken release, release a new version (and `npm deprecate
  claude-linkedin-connector@<version> "<reason>"` the broken one) rather than re-running the job.

After the npm job, it lists the version in the official [MCP Registry](https://registry.modelcontextprotocol.io) as
`io.github.adamw7/claude-linkedin-connector`, unless it is a pre-release. `server.json` is the listing; its settings are
those of the `.mcpb`, which a test compares. The job signs in as this repository, so it needs no secret, and the registry
checks that `mcpName` in the published npm package is the listing's name. A listed version can't be changed. The version
of the registry's publisher in the workflow is updated by hand, as Renovate doesn't look there.

## Dependencies

### Updates

Renovate proposes npm, base image and GitHub Actions updates weekly. It is self-hosted, and its own settings enable
other package managers and leave lock files alone, so `.github/renovate.json` sets `enabledManagers` and
`skipArtifactsUpdate` itself; a new kind of dependency needs its manager added there. The
[Dependency Dashboard](https://github.com/adamw7/claude-linkedin-connector/issues/33) lists what it finds and which updates
are waiting. Renovate's pull requests merge on green like any other, so it waits until a release is a week old, by when a
compromised one has usually been found; security updates don't wait.

Workflows use actions by their major version tag (`actions/checkout@v7`), never an exact release or a commit SHA;
`test/workflows.test.ts` checks this, and `pinDigests` is off for them in `.github/renovate.json`.

### Node.js versions

The connector supports Node.js 24 and later (`engines` in `package.json`). `CI` tests it on Node.js 24, which the
Docker image also runs, on Linux, Windows and macOS, and on Node.js 26 on Linux; the other workflows, `Release`
included, use Node.js 26. Renovate leaves new major versions of the base image and `@types/node` alone, so moving those is
a deliberate step, together with `engines` and `CI`. It does propose new majors for the `node-version` of the workflows, as
part of its GitHub Actions updates.

### Vulnerabilities

The `Audit` workflow runs `npm audit --omit=dev --audit-level=high` on every push to `main`, every pull request and
every day, so an advisory published since the last push shows up without one. It fails when a dependency that ships
in the npm package, the `.mcpb` or the Docker image has a known high or critical vulnerability; development tools
ship in none of them, so their advisories wait for their own releases. A failure usually needs only a lockfile
update (`npm audit fix`), then a new release: all three have the dependencies in them, so nobody gets the fix without one,
and `npm audit` doesn't tell the npm package's users about them.

The `overrides` in `package.json` move development tools' own dependencies to versions without known vulnerabilities
that the tools don't allow yet: `qs` and `minimatch` (Stryker), and `zod` and `@inquirer/prompts` (`mcpb`). Drop each
once `npm audit` no longer reports it without the override. ArchUnitTS has a `minimatch` of its own, which `npm audit`
reports until Renovate has moved it to 2.7.1 or later, which doesn't use `minimatch` any more. An override wouldn't help: it
doesn't work with version 11, the only one with the fixes. It matches only this repository's own patterns, so the advisories
don't matter there.

Report vulnerabilities as described in [`SECURITY.md`](../SECURITY.md).
