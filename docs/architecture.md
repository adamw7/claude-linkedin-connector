# Architecture

[C4 diagrams](https://mermaid.js.org/syntax/c4.html) of the connector, from the outside in, then the
[module layering](#module-layering), which [`test/architecture.test.ts`](../test/architecture.test.ts) enforces.

<!-- The order of the shapes and the UpdateRelStyle offsets keep lines and labels apart: look at a diagram rendered after changing it. -->

## Level 1: System context

```mermaid
C4Context
  title System context: LinkedIn connector for Claude

  System_Ext(claude, "Claude", "Claude Desktop, Claude Code, or Claude on the web and mobile; an MCP client")
  Person(member, "LinkedIn member", "Uses Claude and owns a LinkedIn account (and optionally administers LinkedIn Pages)")
  System_Ext(web, "Public web", "Pages linked from posts, and images, documents or videos given by URL")
  System_Ext(linkedin, "LinkedIn", "OAuth 2.0 / OpenID Connect (www.linkedin.com) and REST API (api.linkedin.com)")
  System(connector, "LinkedIn connector", "MCP server with tools to read the profile, publish posts, comment, react, read statistics and LinkedIn Pages, and search LinkedIn's data export")
  System_Ext(npm, "npm registry", "Has the newest version of the connector")

  Rel(member, claude, "Asks, approves")
  Rel(member, linkedin, "Signs in and grants access", "Browser")
  Rel(member, connector, "Finishes sign-in; remote: consents, uploads files", "Browser")
  Rel(claude, connector, "Calls MCP tools", "MCP over stdio or Streamable HTTP")
  Rel(connector, linkedin, "Signs in, calls API", "HTTPS")
  Rel(connector, web, "Fetches link-preview metadata and media", "HTTPS, public addresses only")
  Rel(connector, npm, "Newest version?", "Local mode")

  UpdateRelStyle(member, claude, $offsetX="-35", $offsetY="0")
  UpdateRelStyle(connector, linkedin, $offsetX="-45", $offsetY="-10")
  UpdateRelStyle(connector, npm, $offsetX="-45", $offsetY="-10")
  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Level 2: Containers

Local mode is a process Claude starts on the member's computer; remote mode is a stateless HTTP server that Claude reaches as a
custom connector.

```mermaid
C4Container
  title Containers: local (stdio) and remote (HTTP) modes

  System_Ext(npm, "npm registry", "Newest version")
  System_Ext(web, "Public web", "Link targets, media URLs")
  Person(member, "LinkedIn member")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")
  System_Ext(claude, "Claude", "MCP client")

  System_Boundary(server, "Hosting provider") {
    Container(http, "Remote MCP server", "Node.js 24, Express, Docker", "dist/index.js http|doctor; OAuth 2.1 authorization server, upload page and /mcp endpoint; keeps no database")
  }

  System_Boundary(local, "Member's computer") {
    ContainerDb(tokenFile, "Token, post history and drafts", "JSON, mode 0600", "token.json (encrypted, where there is a keychain), posts.json, drafts.json, statistics.json and update.json in ~/.config/claude-linkedin-connector/")
    Container(stdio, "Local MCP server", "Node.js 24, stdio", "dist/index.js stdio|login|logout|status|doctor|setup; started by Claude Desktop / Claude Code or installed as an .mcpb extension")
    ContainerDb_Ext(files, "Member's files", "Folders in LINKEDIN_FILE_DIRS", "Images, documents and videos to post, and LinkedIn's data export")
    System_Ext(keychain, "System keychain", "macOS Keychain, a Linux keyring or Windows data protection; guards the key to the token")
  }

  Rel(claude, stdio, "Calls tools", "MCP over stdio")
  Rel(claude, http, "Registers, authorizes, calls tools", "OAuth 2.1 + MCP Streamable HTTP")
  Rel(member, stdio, "Completes sign-in redirect", "http://localhost:8723/callback")
  Rel(member, http, "Approves consent screen, uploads files", "HTTPS")
  Rel(stdio, tokenFile, "Reads / writes")
  Rel(stdio, keychain, "Stores / loads the token's key")
  Rel(stdio, files, "Reads")
  Rel(stdio, linkedin, "OAuth + REST", "HTTPS")
  Rel(http, linkedin, "OAuth + REST", "HTTPS")
  Rel(stdio, web, "Fetches previews and media", "HTTPS")
  Rel(http, web, "Fetches previews, media, client metadata documents", "HTTPS")
  Rel(stdio, npm, "Looks for a newer version", "HTTPS")

  UpdateRelStyle(stdio, tokenFile, $offsetX="-30", $offsetY="0")
  UpdateRelStyle(http, linkedin, $offsetX="-35", $offsetY="-30")
  UpdateRelStyle(http, web, $offsetX="-245", $offsetY="-120")
  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

In remote mode the LinkedIn token never touches disk: it is sealed inside the access token the server issues to Claude; see
[how sign-in works](deployment.md#how-sign-in-works).

## Level 3: Components of the local MCP server

```mermaid
C4Component
  title Components: local MCP server (stdio)

  ContainerDb_Ext(files, "Member's files", "Folders in LINKEDIN_FILE_DIRS")
  System_Ext(npm, "npm registry", "Newest version")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")
  System_Ext(keychain, "System keychain", "Guards the key to the token")
  System_Ext(web, "Public web", "Link targets, media URLs")
  System_Ext(claude, "Claude", "MCP client")
  Person(member, "LinkedIn member")
  ContainerDb(tokenFile, "Token, post history and drafts", "JSON")

  Container_Boundary(stdio, "Local MCP server") {
    Component(loopback, "LoopbackLogin", "src/auth/loopback-login.ts", "Temporary localhost listener that receives LinkedIn's redirect")
    Component(store, "TokenStore", "src/auth/token-store.ts", "Persists tokens in the per-user config directory, encrypted with a key that the system's keychain has (src/auth/keychain.ts)")
    Component(safeFetch, "safeFetch", "src/net/safe-fetch.ts", "Outbound fetch that refuses private and loopback addresses, also through a proxy, and unpacks compressed answers")
    Component(localAuth, "LocalAuth", "src/auth/local-auth.ts", "Implements LinkedInAuth: session lookup, token refresh, login in the browser, logout, status")
    Component(client, "LinkedIn clients", "src/linkedin/*", "REST client, OAuth, API version fallback, text escaping, URNs, media (images are converted in a thread of their own), link previews and LinkedIn's data export (Connections.csv, Shares.csv, Comments.csv, the profile's files)")
    Component(updates, "UpdateCheck", "src/auth/updates.ts", "Looks once a day whether a newer version is on npm")
    Component(doctor, "Doctor", "src/doctor.ts", "What the doctor command checks: settings, LinkedIn app, sign-in, keychain, folders and data export")
    Component(mcp, "Connector MCP server", "src/mcp/", "Registers linkedin_* tools for the configured scopes; has the user approve what they publish, change or delete; maps errors to tool results")
    Component(drafts, "Drafts", "src/auth/drafts.ts", "Posts saved for later")
    Component(cli, "CLI / composition root", "src/cli.ts", "Parses the command, creates the other components and wires them together")
    Component(config, "Configuration", "src/config.ts", "Reads LINKEDIN_* environment variables")
    Component(history, "PostHistory", "src/auth/post-history.ts", "Remembers posts and comments published from this computer, posts LinkedIn never confirmed, and changes to others, as LinkedIn doesn't let apps read them; and the companies they tagged")
    Component(statistics, "StatisticsFile", "src/auth/statistics-file.ts", "The statistics LinkedIn gave in the past hour, for all conversations")
  }

  Rel(claude, mcp, "Calls tools", "stdio")
  Rel(member, loopback, "Completes sign-in redirect", "Browser")
  Rel(cli, config, "Loads")
  Rel(cli, mcp, "Starts")
  Rel(cli, doctor, "Runs")
  Rel(doctor, localAuth, "Checks the sign-in")
  Rel(doctor, client, "Tests credentials, looks for data exports")
  Rel(mcp, drafts, "Saves, lists")
  Rel(mcp, statistics, "Keeps, recalls")
  Rel(mcp, updates, "Passes on the notice")
  Rel(mcp, localAuth, "Gets session / starts login")
  Rel(mcp, client, "Posts, comments, reacts, reads statistics and exports")
  Rel(mcp, history, "Records and lists posts, comments")
  Rel(localAuth, loopback, "Runs sign-in")
  Rel(localAuth, store, "Loads / saves token")
  Rel(localAuth, client, "Tokens, profile")
  Rel(loopback, client, "Exchanges the code")
  Rel(store, tokenFile, "Reads / writes")
  Rel(store, keychain, "Stores / loads the key")
  Rel(history, tokenFile, "Reads / writes")
  Rel(drafts, tokenFile, "Reads / writes")
  Rel(statistics, tokenFile, "Reads / writes")
  Rel(updates, tokenFile, "Remembers the last answer")
  Rel(updates, safeFetch, "Asks npm's registry")
  Rel(client, linkedin, "OAuth + REST", "HTTPS")
  Rel(client, files, "Reads media and data exports")
  Rel(client, safeFetch, "Media and preview fetches")
  Rel(safeFetch, web, "Previews and media", "HTTPS")
  Rel(safeFetch, npm, "Newest version", "HTTPS")

  UpdateRelStyle(doctor, client, $offsetX="-140", $offsetY="30")
  UpdateRelStyle(mcp, drafts, $offsetX="-15", $offsetY="0")
  UpdateRelStyle(localAuth, store, $offsetX="5", $offsetY="-25")
  UpdateRelStyle(localAuth, client, $offsetX="-30", $offsetY="0")
  UpdateRelStyle(drafts, tokenFile, $offsetX="-10", $offsetY="-15")
  UpdateRelStyle(updates, safeFetch, $offsetX="5", $offsetY="0")
  UpdateRelStyle(client, linkedin, $offsetX="-35", $offsetY="30")
  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Level 3: Components of the remote MCP server

```mermaid
C4Component
  title Components: remote MCP server (HTTP)

  System_Ext(web, "Public web", "Link targets, media URLs, client metadata")
  Person(member, "LinkedIn member")
  System_Ext(claude, "Claude", "MCP client")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")

  Container_Boundary(http, "Remote MCP server") {
    Component(client, "LinkedIn clients", "src/linkedin/*", "REST client, OAuth, API versions, text, URNs, media (images are converted in a thread of their own), link previews, Connections.csv")
    Component(safeFetch, "safeFetch", "src/net/safe-fetch.ts", "Outbound fetch that refuses private and loopback addresses, also through a proxy, and unpacks compressed answers")
    Component(clients, "ClientRegistry + RedirectPolicy", "src/remote/clients.ts", "Dynamic client registration and client ID metadata documents; redirect URI allow-list")
    Component(mcp, "Connector MCP server", "src/mcp/", "Created per request; the tools of local mode except those for signing in, drafts, the exported profile and what was published before, plus links to the upload page")
    Component(uploads, "Upload page", "src/remote/uploads.ts", "Takes files from the member's browser with the ticket sealed in the link, passes them on to LinkedIn and signs a receipt for each")
    Component(oauth, "OAuth authorization server", "src/remote/oauth-server.ts", "/authorize and /oauth/callback (src/remote/oauth-sign-in.ts), /token and /revoke (src/remote/oauth-tokens.ts), /register; PKCE, single-use codes, refresh tokens where LinkedIn gives them, allowed members, token verifier; ended connections, remembered in memory (src/remote/revocations.ts)")
    Component(connAuth, "ConnectorAuth", "src/remote/connector-auth.ts", "Implements LinkedInAuth from the verified access token's sealed LinkedIn grant")
    Component(logger, "Logger", "src/remote/logger.ts", "Request IDs; JSON-lines request, sign-in, upload, tool-call audit and error logs on stderr")
    Component(crypto, "Sealer", "src/remote/crypto.ts", "Keyed by SERVER_SECRET (and SERVER_SECRET_PREVIOUS while rotating): signs client IDs, consent state and upload receipts; seals codes, access and refresh tokens and upload tickets (AES-256-GCM); gives each account the key for its approval codes")
    Component(config, "Configuration", "src/config.ts", "Reads LINKEDIN_*, PUBLIC_URL, SERVER_SECRET and the server's other environment variables")
    Component(app, "Remote app", "src/remote/app.ts, Express", "Host validation, CORS, OAuth metadata, bearer auth and rate limits (src/remote/rate-limit.ts) on /mcp and OAuth endpoints, turns for large requests (src/remote/large-bodies.ts), memory for media and caches that all requests share, /healthz, and /doctor for the doctor command (src/remote/self-report.ts)")
    Component(doctor, "Server doctor", "src/server-doctor.ts", "What the doctor command checks with the server's settings: address, TLS, host names, secret, proxies and the LinkedIn app")
    Component(pages, "Pages", "src/remote/pages.ts", "Consent, upload and error pages, and the one browsers get at / and /mcp, which says how to add the server to Claude")
    Component(cli, "CLI / composition root", "src/cli.ts", "http command: starts the app and, when stopped, lets requests under way finish (src/remote/shutdown.ts)")
  }

  Rel(claude, app, "Discovery, OAuth, MCP", "HTTPS")
  Rel(member, oauth, "Approves consent", "Browser")
  Rel(member, uploads, "Uploads files", "Browser")
  Rel(cli, config, "Loads")
  Rel(cli, app, "Starts")
  Rel(cli, doctor, "Runs")
  Rel(doctor, app, "Tests", "HTTPS")
  Rel(doctor, crypto, "Seals the ticket for /doctor")
  Rel(app, oauth, "Routes OAuth, verifies bearer tokens")
  Rel(app, mcp, "Creates per request")
  Rel(app, connAuth, "Creates from auth info")
  Rel(app, uploads, "Routes /upload")
  Rel(app, crypto, "Derives keys for approval codes")
  Rel(app, logger, "Requests, errors, tool-call audit")
  Rel(app, pages, "Renders")
  Rel(oauth, logger, "Sign-ins, refused requests")
  Rel(oauth, clients, "Looks up / registers clients")
  Rel(oauth, crypto, "Signs and seals state, codes, tokens")
  Rel(oauth, pages, "Renders")
  Rel(oauth, client, "Exchanges code, renews tokens, reads member profile")
  Rel(clients, crypto, "Signs client IDs")
  Rel(clients, safeFetch, "Gets metadata")
  Rel(uploads, oauth, "Still connected?")
  Rel(uploads, crypto, "Seals tickets, signs receipts")
  Rel(uploads, pages, "Renders")
  Rel(uploads, logger, "Uploads")
  Rel(uploads, client, "Uploads media")
  Rel(connAuth, oauth, "Ends tokens LinkedIn rejects")
  Rel(mcp, connAuth, "Gets session")
  Rel(mcp, uploads, "Links, receipts")
  Rel(mcp, client, "Posts, comments, reacts, reads statistics and Pages")
  Rel(client, linkedin, "OAuth + REST", "HTTPS")
  Rel(client, safeFetch, "Media, previews")
  Rel(safeFetch, web, "Previews, media, metadata", "HTTPS")

  UpdateRelStyle(claude, app, $offsetX="-55", $offsetY="-40")
  UpdateRelStyle(member, uploads, $offsetX="5", $offsetY="25")
  UpdateRelStyle(doctor, crypto, $offsetX="5", $offsetY="-15")
  UpdateRelStyle(app, oauth, $offsetX="-155", $offsetY="55")
  UpdateRelStyle(app, mcp, $offsetX="0", $offsetY="45")
  UpdateRelStyle(app, uploads, $offsetX="5", $offsetY="45")
  UpdateRelStyle(oauth, logger, $offsetX="30", $offsetY="-5")
  UpdateRelStyle(clients, crypto, $offsetX="5", $offsetY="-100")
  UpdateRelStyle(clients, safeFetch, $offsetX="-35", $offsetY="0")
  UpdateRelStyle(uploads, oauth, $offsetX="-40", $offsetY="0")
  UpdateRelStyle(uploads, crypto, $offsetX="-105", $offsetY="-15")
  UpdateRelStyle(uploads, logger, $offsetX="5", $offsetY="25")
  UpdateRelStyle(uploads, client, $offsetX="5", $offsetY="15")
  UpdateRelStyle(mcp, uploads, $offsetX="-30", $offsetY="0")
  UpdateRelStyle(client, safeFetch, $offsetX="-40", $offsetY="0")
  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Module layering

The code in `src/`, bottom to top; each layer may import only from layers below it, be it lazily, by a re-export or only a
type. The test reads the layers from this table and the one in [`CLAUDE.md`](../CLAUDE.md): add a module that is in none of
their folders to both.

| Layer | Modules | Notes |
|---|---|---|
| Leaf | `errors.ts`, `version.ts`, `html.ts`, `paths.ts`, `user-folders.ts`, `json.ts`, `encryption.ts` | No project imports |
| Network | `net/` | `safeFetch` refuses private and loopback addresses; no LinkedIn or MCP knowledge |
| LinkedIn | `linkedin/` | REST client (`client.ts`: the endpoints; `rest.ts`: how requests are sent, tried again and answered), OAuth, API versions, text escaping, link previews, media (`media.ts`: what a file is by its content in `formats.ts`, the files on the user's computer in `local-files.ts`), the data export, text search (`search-text.ts`); the only code allowed to call the global `fetch`. `images.ts` converts each image in a thread of its own (`image-worker.ts`, with WebAssembly codecs); `kept-media.ts` keeps the results (`converted-images.ts`) and the files behind links (`downloads.ts`) for a while |
| Local auth, config | `auth/`, `config.ts` | Token storage, post history, drafts, statistics kept for a while, browser sign-in and the check for a new version; environment variables |
| MCP | `mcp/` | Transport agnostic, so of `auth/` it loads only what both modes need (`hints.ts`, `member.ts`), and types. The tools in `tools/`, put together by `server.ts`, on what `toolkit.ts` gives them: running a call, the member's client, acting as them or a Page, uploads. Approval by the user (`approval.ts`: in Claude's app, or by a code Claude passes on where the app can't ask) in their language (`wording/`), ready-made requests (`prompts.ts`), what Claude is to do about a result (`advice.ts`), counting how posts did (`post-statistics.ts`), memory for media (`media-budget.ts`) |
| Remote | `remote/` | HTTP app, OAuth authorization server, client registration, upload page, logging, rate limits, turns for large requests; the only code allowed to use Express; never loads local sign-in or token storage, even through `mcp/` |
| Diagnosis | `doctor.ts`, `server-doctor.ts` | What `doctor` checks: all layers of local mode; and a remote server, from outside (`net/probe.ts`) and, with its secret, by its own account (`remote/self-report.ts`) |
| Composition root | `cli.ts` | CLI (`stdio`, `http`, `login`, `logout`, `status`, `doctor`, and `setup`, which runs `scripts/setup-claude-code.mjs`); imported only by `index.ts` |
| Entry | `index.ts` | Loads the CLI, or says which Node.js version it needs; imports nothing statically that an older one can't load |
