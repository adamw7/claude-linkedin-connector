---
name: release
description: How to release a new version of this connector to GitHub (with the Claude Desktop .mcpb), npm, the Docker registry and the MCP Registry - choosing the version, moving the changelog notes, tagging, watching the Release workflow, checking what was published, and recovering from a failed release. Use when the user asks to release, publish, ship, cut, tag or bump a version, to prepare a release or release candidate, asks what is unreleased or whether a version is really out, or when the Release workflow failed or npm, Docker or the .mcpb download is behind.
---

# Releasing

Pushing a tag `v<version>` starts `.github/workflows/release.yml`, which publishes everything. An npm version can never
be published twice, so be sure before the tag, and get the user's go-ahead at the two points marked **Ask**. A request
to prepare a release covers steps 1 to 3 only. Background: "Releasing" in `docs/development.md`.

The commands use `gh api` because cloud sessions refuse `gh pr`, `gh run` and `gh release`. Set `repo` and `version` again in
each shell call: they don't carry over.

## 1. See where things stand

```bash
repo=adamw7/claude-linkedin-connector
git fetch origin main --tags && git status -sb
node -p 'require("./package.json").version'
gh api repos/$repo/tags --jq '.[].name'
npm view claude-linkedin-connector dist-tags
gh api repos/$repo/releases/latest --jq '[.tag_name, (.assets | map(.name) | join(" "))] | join("  ")'
```

A version is out only if it is on npm **and** has a `v<version>` tag. The changelog and `package.json` don't show that:
0.4.0 had a dated heading but was never published. A release made in GitHub's web page under another tag, such as `4.0`,
starts no workflow, so it publishes nothing and has no `.mcpb`. Tell the user if these disagree.

## 2. Choose the version

- **The version in `package.json` was never published:** release that one, and fold the `Unreleased` notes into its
  section, with today's date.
- **Otherwise**, from the notes under `## [Unreleased]`: a patch (0.4.1) if they are only fixes, a minor (0.5.0) for
  anything added or changed. 1.0.0 is the user's decision.
- **Release candidate:** `0.5.0-rc.1`. npm gives it the `next` tag, the image gets neither `latest` nor `0.5`, and
  GitHub shows it as a pre-release, so the README's download link still leads to the latest release.

Compare `git log --oneline <last tag>..origin/main` with the notes. A change users would notice needs one; refactoring,
tests and development tools don't.

## 3. Prepare the release

On a branch from `origin/main`:

1. Set the version, unless it is there already. `test/release.test.ts` compares the first five files, but not the image that
   `docs/deployment.md` says to run, which a release candidate leaves at the last release.

   ```bash
   version=0.5.0
   npm version --no-git-tag-version "$version"    # package.json and package-lock.json
   sed -i -E "s/^(export const VERSION = ').*(';)/\1$version\2/" src/version.ts
   sed -i -E "s/^(  \"version\": \").*(\",)/\1$version\2/" mcpb/manifest.json
   sed -i -E "s/^( +\"version\": \").*(\",)/\1$version\2/" server.json    # the listing's and the package's
   sed -i -E "s/(e\.g\. \`|claude-linkedin-connector:)[0-9]+\.[0-9]+\.[0-9]+/\1$version/" docs/deployment.md    # two places
   ```

2. In `CHANGELOG.md`, move the notes under `## [<version>] - <YYYY-MM-DD>` and leave `## [Unreleased]` empty above it.
   Merge entries about the same thing, and drop a fix for something that was never released. At the bottom, point
   `[Unreleased]` at `v<version>...HEAD` and add a `[<version>]` line comparing with the last version that has a tag.
3. Print the notes as the workflow will extract them, to catch a wrong heading:

   ```bash
   awk -v v="$version" '$0 ~ "^## \\[" v "\\]" { on = 1; next } on && /^## \[/ { exit } on && /^\[[^]]+\]: / { exit } on' CHANGELOG.md
   ```

