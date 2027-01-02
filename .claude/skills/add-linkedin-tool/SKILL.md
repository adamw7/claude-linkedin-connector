---
name: add-linkedin-tool
description: How to add, change, rename or remove a linkedin_* MCP tool in this connector, from the REST call in src/linkedin/client.ts to registration in src/mcp/tools/, scopes and settings, tests against the fake LinkedIn, docs, the mcpb manifest and the changelog. Use whenever Claude should be able to do something new on LinkedIn (a new action, a new kind of attachment, a new filter or argument), when a tool's inputs, outputs, description, annotations or error messages change, or when a tool needs a new LinkedIn scope, even if the request doesn't say "tool".
---

# Adding or changing a LinkedIn tool

First decide what the request needs:

- **A new tool, or an argument on an existing one?** A new kind of post is an argument of `linkedin_create_post` (polls,
  videos and reposts all are), so `linkedin_preview_post` checks it too. A new action is a tool of its own.
- **Does LinkedIn allow it?** Confirm the endpoint, request body, response and scope in LinkedIn's API documentation
  before writing code, and say so if you can't. The fake LinkedIn accepts whatever you teach it, so tests pass on a
  wrong guess. Apps can't read a member's posts, comments or connections, for example.

Then copy the closest existing tool:

| New tool | Copy | In |
|---|---|---|
| Publishes something | `linkedin_comment_on_post` | `engagement.ts` |
| Acts on someone's post, can be repeated safely | `linkedin_react_to_post` | `engagement.ts` |
| Changes or deletes the user's own post | `linkedin_edit_post`, `linkedin_delete_post` | `posts.ts` |
| Reads from LinkedIn | `linkedin_get_profile`, `linkedin_get_post_statistics` | `profile.ts`, `statistics.ts` (which counts in `src/mcp/post-statistics.ts`) |
| Reads what others wrote | `linkedin_list_page_comments` | `page-posts.ts` |
| Reads local data, with filters | `linkedin_list_posts`, `linkedin_read_connections` | `list-posts.ts`, `connections.ts` |

To see everything a tool touches, search for its neighbour:
`grep -rnI linkedin_react_to_post README.md docs mcpb scripts bench src test .claude/skills`.

## Changing an existing tool

Installed connectors update while conversations and habits stay, so prefer adding an optional argument to renaming or
removing one. Search for the tool's name and for the words of any message you change: descriptions, other tools'
messages, `instructions()`, tests and docs quote them. Then go through the sections below that the change touches.

## 1. API call: `src/linkedin/client.ts`

