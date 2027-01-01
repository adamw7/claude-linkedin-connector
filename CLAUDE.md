# CLAUDE.md

An MCP connector for LinkedIn (profile, posts, media, comments, reactions, search of the data export:
connections, own posts and comments, profile) in TypeScript on Node.js 24. One code base, two modes: **local** (`stdio`,
token file on disk) and **remote** (`http`, Express, stateless, OAuth 2.1 authorization server; the LinkedIn
token is sealed inside the access token with `SERVER_SECRET`). User docs: `README.md`, `docs/usage.md`,
`docs/deployment.md` (remote mode in production). Contributors: `docs/development.md` (tests, releasing).
Design: `docs/architecture.md`.

## Commands

```bash
npm run check        # typecheck + lint + tests: run before every push
npm run typecheck    # tsc over src, test and bench, then over scripts (JavaScript, against the types in dist/)
npm run lint         # oxlint, with the rules in .oxlintrc.json: promises nobody waits for, and other likely mistakes, not style
npm test             # vitest; one file: npx vitest run test/text.test.ts
npm run build        # tsc -p tsconfig.build.json -> dist/
npm run test:mutation  # Stryker; slow, fails below a score of 92%; CI runs it incrementally
npm run bench        # benchmarks in bench/ against the fake LinkedIn, about a minute; CI runs them
npm run pack:mcpb    # bundle the Claude Desktop extension
node scripts/smoke-test-extension.mjs  # unpacks that and runs it; CI runs both
docker build -t connector . && scripts/smoke-test-image.sh connector  # the remote image; CI runs both
node scripts/smoke-test-sign-in.mjs connector  # signs in to that image in Chrome and posts, against the fake LinkedIn; CI runs it
npm run build:npm    # what is published to npm, in npm-package/: dist/ with the dependencies bundled
node scripts/smoke-test-package.mjs  # builds that, installs and runs it; CI runs it
npm audit --omit=dev --audit-level=high  # known vulnerabilities in what ships; the Audit workflow runs it daily, Release before publishing
node scripts/live-test.mjs  # dist/ against the real LinkedIn API; read-only without options, as CI runs it weekly; options by hand (see docs/development.md)
```

## Layout and layering

Each layer imports only from layers below it; `test/architecture.test.ts` enforces this, by this table and the one in
`docs/architecture.md`: a module in none of their folders has to be added to both. The test also has lists of the files that may
open connections, use the disk or start programs.

| Layer | Path | Rule |
|---|---|---|
| Leaf | `src/errors.ts`, `src/version.ts`, `src/html.ts`, `src/paths.ts`, `src/user-folders.ts`, `src/json.ts`, `src/encryption.ts` | No project imports |
| Network | `src/net/` | `safeFetch` refuses private/loopback addresses; no LinkedIn or MCP knowledge |
| LinkedIn | `src/linkedin/` | REST + OAuth clients; the only code that may call the global `fetch` |
| Auth, config | `src/auth/`, `src/config.ts` | Local sign-in, storage of the token, posts and drafts, `LINKEDIN_*` env vars |
| MCP | `src/mcp/` | Tools (`tools/`, on the shared `toolkit.ts`; `server.ts` puts them together), transport agnostic; of `src/auth/` it loads only `hints.ts` and `member.ts`, and types |
| Remote | `src/remote/` | The only code that may use Express; never loads local sign-in or token storage, even through `src/mcp/`; keeps no state other replicas would need |
| Diagnosis | `src/doctor.ts`, `src/server-doctor.ts` | The `doctor` command's checks, of a local connector and of a remote server; only the latter may use `src/net/probe.ts`, which has none of `safeFetch`'s guards |
| Composition root | `src/cli.ts` | CLI; imported only by `src/index.ts` |
| Entry | `src/index.ts` | Loads the CLI, or says which Node.js it needs; imports nothing statically that an old version can't load |

## Conventions

- Tools are named `linkedin_<verb>_<noun>`; tools needing extra scopes are only registered when the scope is
  configured. See `.claude/skills/add-linkedin-tool/SKILL.md` before adding or changing a tool.
- The text of a post goes to LinkedIn through `escapePostText` (`src/linkedin/text.ts`), which keeps company tags; that of a
  comment as it is, as LinkedIn documents it as plain text.
- What the connector asks the user to approve, and what a remote server's consent and upload pages say, is worded in `src/mcp/wording/`, in each of its languages; all else is English, for Claude.
- Errors the user can fix are `UserInputError`; their message reaches Claude verbatim, so write it for the user.
- Security is load-bearing: third-party URLs go through `safeFetch`; local files are read only from
  `LINKEDIN_FILE_DIRS` (never in remote mode); media is checked by content, not extension.
- Images are decoded only in `src/linkedin/image-worker.ts`, a thread that imports nothing from the project; after changing it, run `npm run build` too, as only that
  type-checks `src/` without the tests' types.
- Logging: only `src/cli.ts` (and `src/index.ts`, when it can't load it) writes to the console (stdout is the MCP
  protocol in stdio mode; diagnostics go to stderr); other modules take an injected `Logger` or `warn` callback. Remote log events are snake_case string
  literals with object-literal fields, listed in the `docs/deployment.md` Monitoring table, and never carry
  tokens, codes, query strings, bodies or post text. `test/logging.test.ts` enforces this.
- Tests run against `test/helpers/fake-linkedin.ts` (an in-memory LinkedIn used as `fetch`), never the real API.
  Assert exact request bodies and messages so mutation testing passes.
- ESM with `.js` import suffixes, `strict` + `noUncheckedIndexedAccess`, `verbatimModuleSyntax` (use `import type`).
- A non-draft pull request from this repository squash-merges itself once its head is green
  (`.github/workflows/automerge.yml`, `docs/development.md`); open it as a draft or label it `no-automerge` to keep it
  open.
- Every user-visible change gets a `CHANGELOG.md` entry under `## [Unreleased]`, written for users.
  The version lives in `package.json`, `package-lock.json`, `src/version.ts`, `mcpb/manifest.json` and (twice) `server.json`;
  `test/release.test.ts` keeps them in sync. To release, follow `.claude/skills/release/SKILL.md`.
