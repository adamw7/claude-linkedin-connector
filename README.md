# claude-linkedin-connector

[![LinkedIn Connector MCP server](https://mcprush.com/badge/linkedin-connector-mcp/card.svg)](https://mcprush.com/to/linkedin-connector-mcp?ref=badge)

An unofficial [Model Context Protocol](https://modelcontextprotocol.io) connector that lets Claude work with your
LinkedIn account: read your profile, search your connections, and publish, repost, edit and delete posts (text, link
previews, images, PDF/Office carousels, videos, polls). With extra LinkedIn API access it also comments, reacts, posts
as a LinkedIn Page, reads its posts and comments, and gives the statistics of your posts, followers and Page.

**[▶ Watch the demo](docs/demo/claude-linkedin-connector-demo.mp4)** (84 seconds, narrated). It shows Claude Code; some
other apps [ask for your approval differently](docs/usage.md#approving-a-post).

[Quick start](#quick-start) · [Tools](#tools) · [Other ways to install](#other-ways-to-install-locally) ·
[Updating and uninstalling](#updating-and-uninstalling) · [Remote server](#remote-server) · [Limitations](#limitations)
· [Troubleshooting](#troubleshooting) · [Configuration](#configuration) · [Development](#development)

Guides: [using it](docs/usage.md) · [running the remote server](docs/deployment.md) ·
[developing it](docs/development.md) · [architecture](docs/architecture.md)

## Quick start

**1. Create a LinkedIn app** (once, about five minutes). With Claude Code, go straight to step 2: `setup` walks you
through this.

1. At [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps), choose **Create app**. An app belongs to
   a company's LinkedIn Page, which can't be changed later: pick one you administer, or
   [create one](https://www.linkedin.com/company/setup/new/) of the **Company** type first. You still post as yourself.
   Any square picture will do as the logo.
2. On the **Products** tab, add **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** (both approved
   immediately).
3. On the **Auth** tab, add the redirect URL `http://localhost:8723/callback` (for a remote server:
   `https://<your-server>/oauth/callback`), and copy the **Client ID** and **Primary Client Secret**.

**2. Install the connector** in the Claude you use:

| You use | Do this |
|---|---|
| **Claude Desktop** | [Download the extension](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb), double-click it and enter the Client ID and Client Secret |
| **Claude Code** | With [Node.js](https://nodejs.org) 24 or later: `npx claude-linkedin-connector@latest setup`, which registers the connector and signs you in |
| **Claude on the web or mobile** | Run the [remote server](#remote-server) on a host with HTTPS |

**3. Ask Claude**, for example "Connect my LinkedIn account", then "Show my LinkedIn profile" or "Draft a LinkedIn post
announcing our 2.0 release". The [usage guide](docs/usage.md) has screenshots, more requests to try and what to expect
when posting.

To also ask "Who do I know at Acme?", [request your data export](docs/usage.md#get-your-data-export) from LinkedIn now,
as it takes a while to arrive.

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `linkedin_get_profile` | Your name, email, photo, locale and member URN; with the Community Management API, your headline and profile address instead of email and photo | default scopes |
| `linkedin_read_exported_profile` | Your headline, summary, positions, education, skills and more, from your [data export](docs/usage.md#work-on-your-profile) | no sign-in; local mode |
| `linkedin_read_connections` | Searches the connections in your [data export](docs/usage.md#get-your-data-export) by name, company, position, date or profile address | no sign-in |
| `linkedin_preview_post` | Checks a post before publishing: loads its attachments, shows Claude its images and link preview card, says what readers see before “…more”, warns about Markdown, `@mentions` and missing alt text | no sign-in |
| `linkedin_create_post` | Publishes text, which can tag companies, plus optionally **one** of a link preview, 1–20 images, a document (PDF, PPT(X), DOC(X)), a video (MP4), a poll, or another post to repost | default scopes |
| `linkedin_save_draft`, `linkedin_list_drafts`, `linkedin_delete_draft` | Keeps [drafts](docs/usage.md#drafts) on your computer, with the day you mean to publish them, and says which are due | no sign-in; local mode |
| `linkedin_get_upload_link` | A page to [upload a photo, document or video](docs/usage.md#files-claude-can-use) from your phone or computer | default scopes; remote server |
| `linkedin_find_company` | The name and ID it takes to [tag a company](docs/usage.md#text-links-and-tags): those you tagged before and, with `LINKEDIN_LIST_PAGES`, any by the address of its Page | local mode, or `LINKEDIN_LIST_PAGES` |
| `linkedin_edit_post`, `linkedin_delete_post` | Replaces the text of a post you authored, or deletes it (by URN, URL or embed code) | default scopes |
| `linkedin_list_posts`, `linkedin_list_comments` | Lists the posts (also those LinkedIn never confirmed) or comments made from Claude on this computer and, with your [data export](docs/usage.md#find-your-older-posts), all your others | no sign-in; local mode |
| `linkedin_get_post_statistics` | Impressions, members reached, reactions, comments, reposts, video plays and more, for one of your posts, several to compare, or all; in all, in a period or day by day. Also for the posts of a Page you're super admin of | `LINKEDIN_STATISTICS`; for a Page, `LINKEDIN_LIST_PAGES`, and for its videos `LINKEDIN_READ_PAGES` too |
| `linkedin_get_followers` | How many people follow you, and how many are new in a period or day by day | `LINKEDIN_PROFILE_STATISTICS` |
| `linkedin_comment_on_post` | Comments on a post, or replies to a comment, with an image if you like | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_edit_comment`, `linkedin_delete_comment` | Changes or deletes a comment or reply you made | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_react_to_post`, `linkedin_remove_reaction` | Like, celebrate, support, love, insightful or funny, on a post or a comment; or takes that back | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_set_commenting` | Turns comments on your post off, which [deletes those it has](docs/usage.md#comments-and-pages), or on again | `LINKEDIN_COMMENTS` or `LINKEDIN_PAGES` |
| `linkedin_list_pages` | The Pages you have a role on, with their names and IDs | `LINKEDIN_LIST_PAGES` |
| `linkedin_get_page_followers`, `linkedin_get_page_visits` | How many follow a Page you're super admin of, how many are new and [what they have in common](docs/usage.md#followers-and-page-visits); how often it was looked at, and by how many; in a period or day by day | `LINKEDIN_LIST_PAGES` |
| `linkedin_list_page_posts`, `linkedin_list_page_comments`, `linkedin_list_page_reactions` | The posts of a Page you administer; the comments on one, or the replies to a comment; the reactions to either, and how many there are of each kind | `LINKEDIN_READ_PAGES` |
| `linkedin_auth_status` | Whether LinkedIn is connected, as whom and until when, and how to turn on what is off | no sign-in |
| `linkedin_login`, `linkedin_logout` | Opens LinkedIn's sign-in page in your browser and waits for your approval; deletes the stored token | local mode |

"Local mode" means that the connector runs on your own computer, for Claude Desktop or Claude Code. The usage guide
[compares it with a remote server](docs/usage.md#local-mode-or-a-remote-server).

Before anything is published, edited, commented, reacted to or deleted, you are asked once, with the exact text: by the
connector in apps that can show its question, and elsewhere [by Claude](docs/usage.md#approving-a-post). Some apps also
have a menu of [ready-made requests](docs/usage.md#3-ask-claude).

**Comments, reactions, Pages and statistics** need LinkedIn's **Community Management API** product; with any of them on,
signing in fails without it. It takes a second LinkedIn app, which then does for signing in and posting too:

1. Create another app, and on its **Products** tab request only that product: LinkedIn gives it
   [only to an app without others](https://learn.microsoft.com/en-us/linkedin/shared/linkedin-api-partner-support-guide),
   so not to the one of the quick start.
2. LinkedIn reviews the request first. It
   [takes only registered organizations](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/community-management-api-migration-guide),
   for commercial use, and asks for a business email address.
3. Add the redirect URL to that app as well, and give the connector its Client ID and Client Secret instead.

**Nobody has confirmed yet that this works.** The connector asks such an app for exactly the permissions that LinkedIn
[lists for the product](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access), but it was never tried
with a real one. If you have one, please say in
[issue 184](https://github.com/adamw7/claude-linkedin-connector/issues/184) whether signing in works.

LinkedIn doesn't tell such an app your email address. So on a remote server, `LINKEDIN_ALLOWED_MEMBERS` then takes member
IDs.

Once you have the product, turn on what you want and sign in again. Claude is only offered the tools of features that
are on, but can tell you how to turn on the others.

| In the Claude Desktop extension's settings | For `setup` | Elsewhere | Adds the scope |
|---|---|---|---|
| **Comments and reactions** | `--comments` | `LINKEDIN_COMMENTS=true` | `w_member_social_feed` |
| **Post as LinkedIn Pages** (and comment and react) | `--pages` | `LINKEDIN_PAGES=true` | `w_organization_social`, `w_organization_social_feed` |
| **List my LinkedIn Pages** | `--list-pages` | `LINKEDIN_LIST_PAGES=true` | `rw_organization_admin` |
| **Post statistics** | `--statistics` | `LINKEDIN_STATISTICS=true` | `r_member_postAnalytics` |
| **Profile statistics** | `--profile-statistics` | `LINKEDIN_PROFILE_STATISTICS=true` | `r_member_profileAnalytics` |
| **Read my LinkedIn Pages** | `--read-pages` | `LINKEDIN_READ_PAGES=true` | `r_organization_social`, `r_organization_social_feed` |

LinkedIn's permission for **List my LinkedIn Pages** also covers changing your Pages. The connector only reads with it,
but leave it off if you'd rather not grant that, and [give a Page's ID](docs/usage.md#comments-and-pages) to post as it.
That for **Profile statistics** also covers who looked at your profile, which the connector doesn't read.

## Other ways to install locally

All of these need Node.js 24 or later.

- **From npm:** `npm install -g claude-linkedin-connector` installs a `claude-linkedin-connector` command, and
  `npx -y claude-linkedin-connector` runs it without installing
  ([npm page](https://www.npmjs.com/package/claude-linkedin-connector)). Releases have
  [provenance](https://docs.npmjs.com/generating-provenance-statements), which `npm audit signatures` checks.
- **As a Claude Code plugin,** which brings the [skill](docs/usage.md#fewer-steps-with-a-skill) too: in Claude Code, run
  `/plugin marketplace add adamw7/claude-linkedin-connector`, then `/plugin install linkedin@claude-linkedin-connector`,
  and enter the Client ID and Client Secret when it asks. Don't also run `setup`, or Claude Code has the connector
  twice.
- **From the [MCP Registry](https://registry.modelcontextprotocol.io):** apps that install from it find the connector as
  `io.github.adamw7/claude-linkedin-connector`, and run the npm package.
- **Claude Code, from a clone:** `git clone https://github.com/adamw7/claude-linkedin-connector.git`, then
  `npm run setup` in it, with the options of the npm package's `setup` after `--`.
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

  Use the full path of Node.js (`which node`, or `where node` on Windows), as Claude Desktop doesn't see your shell's
  `PATH`. For the npm package, the script is `$(npm root -g)/claude-linkedin-connector/dist/index.js`.

**Setup options:** `npx claude-linkedin-connector@latest setup --help` lists them. To change one later, run setup again
with `--yes` and that option, e.g. `--yes --comments`: it keeps the others.

**Signing in from a terminal** works too: `npx claude-linkedin-connector@latest login` (or `node dist/index.js login`),
`status` and `logout`. They use the settings of Claude Code or, if you added the connector there by hand, Claude
Desktop, unless the terminal has a Client ID or access token of its own. With the extension or the plugin, which keep
their settings to themselves, set the environment variables for `login`. `login --no-browser` prints the link instead
of opening it. To skip signing in, set `LINKEDIN_ACCESS_TOKEN` to a token from LinkedIn's developer portal.

## Updating and uninstalling

The [changelog](CHANGELOG.md) lists what is new. In local mode, Claude tells you when there is a new version and how to
get it. Restart Claude after updating; your settings and sign-in stay.

| Installed as | Update | Uninstall |
|---|---|---|
| **Claude Desktop extension** | [Download the new `.mcpb`](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb) and double-click it | Remove it under **Settings → Extensions** |
| **Claude Code, with `npx … setup`** | `npx claude-linkedin-connector@latest setup --yes` | `claude mcp remove linkedin` |
| **Claude Code plugin** | `claude plugin update linkedin@claude-linkedin-connector`, or turn on auto-update for the marketplace under `/plugin` → **Marketplaces** | `claude plugin uninstall linkedin@claude-linkedin-connector` |
| **npm package, installed globally** | `npm install -g claude-linkedin-connector@latest` | `claude mcp remove linkedin`, then `npm uninstall -g claude-linkedin-connector` |
| **Clone** | `git pull && npm ci` in it | `claude mcp remove linkedin`, then delete the clone |
| **Remote server** | Pull the new image and restart it with the same `SERVER_SECRET` ([details](docs/deployment.md#updating-and-scaling)) | Remove the connector in Claude, then stop the server |

Before uninstalling a local connector, ask Claude to "sign me out of LinkedIn". Then delete
[the connector's folder](#files-on-your-computer) and, if `setup` added the
[skill](docs/usage.md#fewer-steps-with-a-skill), `~/.claude/skills/use-linkedin`. To withdraw the access you gave,
remove your app under LinkedIn's
[Permitted services](https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services).

## Remote server

Remote mode is for Claude on the web, desktop and mobile, as a custom connector. Run the Docker image on a host with a
public HTTPS URL:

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

Changing `SERVER_SECRET` disconnects everyone. Without Docker, set the same variables and run
`HOST=0.0.0.0 node dist/index.js http`. Then:

1. Add `https://linkedin-mcp.example.com/oauth/callback` to your LinkedIn app's redirect URLs.
2. In Claude, open **Settings → Connectors → Add custom connector** and enter `https://linkedin-mcp.example.com/mcp` (on
   Team and Enterprise plans, an owner may need to add it).
3. Click **Connect**: you see the connector's consent screen, then LinkedIn's.

In Claude Code: `claude mcp add --transport http linkedin https://linkedin-mcp.example.com/mcp`, then `/mcp` to sign in.
To try it on your own computer, run `PUBLIC_URL=http://localhost:3000 node dist/index.js http` and use
`http://localhost:3000/mcp`.

The [deployment guide](docs/deployment.md) covers production, including Docker Compose with automatic HTTPS and
Kubernetes.

## Limitations

- **Reading:** LinkedIn doesn't let ordinary apps read your feed, past posts or connections, or other people's profiles
  and comments, except on your [LinkedIn Pages](docs/usage.md#comments-and-pages). Your connections and, in local mode,
  your profile and older posts and comments come from the [data export](docs/usage.md#get-your-data-export) you
  download, or from what the connector published itself.
- **Posting:** no [scheduling](docs/usage.md#text-links-and-tags), Markdown or tagging of people. Only a post's text can
  be [changed later](docs/usage.md#changing-a-post-later).
- **Attachments:** a post has one kind, with [size and format limits](docs/usage.md#attachments). Claude can't pass on
  files attached in the chat: [give a file or a link](docs/usage.md#files-claude-can-use) instead. In remote mode, media
  sent as `data:` URIs is limited to about 20 MB per request.
- **Comments:** Claude can reply or react to a comment whose link you give it. It finds others' comments by itself only
  on a Page you're super admin of.
- **Rate limits:** LinkedIn has daily ones per member and per app, which reset at midnight UTC.

## Troubleshooting

The connector's error messages say how to fix what they report. If you use Claude Code, let `doctor` check your
settings, LinkedIn app, sign-in, folders and data export, which changes nothing:

```sh
npx claude-linkedin-connector@latest doctor
```

It can't read the settings of the Claude Code plugin or the Claude Desktop extension, which keep them to themselves. If you
use one of those, ask Claude "Am I connected to LinkedIn?" instead.

For a remote server, run [`doctor` in its container](docs/deployment.md#checking-it). For the rest:

| Problem | Fix |
|---|---|
| `Node.js 24 or later is required`, or a `SyntaxError` as soon as the connector starts | Install the LTS release from [nodejs.org](https://nodejs.org) and open a new terminal; `node --version` shows the one in use. Then run setup again, or restart Claude |
| LinkedIn shows an error instead of asking you to approve, e.g. that the redirect URI doesn't match | On the app's **Auth** tab, add the exact callback URL (scheme, host, port, path) and check the Client ID |
| After you approve, the browser says that `localhost` can't be reached | The connector runs on another computer than your browser, e.g. over SSH. Paste the whole address of that page into the chat, or into the terminal if you signed in there |
| Signing in again keeps the same LinkedIn account | LinkedIn takes whoever is signed in to linkedin.com in your browser: sign out there first |
| Someone listed in `LINKEDIN_ALLOWED_MEMBERS` by email is refused | An email only matches the account's primary email, once LinkedIn has verified it, and never with [what needs the Community Management API](#tools). Add the member ID they are told instead (also the `member` of the `member_not_allowed` log entry) and restart |
| `Could not reach LinkedIn`, or link previews and linked files fail, on a company network | See [Behind a company proxy](#behind-a-company-proxy) |
| `NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the check of certificates` | Remove that variable where the connector is started, or from your computer's environment. On a company network, set `NODE_EXTRA_CA_CERTS` [instead](#behind-a-company-proxy) |
| Remote connections fail after a restart | Set a fixed `SERVER_SECRET` |
| Some requests fail with `502` behind a proxy or load balancer | Set `KEEP_ALIVE_TIMEOUT` above the proxy's upstream idle timeout ([details](docs/deployment.md#behind-your-own-proxy)) |
| `Too many requests` (429) for everyone at once | The server is behind a proxy without `TRUST_PROXY`, so all clients share one address |

In local mode, the connector also notes which tool calls failed and how, with LinkedIn's ID for the request if it gave one,
but never the text of a post. Claude Desktop keeps that in its `mcp*.log` files, in `~/Library/Logs/Claude` on macOS and
`%APPDATA%\Claude\logs` on Windows. For a remote server, see [its log](docs/deployment.md#monitoring).

If none of this helps, [report the problem](https://github.com/adamw7/claude-linkedin-connector/issues/new/choose). You
can ask questions there too.

## Configuration

Settings are environment variables. The Claude Desktop extension's settings and the options of `setup` cover the common
ones. Elsewhere, set them where the connector is started, such as under `env` in
[Claude's configuration](#other-ways-to-install-locally).

[`.env.example`](.env.example) is a template for a `.env` file, which the connector doesn't load by itself. In a clone,
Node.js does it for the commands you run in a terminal: `node --env-file=.env dist/index.js status`, or `login`,
`doctor` or `http`. For a remote server, Docker Compose loads
[one of its own](docs/deployment.md#docker-compose-with-automatic-https).

### Both modes

| Variable | Default | Description |
|---|---|---|
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | | Your LinkedIn app's Client ID and Primary Client Secret (required, except with `LINKEDIN_ACCESS_TOKEN`) |
| `LINKEDIN_COMMENTS`, `LINKEDIN_PAGES`, `LINKEDIN_LIST_PAGES`, `LINKEDIN_STATISTICS`, `LINKEDIN_PROFILE_STATISTICS`, `LINKEDIN_READ_PAGES` | `false` | `true` turns on [what needs the Community Management API](#tools) |
| `LINKEDIN_SCOPES` | `openid profile email w_member_social`; with one of the six settings above, `r_basicprofile w_member_social` | Permissions to request; also decides which tools are offered. Those six settings add to it |
| `LINKEDIN_ASK_APPROVAL` | `true` | The connector itself [asks for your OK](docs/usage.md#approving-a-post) before it publishes, edits or deletes. `false` leaves asking to Claude (`--no-ask-approval` for `setup`) |
| `LINKEDIN_LANGUAGE` | That of your LinkedIn profile, and of the browser for the pages of a remote server | The language of that question, and of those pages: `de`, `en`, `es`, `fr`, `it`, `nl`, `pl` or `pt` |
| `LINKEDIN_API_VERSION` | `202609` | `LinkedIn-Version` header (YYYYMM); if LinkedIn retires it, the connector uses the closest version it still has |

### Local mode

| Variable | Default | Description |
|---|---|---|
| `LINKEDIN_REDIRECT_URI` | `http://localhost:8723/callback` | Sign-in callback; must match the LinkedIn app exactly |
| `LINKEDIN_TOKEN_FILE` | `token.json` in the [connector's folder](#files-on-your-computer) | Where the token is stored; `posts.json` goes next to it |
| `LINKEDIN_KEYCHAIN` | `true` | Whether to [encrypt the token](#files-on-your-computer) with a key in the system's keychain. `false` for a computer that shares the file with others, such as containers |
| `LINKEDIN_ACCESS_TOKEN` | | Use this token instead of signing in |
| `LINKEDIN_CHECK_UPDATES` | `true` | Look once a day whether a new version is out. Only npm's registry is asked, and told nothing about you |
| `LINKEDIN_FILE_DIRS` | Your Downloads, Desktop and Pictures folders, whatever your system calls them, and in Claude Code the project it runs in | Comma-separated folders local files may be read from, instead of the defaults (list them too to keep them). Symlinks out of them are refused |

### Files on your computer

In local mode, the connector keeps these files in `~/.config/claude-linkedin-connector/` (under `$XDG_CONFIG_HOME`
instead of `~/.config` if set; `%APPDATA%\claude-linkedin-connector\` on Windows), readable only by you:

- `token.json`: the LinkedIn token, which lasts 60 days. Signing out deletes it. Since your last sign-in with version
  0.8 or later, it is encrypted, with a key in the macOS Keychain, in the keyring on Linux (with `secret-tool`, from the
  package `libsecret-tools` or `libsecret`), or by your account's data protection on Windows. A copy, such as one in a
  backup, is then of no use, but programs you run yourself can still ask for the key. Without a keychain, as on many
  servers, the token isn't encrypted; `status` says which it is.
- `posts.json`: the last 1,000 posts and 1,000 comments you published, with their text, what you last changed or deleted
  among your others, and the companies you tagged. Delete it to make the connector forget them.
- `drafts.json`: your [drafts](docs/usage.md#drafts), if you saved any.
- `statistics.json`: the [statistics](docs/usage.md#how-your-posts-did) LinkedIn gave in the past hour, when you last
  asked for some.
- `update.json`: the newest version of the connector, and when that was last looked up.

### Remote mode

| Variable | Default | Description |
|---|---|---|
| `PUBLIC_URL` | | Public origin, e.g. `https://linkedin-mcp.example.com` (required) |
| `SERVER_SECRET` | | At least 32 characters; keep it the same across restarts and replicas. Required unless `PUBLIC_URL` is localhost, where a random one is used |
| `SERVER_SECRET_PREVIOUS` | | The secret used before `SERVER_SECRET`, still accepted while [rotating](docs/deployment.md#rotating-server_secret) |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Listen address (the Docker image uses `0.0.0.0`) |
| `LINKEDIN_ALLOWED_MEMBERS` | | Comma-separated LinkedIn emails or member IDs allowed to connect, or `*` for anyone. With [what needs the Community Management API](#tools), only member IDs. Required unless `PUBLIC_URL` is localhost |
| `OAUTH_ALLOWED_REDIRECT_URIS` | Claude + `loopback` | Exact URIs, path prefixes like `https://host/path/*`, `loopback`, or `*` |
| `ALLOWED_HOSTS` | Any host; with `HOST` at `127.0.0.1`, only that of `PUBLIC_URL` and localhost | Comma-separated host names; requests whose `Host` header names another are refused |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` from proxies: a hop count, `true`, or subnets such as `loopback, 10.0.0.0/8` |
| `RATE_LIMIT_OAUTH` | `60` | Requests per minute per client IP (per /64 network for IPv6) to the OAuth endpoints; `0` disables |
| `RATE_LIMIT_MCP` | `120` | Requests per minute per connected account to `/mcp` (per connection if `LINKEDIN_SCOPES` leaves out `openid`); `0` disables |
| `MEDIA_MEMORY` | `100` | Megabytes of [memory](docs/deployment.md#memory) for the media that all requests load together; more wait their turn |
| `SHUTDOWN_TIMEOUT` | `8` | Seconds to let in-flight requests finish on shutdown |
| `KEEP_ALIVE_TIMEOUT` | `65` | Seconds idle connections stay open; keep it above your proxy's upstream idle timeout |

`LINKEDIN_CLIENT_SECRET`, `SERVER_SECRET` and `SERVER_SECRET_PREVIOUS` can also be read from a file, such as a mounted
Docker or Kubernetes secret: set `LINKEDIN_CLIENT_SECRET_FILE` (and so on) to its path instead. A trailing newline is
ignored.

### Behind a company proxy

If the internet can only be reached through a proxy, set these in the connector's environment, in both modes:

```sh
NODE_USE_ENV_PROXY=1
HTTPS_PROXY=http://proxy.example.com:8080
HTTP_PROXY=http://proxy.example.com:8080
NO_PROXY=localhost,127.0.0.1
```

Without the first, Node.js ignores the others. Link previews and linked files also need Node.js 24.5 or later, and a
computer that can look up the sites' names (DNS) itself, as the connector checks that they don't lead into your network.
A proxy that inspects TLS connections has to support TLS 1.3; add its certificate with
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. The connector doesn't run with `NODE_TLS_REJECT_UNAUTHORIZED=0`, with which
anyone on the network could read your LinkedIn token.

## Development

`npm ci`, then `npm run check` (typecheck and tests). [`docs/development.md`](docs/development.md) covers tests, merging
and releasing; [`docs/architecture.md`](docs/architecture.md) has the code layout and C4 diagrams.
[`CONTRIBUTING.md`](CONTRIBUTING.md) says where to report problems and suggest changes. Report vulnerabilities as
described in [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE)

---

Not affiliated with, endorsed by, or sponsored by LinkedIn. LinkedIn is a trademark of LinkedIn Corporation.