- Add one method to `LinkedInClient` per endpoint, on `this.rest` (`src/linkedin/rest.ts`): `list` (for an answer with `elements`), `get` (for another
  read), `callForJson` (for an answer to anything else) or `call` (when the body isn't needed). They add the headers, retry with another API version on a 426 and turn failures into `LinkedInApiError`.
- Pass `interruptible: true` only for reads and uploads. A request that changes something the user would see must run
  to its end once sent: stopping it wouldn't tell whether it took effect.
- URNs are built and parsed in `src/linkedin/urn.ts`. `encodeURIComponent` them in paths and queries.
- Third-party URLs (media, previews) go through `src/net/safe-fetch.ts`, never `fetch`.

## 2. Tool: `src/mcp/tools/`

Register it with `tool(name, { title, description, inputSchema, outputSchema, annotations }, async (args, { connect, approve, reserve, signal, report }) => …)`
in the file for its area. A new area gets a `register…Tools(toolkit)` of its own, listed in `REGISTER` in `src/mcp/server.ts`. Shared code is in
`inputs.ts` and `toolkit.ts`, which puts together `run-tool.ts`, `sessions.ts`, `actors.ts` and `uploads.ts`; the handler returns the structured result and throws on failure.

**Input**
- Use `z.strictObject` for anything that publishes, edits or filters, and for its nested objects, or `withOrganization`
  (`withEngagingOrganization` for comments and reactions) if a Page can do it. A mistyped argument must fail: dropped, it would publish something the user didn't approve.
- Take the user's text with `limitedText(max, noun)`, dates with `isoDate`, and pass optional text through `given`,
  since Claude sometimes sends `""`.
- Check everything you can before the first request that changes anything, so a bad argument leaves nothing half done.

**Text sent to LinkedIn**
- Post text goes through `escapePostText`, which keeps company tags. Unescaped, LinkedIn can cut it off at a character such
  as `(` or `@`. LinkedIn [documents that format](https://learn.microsoft.com/linkedin/marketing/community-management/shares/little-text-format)
  for posts only: anywhere else, such as in a comment, text goes as it is, or the backslashes would show.
- Return `...shownLiterally(text, kind)`, with `warnings: publishedWarnings(…)` in the output schema, so the user hears
  about Markdown that LinkedIn shows as typed.

**Calling LinkedIn**
- `await connect()` gives `{ client, session }`. Pass the feature the call needs, `connect(COMMENTS)` or,
  as a Page, `connect(PAGES)` for posts and `connect(PAGE_ENGAGEMENT)` for comments and reactions, so a sign-in from before it was turned on gets a new sign-in instead of a bare 403.
  In local mode it also signs in a user who is signed out, and the call goes on from there: call it before
  `approve`, whose question then says as whom.
- `actorUrn(client, session, organization)` says who acts, and `await actorName(words, client, actor, session)` names them for the question to
  the user: a URN alone tells nobody which Page it is.
- Before the first request that changes anything on LinkedIn, `await approve(words, question, content)` with exactly what will happen,
  the text included, and register the tool with `approval: '…'`: what Claude has to do first, such as `Confirm with the user first.`,
  when `LINKEDIN_ASK_APPROVAL` is off. Otherwise the description says that the connector asks, so that the user isn't asked twice.
  `words` is `wordsFor(session)`, the wording in the user's language: add the question to `Wording` in `src/mcp/wording/types.ts` and to every language there.
  Wrap a question with the user's text in `withNotes(words, question, notes)`, with a note from `words.issues` for each of `textIssues(text, kind)`, and put what matters most first: of a
  question of more than 4,000 characters, the app shows only the start, with how many are missing. `content` returns what the
  arguments only point to, such as the `digest` of a file behind a link: if it changes before it is published, the user is asked again.
  Claude's app calls the handler again from the start with the answer, and where the app can't ask, Claude does with a
  `confirmation` (which the handler never sees), so do nothing before it that mustn't be done twice, and ask the same question
  for the same arguments.
- Before loading media, `const loaded = await reserve(<the most they can have, copies included>)`, and hand them over with
  `loaded(buffers, copies)`: a remote server limits how much all calls hold in memory together.
- Wrap the request that publishes in `publishing(…)`. After a timeout or a 500/502/504 it says where to look instead of
  to try again, which could publish twice. Deleting, or setting the same thing again, doesn't need it.
- Reads and uploads are tried again by themselves after a failure that may pass (`retrying` in `rest.ts`). Never do that
  for a request that publishes, edits or deletes.
- The generic message for a 403 says to sign in again. Where that won't help, explain the real cause with `actingAs`
  (in `engagement.ts`, `engage` does) or, for the user's own posts, `onOwnPost`.
- Pass `signal` to anything else that takes long, such as downloads, and call `report('Uploading …')` between slow
  steps: it shows progress and keeps some clients from timing out.

**Errors**: throw `UserInputError` for what the user can fix. Claude gets the message as is, so say what is wrong and what
to do about it.

**What Claude reads**
- Keep it short: all tools' descriptions and schemas are in every conversation. `test/tools/tools.test.ts` limits their size; raise that for a new
  tool, not for more words. Say once, in `instructions()` or the tool others refer to, what goes for several.
- Anything others can see has an `approval`, which ends its `description`: don't write there too that the user must approve
  it. If it is a new kind of action, also add it to `instructions()` in `src/mcp/server.ts`.
- What to do about a part of the result goes in `advise(schema, 'Tell the user …')` (`src/mcp/advice.ts`), around the field's finished schema, not
  in its description: Claude Code gives Claude neither the schemas of results nor the text that comes with them, only the
  result itself. The advice is in its `notes` whenever the field is there, or when a third argument says so. Describe a
  field only if its name doesn't say what it is, and test the advice in `test/tools/notes.test.ts`.
- Name a setting with `settingName(feature)`, which words it for local and remote mode.
- Set `annotations` honestly, as clients may run read-only tools without asking:

  | | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
  |---|---|---|---|---|
  | Publishes | false | false | false | true |
  | Edits, deletes, takes back | false | true | true | true |
  | Reads only the user's own data | true | – | – | false |
  | Reads what others wrote | true | – | – | true |
  | Opens links Claude gives it (`OPENS_LINKS`) | false | false | true | true |

  A tool that opens links isn't read-only, though it changes nothing: the address can carry what is in the conversation to
  whoever it belongs to, so the user should be asked. Give a tool that only reads no way to open one.

**Local and remote**: a remote server must never read its own disk. Load media with `load`, and any other file only
when `localFileDirs` is defined. The post history (`history`) exists only in local mode.

## 3. Scopes

The defaults are `openid profile email w_member_social`, or `r_basicprofile w_member_social` once a feature is on, as an app
with the Community Management API has no other product. A tool that needs more is registered only when its feature is
on, so Claude is never offered what can't work: `memberEngagement` (`COMMENTS`), `organizations` (`PAGES`), `pageEngagement` (`PAGE_ENGAGEMENT`), `statistics`
(`STATISTICS`), `profileStatistics` (`PROFILE_STATISTICS`), `listsPages` (`LIST_PAGES`), `readsPages` (`READ_PAGES`) or `readsPageComments` (`READ_PAGE_COMMENTS`) from the toolkit. Ask for a scope that allows more than the tool needs only by a
setting of its own, as `LIST_PAGES` does.

A new scope also needs all of these:

- `src/linkedin/scopes.ts`: a `Feature`, added to `FEATURES`, if the Community Management API
  [grants the scope](https://learn.microsoft.com/linkedin/marketing/increasing-access), which `test/scopes.test.ts` has a list of.
  `src/config.ts` then reads its variable.
- `src/mcp/toolkit.ts`: a boolean for it, like `organizations`.
- `mcpb/manifest.json`: a `user_config` entry titled exactly as the feature's `setting`, and its variable in
  `mcp_config.env`. Add the feature to `test/scopes.test.ts`, which compares them.
- `scripts/setup-claude-code.mjs`: an entry in `FEATURES`, and the feature in the help and messages that name `--comments`,
  with a test in `test/setup-script.test.ts`.
- `server.json`: the variable, as the manifest describes it; a test compares them.
- `README.md`: a row in the table of settings under **Tools**, with the scope, and in the **Both modes** table under
  **Configuration** the number of these settings ("four more", "those six").

## 4. Tests

- `test/helpers/fake-linkedin.ts`: add a route that answers as LinkedIn documents it. For one test's special answer use
  `h.linkedin.on('POST /rest/posts', () => …)`, or `h.linkedin.refuse('/rest/posts', 422, 'Duplicate')` for an error.
- The file in `test/tools/` for what the tool is about: call it with `harness({ scopes, mode, history })` and `call(h, name, args)` from
  `test/helpers/connector.ts`. A new file calls `withWebAndFiles()` first. Cover:
  - the exact request (`h.linkedin.find('POST', '/rest/…')`: path, body, headers) and the exact result
  - text with `( ) [ ] @ #`, if the tool sends text
  - bad input, checking that nothing was sent
  - a LinkedIn error, including a 403, and a timeout if it publishes
  - the tool being absent without its scope, and `organization` if it takes one
- `test/client.test.ts` or `test/urn.test.ts` when code there has logic of its own.
- Assert whole values and messages rather than fragments: nightly mutation tests show what a loose assertion misses.
- A tool added, renamed or removed also changes the lists in these tests. `npm run check` doesn't run the benchmarks,
  so theirs fail only on CI:
  - `test/tools/tools.test.ts`, `describe('tool list')`: names, and the title and annotations of every tool
  - `test/remote/tool-calls.test.ts`: names in remote mode
  - `bench/tools.bench.ts` and `bench/remote.bench.ts`: number of tools with default scopes

## 5. Docs and packaging

- `README.md`: the **Tools** table. Its last column names the setting (`LINKEDIN_COMMENTS`), not the scope.
- `docs/usage.md`: an example request in the table, and what to expect if it behaves in a way users wouldn't guess.
- `.claude/skills/use-linkedin/SKILL.md`, which users install too: the calls a request takes, if they change, and what can't be
  done, if now it can. Leave out what the tool's description says.
- `mcpb/manifest.json`: `tools`, and `long_description` for a new kind of action. No test compares this list.
- `CHANGELOG.md`: under `## [Unreleased]`, in `### Added`, `### Changed` or `### Fixed`. Say what users can do now, not
  which code changed. If the feature is itself unreleased, edit its entry instead of adding a fix.
- `scripts/live-test.mjs`: a step for a new endpoint, undone afterwards, and its `--help` for a new option.
  Don't run it with options that sign in, upload or publish unless the user asks: it uses their real LinkedIn account.

## 6. Check

```bash
npm run check          # typecheck + lint + tests
npm run build          # the build has its own tsconfig
npm run bench          # about a minute; when tools were added or removed, or their results changed
npx --no-install mcpb validate mcpb/manifest.json   # when the manifest changed
```