4. Run `npm run check` and `npm audit --omit=dev --audit-level=high`. CI on the pull request smoke tests the npm package,
   the extension and the Docker image.
5. Check that the last `Live test` run passed. It runs signed out, so suggest that the user runs `scripts/live-test.mjs`
   signed in (`docs/development.md`), above all if `src/linkedin/` changed. Don't run it signed in yourself unless they
   ask: it uses their LinkedIn account. LinkedIn retires an API version after about a year, so mention it when
   `DEFAULT_API_VERSION` (`src/linkedin/versions.ts`) is more than half a year old.

**Ask:** show the user the version and the notes before opening the pull request, since it merges itself once green.
Title it `Release <version>`.

## 4. Tag

Once it is merged and CI on `main` is green, check that `main` is what you mean to release:

```bash
git fetch origin main
git show origin/main:package.json | grep '"version"'
git log --oneline -5 origin/main
```

If something else was merged after the release commit, tag the release commit rather than the tip of `main`, or its
changes ship without notes.

**Ask:** name the version and the commit, and say that the tag publishes to npm, the Docker registry, GitHub and the MCP Registry. Then:

```bash
git tag "v$version" <commit> && git push origin "v$version"
```

If the push is refused, as it can be in a cloud session, give the user that command to run. If they prefer GitHub's web page,
the tag must be exactly `v<version>`, on that commit; the workflow then fills in the release.

## 5. Check what was published

```bash
gh api "repos/$repo/actions/workflows/release.yml/runs?per_page=1" --jq '.workflow_runs[] | [.id, .head_branch, .status, .conclusion] | @tsv'
gh api "repos/$repo/actions/runs/<id>/jobs" --jq '.jobs[] | [.name, .status, .conclusion] | @tsv'
```

`release` runs first, then `npm` and `image` side by side, and `registry` after `npm` (skipped for a release candidate). When
all have passed, run the last two commands of step 1 again, and
`curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.adamw7/claude-linkedin-connector&version=latest"`:

- npm's `latest` is the new version (`next` for a release candidate).
- GitHub's latest release is `v<version>` with `claude-linkedin-connector.mcpb` (still the one before for a release candidate, which
  is marked as a pre-release). The README's download link gets that file from the latest release, so if it is another one, tell
  the user: they can set the right one as latest on GitHub.
- The MCP Registry lists the new version (still the one before for a release candidate).

Then tell the user what is out, with the link to the release.

## When it fails

Read the failed job's log first: `gh api repos/$repo/actions/jobs/<job id>/logs`. Then see whether the version reached npm
(`npm view claude-linkedin-connector@<version> version`), which decides what can still be fixed:

| Failed | What to do |
|---|---|
| Something passing: network, registry, runner | Re-run the failed jobs |
| `release` job, because of the code, the version or the changelog | Nothing is on npm. Fix it on `main`. Then, with the user's agreement, delete the tag and its GitHub release if there is one, and tag the fix |
| `npm` job, before publishing, e.g. an expired `NPM_TOKEN` | The user renews the secret; re-run the failed jobs |
| `npm` job, after publishing, with "never became installable" | npm was slow: 0.5.0 was fine minutes later. Once `npm view` shows the version, install it and check `--version` and `--help`. Don't re-run the job, which would publish again |
| `npm` job, after publishing, for another reason | That version is used up. Release a new patch version, and suggest `npm deprecate` for the broken one |
| `registry` job | Nothing else depends on it. If the `npm` job passed, re-run the failed jobs. If that failed after publishing, wait until `npm view` shows the version, then run only this job again: `gh api -X POST repos/$repo/actions/jobs/<job id>/rerun` |
| `image` job, "is private" | The user makes the package public in its settings on GitHub; re-run the failed jobs |

Re-run only the failed jobs, never the whole workflow, which would try to publish to npm again:
`gh api -X POST repos/$repo/actions/runs/<id>/rerun-failed-jobs`. It publishes, so ask before that too unless the user
has just approved this release.
