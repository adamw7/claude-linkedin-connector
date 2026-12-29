# claude-linkedin-connector

[![LinkedIn Connector MCP on mcprush](https://mcprush.com/badge/linkedin-connector-mcp/score.svg)](https://mcprush.com/to/linkedin-connector-mcp?ref=badge)

An unofficial [Model Context Protocol](https://modelcontextprotocol.io) connector that lets Claude work with
your LinkedIn account: read your profile, search your connections, publish posts (text, link previews, images,
PDF/Office carousels, videos, polls), repost others' posts with your comment, edit and delete your posts, and, with
extra LinkedIn API access, comment, react, post as a LinkedIn Page and see how your posts did.

**[▶ Watch the demo](docs/demo/claude-linkedin-connector-demo.mp4)** (75 seconds, narrated). It shows Claude Code, where the
connector itself asks before anything goes out; in apps that can't show its question, [Claude
asks](docs/usage.md#approving-a-post). Claude finds earlier posts "from any conversation" among the last 100 published on the
same computer; for others, [give it the post's URL or embed code](docs/usage.md#changing-a-post-later).

[Quick start](#quick-start) · [Tools](#tools) · [Other ways to install](#other-ways-to-install-locally) ·
[Updating and uninstalling](#updating-and-uninstalling) · [Remote server](#remote-server) · [Limitations](#limitations) ·
[Troubleshooting](#troubleshooting) · [Configuration](#configuration) · [Development](#development)

More in the guides: [using it](docs/usage.md), [running the remote server](docs/deployment.md),
[developing it](docs/development.md) and its [architecture](docs/architecture.md).

## Quick start

**1. Create a LinkedIn app** (once, about five minutes). With Claude Code, go straight to step 2: `setup` walks you through
this.

1. At [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps), choose **Create app**. LinkedIn
   ties every app to a LinkedIn Page, a company's page rather than your own profile: pick any Page you administer.
   If you have none, create one first at [linkedin.com/company/setup/new](https://www.linkedin.com/company/setup/new/),
   of the **Company** type. Choose with care: the Page can't be changed later. You still post as yourself, not as it.
   For the logo it asks for, any square picture will do.
2. On the **Products** tab, add **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** (both
   approved immediately).
3. On the **Auth** tab, add the redirect URL `http://localhost:8723/callback` (for a remote server:
   `https://<your-server>/oauth/callback`), and copy the **Client ID** and **Primary Client Secret**.

**2. Install the connector** in the Claude you use:

| You use | Do this |
|---|---|
| **Claude Desktop** | [Download the extension](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb), double-click it and enter the Client ID and Client Secret. |
| **Claude Code** | With [Node.js](https://nodejs.org) 24 or later: `npx claude-linkedin-connector@latest setup`. It shows the steps above (press Enter to open LinkedIn's page for them and copy the redirect URL), asks for the Client ID and Client Secret, registers the connector and signs you in. If signing in fails, correct what was wrong and try again right there. |
| **Claude on the web or mobile** | Run the [remote server](#remote-server) on a host with HTTPS. |

**3. Ask Claude**, for example "Connect my LinkedIn account" (LinkedIn's sign-in page opens in your browser), then
"Show my LinkedIn profile" or "Draft a LinkedIn post announcing our 2.0 release". Nothing is published before you
approve it. The [usage guide](docs/usage.md) walks through this with screenshots, lists more requests to try and explains
what to expect when posting.

To also ask "Who do I know at Acme?", [request your connections from LinkedIn](https://www.linkedin.com/mypreferences/d/download-my-data)
now (choose **Connections**), as it takes LinkedIn a while to send them. Save the zip archive it emails you in your Downloads
folder, and Claude [finds it there](docs/usage.md#get-your-data-export).

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `linkedin_get_profile` | Your name, email, photo, locale and member URN | default scopes |
| `linkedin_read_exported_profile` | Reads your headline, summary, positions, education, skills and more from your [data export](docs/usage.md#work-on-your-profile) | no sign-in; local mode only |
| `linkedin_read_connections` | Searches your connections in LinkedIn's data export (the zip archive or its `Connections.csv`) by name, company, position, date or profile address | no sign-in |
| `linkedin_preview_post` | Checks a post before publishing: loads its attachments, shows its link preview card, warns about Markdown and `@mentions` | no sign-in |
| `linkedin_create_post` | Publishes text plus optionally **one** of a link preview, 1–20 images, a document (PDF, PPT(X), DOC(X)), a video (MP4), a poll, or another post to repost; the text can tag companies | default scopes |
| `linkedin_edit_post` | Replaces the text of a post you authored (by URN, URL or embed code) | default scopes |
| `linkedin_delete_post` | Deletes a post you authored (by URN, URL or embed code) | default scopes |
| `linkedin_list_posts` | Lists the posts published from Claude on this computer and, with your [data export](docs/usage.md#find-your-older-posts), all your others, with their text, so later conversations can edit or delete them; also those LinkedIn never confirmed | no sign-in; local mode only |
| `linkedin_list_comments` | Lists the comments you made from Claude on this computer and, with your [data export](docs/usage.md#find-your-older-posts), your others, with their text | no sign-in; local mode only |
| `linkedin_get_post_statistics` | Says how one of your posts did, or all of them, in all, in a period or day by day: impressions, members reached, reactions, comments, reposts and more. Also for the posts of a LinkedIn Page you're super admin of | `LINKEDIN_STATISTICS`; for a Page, `LINKEDIN_LIST_PAGES` |
| `linkedin_comment_on_post` | Comments on a post, or replies to a comment (by its link) | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_react_to_post` | Like, celebrate, support, love, insightful or funny | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_edit_comment` | Changes the text of a comment or reply you made (by its link) | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_delete_comment` | Deletes a comment or reply you made (by its link) | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_remove_reaction` | Takes back your reaction to a post | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_list_pages` | Lists the Pages you have a role on, with their names, so you needn't look up their IDs | `LINKEDIN_LIST_PAGES` |
| `linkedin_auth_status` | Whether LinkedIn is connected, as whom and until when | no sign-in |
| `linkedin_login` | Opens LinkedIn's sign-in page in your browser and waits for your approval | local mode only |
| `linkedin_logout` | Deletes the stored token | local mode only |

Nothing is published, edited, commented on, reacted to or deleted before you approve it. You are asked once, with the exact
text: by the connector in apps that can show its question, and elsewhere [by Claude](docs/usage.md#approving-a-post).

**Comments, reactions, posting as a Page and statistics** need LinkedIn's **Community Management API** product, which LinkedIn
grants on application. Once you have it, turn on what you want and sign in again; without the product, signing in with any of
them turned on fails. Tools for features you haven't turned on aren't offered to Claude.

| In the Claude Desktop extension's settings | For `setup` | Elsewhere |
|---|---|---|
| **Comments and reactions** | `--comments` | `LINKEDIN_COMMENTS=true` |
| **Post as LinkedIn Pages** | `--pages` | `LINKEDIN_PAGES=true` |
| **List my LinkedIn Pages** | `--list-pages` | `LINKEDIN_LIST_PAGES=true` |
| **Post statistics** | `--statistics` | `LINKEDIN_STATISTICS=true` |

You can post, comment and react as a Page you're a super admin or content admin of. Name the Page if you turned on **List my
LinkedIn Pages**; otherwise give Claude the address of its admin view, `linkedin.com/company/<ID>/admin/`, or the number in it.
The same setting lets Claude say how the posts of Pages you're super admin of did. For both, LinkedIn only has a permission that
also covers changing your Pages. The connector only reads with it, but leave it off if you'd rather not grant that.

## Other ways to install locally

- **From npm:** `npm install -g claude-linkedin-connector` installs a `claude-linkedin-connector` command, and
  `npx -y claude-linkedin-connector` runs it without installing ([npm page](https://www.npmjs.com/package/claude-linkedin-connector)).
  Releases are built by GitHub Actions with [provenance](https://docs.npmjs.com/generating-provenance-statements)
  (`npm audit signatures` checks it).
- **From the MCP Registry:** apps that install connectors from the official
  [MCP Registry](https://registry.modelcontextprotocol.io) find it as `io.github.adamw7/claude-linkedin-connector`. They
  run the npm package, so they need Node.js 24 or later too.
- **Claude Code, from a clone:** `git clone https://github.com/adamw7/claude-linkedin-connector.git`, then
  `npm run setup` in it. It builds the connector and takes the same options as the npm package's `setup`, after `--`.
- **Claude Code, by hand:** `npm ci` in a clone builds `dist/`, then

  ```sh
  claude mcp add linkedin --scope user \
    -e LINKEDIN_CLIENT_ID=your-client-id \
    -e LINKEDIN_CLIENT_SECRET=your-client-secret \
    -- node /absolute/path/to/claude-linkedin-connector/dist/index.js
  ```

  With the npm package, end the command with `-- claude-linkedin-connector` instead.
- **Claude Desktop, by hand:** in **Settings → Developer → Edit Config**, add

  ```json
  {
    "mcpServers": {
      "linkedin": {
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/claude-linkedin-connector/dist/index.js"],
        "env": { "LINKEDIN_CLIENT_ID": "your-client-id", "LINKEDIN_CLIENT_SECRET": "your-client-secret" }
      }
    }
  }
  ```

  Use the full path of Node.js 24 or later (`which node`, or `where node` on Windows): Claude Desktop doesn't see
  the `PATH` your shell sets up, so a bare `node` may be missing or too old. For the npm package, the script is
  `$(npm root -g)/claude-linkedin-connector/dist/index.js`.

**Setup options:** `npx claude-linkedin-connector@latest setup --help` lists them, such as `--scope local`,
`--no-ask-approval`, `--skill` and `--no-login`. To change a setting later, run setup again with `--yes` and that option, e.g.
`--yes --comments`: it keeps the others.

**Signing in from a terminal** works too, with the same environment variables set:
`claude-linkedin-connector login` (or `node dist/index.js login`), `status` and `logout`. `login --no-browser` prints the
link instead of opening it. The token is [stored on your computer](#files-on-your-computer) and lasts 60 days. To skip signing
in, set `LINKEDIN_ACCESS_TOKEN` to a token from LinkedIn's developer portal.

## Updating and uninstalling

Releases are listed in the [changelog](CHANGELOG.md). To update, do this and restart Claude; your settings and sign-in
stay:

| Installed as | Update | Uninstall |
|---|---|---|
| **Claude Desktop extension** | [Download the new `.mcpb`](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb) and double-click it | Remove it under **Settings → Extensions** |
| **Claude Code, with `npx … setup`** | `npx claude-linkedin-connector@latest setup --yes` | `claude mcp remove linkedin` |
| **npm package, installed globally** | `npm install -g claude-linkedin-connector@latest` | `claude mcp remove linkedin`, then `npm uninstall -g claude-linkedin-connector` |
| **Clone** | `git pull && npm ci` in it | `claude mcp remove linkedin`, then delete the clone |
| **Remote server** | Pull the new image and restart it with the same `SERVER_SECRET` ([details](docs/deployment.md#updating-and-scaling)) | Remove the connector in Claude, then stop the server |

If `setup` added the [skill](docs/usage.md#fewer-steps-with-a-skill), delete its folder too: `~/.claude/skills/use-linkedin`.

Before uninstalling a local connector, ask Claude to "sign me out of LinkedIn", which deletes the stored token. What is
left is the list of posts you published, [`posts.json`](#files-on-your-computer): delete it too if you like. To withdraw the
access you gave on LinkedIn, remove your app under
[Permitted services](https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services).

## Remote server

Remote mode lets Claude on the web, desktop and mobile use the connector as a custom connector. Run the Docker
image on a host with a public HTTPS URL:

```sh
openssl rand -base64 32   # once: the SERVER_SECRET that seals tokens; keep it with your other secrets
docker run -p 3000:3000 \
  -e LINKEDIN_CLIENT_ID=your-client-id \
  -e LINKEDIN_CLIENT_SECRET=your-client-secret \
  -e PUBLIC_URL=https://linkedin-mcp.example.com \
  -e SERVER_SECRET=your-generated-secret \
  -e LINKEDIN_ALLOWED_MEMBERS=you@example.com \
  -e TRUST_PROXY=1 \
  ghcr.io/adamw7/claude-linkedin-connector:latest
```

`LINKEDIN_ALLOWED_MEMBERS` lists the LinkedIn emails or member IDs that may connect, or `*` for anyone. Keep
`SERVER_SECRET` the same: changing it disconnects everyone. Without Docker, set the same variables and run
`HOST=0.0.0.0 node dist/index.js http`. Then:

1. Add `https://linkedin-mcp.example.com/oauth/callback` to your LinkedIn app's redirect URLs.
2. In Claude, open **Settings → Connectors → Add custom connector** and enter `https://linkedin-mcp.example.com/mcp`
   (on Team and Enterprise plans, an owner may need to add it).
3. Click **Connect**: you see the connector's consent screen, then LinkedIn's.

In Claude Code: `claude mcp add --transport http linkedin https://linkedin-mcp.example.com/mcp`, then `/mcp` to sign
in. To try it on your own computer, run `PUBLIC_URL=http://localhost:3000 node dist/index.js http` and use
`http://localhost:3000/mcp`. The [deployment guide](docs/deployment.md) covers production: a checklist, Docker
Compose with automatic HTTPS, Kubernetes, how sign-in works, logs, rate limits and rotating the secret.

## Limitations

- LinkedIn only lets ordinary apps **write**: reading your feed, your past posts or other people's profiles needs
  partner access. In local mode the connector remembers the posts it published itself, and finds your others in the
  [data export](docs/usage.md#find-your-older-posts) you download from LinkedIn.
- LinkedIn's API doesn't give apps your connections, so the connector reads the
  [data export](docs/usage.md#get-your-data-export) you download from LinkedIn instead.
- LinkedIn's API can't schedule posts or save drafts: a post goes out as soon as you approve it. To schedule one, paste
  Claude's text into LinkedIn's own post editor and use its clock icon.
- Only a post's text can be edited, and a post has one kind of attachment: a link preview, images, a document, a
  video, a poll or a repost. A poll can't be changed once published.
- Claude can't react to a comment, or read others'. To reply to one, give Claude its link. In local mode, it finds your own: those it
  made, and the others in your [data export](docs/usage.md#comments-and-pages).
- Claude can't pass on images, documents or videos attached in the chat: give a file on your computer (local mode)
  or a link.
- Images, documents, videos and polls have [size and format limits](docs/usage.md#attachments). In remote mode, media sent as
  `data:` URIs is limited to about 20 MB per request; pass larger files as URLs.
- LinkedIn applies daily rate limits per member and per app, which reset at midnight UTC.
- Posts are plain text: LinkedIn doesn't render Markdown. Posts can tag companies whose
  [Page name and ID](docs/usage.md#text-links-and-tags) you give, but not people; comments can't tag anyone.

## Troubleshooting

The connector's error messages say how to fix what they report. For the rest:

| Problem | Fix |
|---|---|
| `Node.js 24 or later is required`, or a `SyntaxError` as soon as the connector starts | Install the LTS release from [nodejs.org](https://nodejs.org) and open a new terminal; `node --version` shows the one in use. Then run setup again, or restart Claude |
| LinkedIn shows an error instead of asking you to approve, e.g. that the redirect URI doesn't match | Add the exact callback URL (scheme, host, port, path) on the app's **Auth** tab, and check that the Client ID is the one shown there |
| After you approve, the browser says that `localhost` can't be reached | The connector runs on another computer than your browser, e.g. because you use Claude Code over SSH. On the computer with the browser, run `ssh -L 8723:localhost:8723 <server>`, leave it open and sign in again |
| Signing in again keeps the same LinkedIn account | LinkedIn signs in whoever is signed in to linkedin.com in your browser: sign out there first |
| Someone listed in `LINKEDIN_ALLOWED_MEMBERS` by email is refused | An email only matches the account's primary email, once LinkedIn has verified it. Add the member ID they are told instead (also the `member` of the `member_not_allowed` log entry) and restart |
| `Could not reach LinkedIn`, or link previews and linked files fail, on a company network | See [Behind a company proxy](#behind-a-company-proxy) |
| Remote connections fail after a restart | Set a fixed `SERVER_SECRET` |
| Some requests fail with `502` behind a proxy or load balancer | Set `KEEP_ALIVE_TIMEOUT` above the proxy's upstream idle timeout (e.g. `620` on Google Cloud) |
| `Too many requests` (429) for everyone at once | The server is behind a proxy without `TRUST_PROXY`, so all clients share one address |

## Configuration

Settings are environment variables. The Claude Desktop extension's settings and the options of `setup` for Claude Code cover
the common ones; elsewhere, [`.env.example`](.env.example) is a template.

### Both modes

| Variable | Default | Description |
|---|---|---|
| `LINKEDIN_CLIENT_ID` | | LinkedIn app Client ID (required, except with `LINKEDIN_ACCESS_TOKEN`) |
| `LINKEDIN_CLIENT_SECRET` | | LinkedIn app Primary Client Secret (required, except with `LINKEDIN_ACCESS_TOKEN`) |
| `LINKEDIN_COMMENTS` | `false` | `true` to comment on and react to posts (adds the `w_member_social_feed` scope; needs the Community Management API) |
| `LINKEDIN_PAGES` | `false` | `true` to post, comment and react as LinkedIn Pages you administer (adds `w_organization_social`; needs the Community Management API) |
| `LINKEDIN_LIST_PAGES` | `false` | `true` to find those Pages by name and see how their posts did (adds `rw_organization_admin`; needs the Community Management API) |
| `LINKEDIN_STATISTICS` | `false` | `true` to see how your posts did (adds `r_member_postAnalytics`; needs the Community Management API) |
| `LINKEDIN_SCOPES` | `openid profile email w_member_social` | Permissions to request; also decides which tools are offered. The four settings above add to it |
| `LINKEDIN_ASK_APPROVAL` | `true` | Before publishing, editing or deleting anything, the connector itself asks for your OK in apps that can show its question (MCP elicitation), and elsewhere has [Claude confirm](docs/usage.md#approving-a-post) that you gave it. `false` leaves asking to Claude (`--no-ask-approval` for `setup`) |
| `LINKEDIN_API_VERSION` | `202609` | `LinkedIn-Version` header (YYYYMM); if LinkedIn retires it, the connector uses the closest version it still has |

### Local mode

| Variable | Default | Description |
|---|---|---|
| `LINKEDIN_REDIRECT_URI` | `http://localhost:8723/callback` | Sign-in callback; must match the LinkedIn app exactly |
| `LINKEDIN_TOKEN_FILE` | `token.json` in the [connector's folder](#files-on-your-computer) | Where the token is stored; `posts.json` goes next to it |
| `LINKEDIN_ACCESS_TOKEN` | | Use this token instead of signing in |
| `LINKEDIN_FILE_DIRS` | Your Downloads, Desktop and Pictures folders, whatever they are called on your system, and in Claude Code the project it runs in | Comma-separated folders local images, documents, videos and `Connections.csv` may be read from, instead of the defaults (list them too to keep them). Symlinks out of them are refused |

### Files on your computer

In local mode, the connector keeps two files in `~/.config/claude-linkedin-connector/` (under `$XDG_CONFIG_HOME` instead of
`~/.config` if set; `%APPDATA%\claude-linkedin-connector\` on Windows), readable only by you:

- `token.json`: the LinkedIn token, which lasts 60 days. Signing out deletes it.
- `posts.json`: the last 100 posts you published, with their text, and what you last changed or deleted among your other posts.
  Delete it to make the connector forget them.

### Remote mode

| Variable | Default | Description |
|---|---|---|
| `PUBLIC_URL` | | Public origin, e.g. `https://linkedin-mcp.example.com` (required) |
| `SERVER_SECRET` | | At least 32 characters; keep it the same across restarts and replicas. Required unless `PUBLIC_URL` is localhost, where a random one is used |
| `SERVER_SECRET_PREVIOUS` | | The secret used before `SERVER_SECRET`, still accepted for tokens issued with it, while [rotating](docs/deployment.md#rotating-server_secret) |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Listen address (the Docker image uses `0.0.0.0`) |
| `LINKEDIN_ALLOWED_MEMBERS` | | Comma-separated emails or member IDs allowed to connect, or `*` for anyone. Required unless `PUBLIC_URL` is localhost |
| `OAUTH_ALLOWED_REDIRECT_URIS` | Claude + `loopback` | Exact URIs, path prefixes like `https://host/path/*`, `loopback`, or `*` |
| `ALLOWED_HOSTS` | Any host; with `HOST` at `127.0.0.1`, only that of `PUBLIC_URL` and localhost | Comma-separated host names; requests whose `Host` header names another are refused |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` from proxies: a hop count, `true`, or subnets such as `loopback, 10.0.0.0/8` |
| `RATE_LIMIT_OAUTH` | `60` | Requests per minute per client IP (per /64 network for IPv6) to the OAuth endpoints; `0` disables |
| `RATE_LIMIT_MCP` | `120` | Requests per minute per connected account to `/mcp` (per connection if `LINKEDIN_SCOPES` leaves out `openid`); `0` disables |
| `MEDIA_MEMORY` | `100` | Megabytes of memory for the images, documents and videos that requests load, all together; more wait their turn. See [Memory](docs/deployment.md#memory) |
| `SHUTDOWN_TIMEOUT` | `8` | Seconds to let in-flight requests finish on shutdown |
| `KEEP_ALIVE_TIMEOUT` | `65` | Seconds idle connections stay open; keep it above your proxy's upstream idle timeout |

`LINKEDIN_CLIENT_SECRET`, `SERVER_SECRET` and `SERVER_SECRET_PREVIOUS` can also be read from a file, as Docker and
Kubernetes secrets and systemd credentials are mounted: set `LINKEDIN_CLIENT_SECRET_FILE` (and so on) to its path
instead. A trailing newline is ignored.

### Behind a company proxy

If the internet can only be reached through a proxy, set these in the connector's environment, in both modes:

```sh
NODE_USE_ENV_PROXY=1
HTTPS_PROXY=http://proxy.example.com:8080
HTTP_PROXY=http://proxy.example.com:8080
NO_PROXY=localhost,127.0.0.1
```

Node.js only uses the proxy with the first of them, and for link previews and linked files only from version 24.5 on. For
those, the connector's computer also has to be able to look up the sites' names itself (DNS): it checks that they don't lead into
your network before it asks the proxy for them. If the proxy opens TLS connections to inspect them, add its certificate with
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. It has to support TLS 1.3.

## Development

```sh
npm ci
npm run check   # typecheck + tests
```

[`docs/development.md`](docs/development.md) covers tests, merging and releasing;
[`docs/architecture.md`](docs/architecture.md) has the code layout and C4 diagrams. Report vulnerabilities as
described in [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE)

---

Not affiliated with, endorsed by, or sponsored by LinkedIn. LinkedIn is a trademark of LinkedIn Corporation.
