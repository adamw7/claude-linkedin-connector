# Architecture

[C4 diagrams](https://mermaid.js.org/syntax/c4.html) of the connector, from the outside in, then the
[module layering](#module-layering), which [`test/architecture.test.ts`](../test/architecture.test.ts) enforces.

## Level 1: System context

```mermaid
C4Context
  title System context: LinkedIn connector for Claude

  Person(member, "LinkedIn member", "Uses Claude and owns a LinkedIn account (and optionally administers LinkedIn Pages)")

  System_Ext(claude, "Claude", "Claude Desktop, Claude Code, or Claude on the web and mobile; an MCP client")
  System(connector, "LinkedIn connector", "MCP server that exposes LinkedIn profile, posting, commenting and reaction tools")
  System_Ext(linkedin, "LinkedIn", "OAuth 2.0 / OpenID Connect (www.linkedin.com) and REST API (api.linkedin.com)")
  System_Ext(web, "Public web", "Pages linked from posts, and images, documents or videos given by URL")

  Rel(member, claude, "Asks to read profile, publish, edit, comment, react")
  Rel(member, linkedin, "Signs in and grants access", "Browser")
  Rel(claude, connector, "Calls MCP tools", "MCP over stdio or Streamable HTTP")
  Rel(connector, linkedin, "Exchanges OAuth codes, calls REST API", "HTTPS")
  Rel(connector, web, "Fetches link-preview metadata and media", "HTTPS, public addresses only")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Level 2: Containers

Local mode is a process Claude starts on the member's computer; remote mode is a stateless HTTP server that Claude reaches as a
custom connector.

```mermaid
C4Container
  title Containers: local (stdio) and remote (HTTP) modes

  Person(member, "LinkedIn member")
  System_Ext(claude, "Claude", "MCP client")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")
  System_Ext(web, "Public web", "Link targets, media URLs")

  System_Boundary(local, "Member's computer") {
    Container(stdio, "Local MCP server", "Node.js 24, stdio", "dist/index.js stdio|login|logout|status|doctor|setup; started by Claude Desktop / Claude Code or installed as an .mcpb extension")
    ContainerDb(tokenFile, "Token, post history and drafts", "JSON, mode 0600", "token.json, posts.json, drafts.json and update.json in ~/.config/claude-linkedin-connector/")
  }

  System_Boundary(server, "Hosting provider") {
    Container(http, "Remote MCP server", "Node.js 24, Express, Docker", "dist/index.js http; OAuth 2.1 authorization server plus /mcp endpoint; keeps no database")
  }

  Rel(claude, stdio, "Calls tools", "MCP over stdio")
  Rel(claude, http, "Registers, authorizes, calls tools", "OAuth 2.1 + MCP Streamable HTTP")
  Rel(member, stdio, "Completes sign-in redirect", "http://localhost:8723/callback")
  Rel(member, http, "Approves consent screen, uploads files", "HTTPS")
  Rel(stdio, tokenFile, "Reads / writes LinkedIn tokens and published posts")
  Rel(stdio, linkedin, "OAuth + REST", "HTTPS")
  Rel(http, linkedin, "OAuth + REST", "HTTPS")
  Rel(stdio, web, "Fetches previews and media", "HTTPS")
  Rel(http, web, "Fetches previews, media, client metadata documents", "HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="2")
```

In remote mode the LinkedIn token never touches disk: it is sealed inside the access token the server issues to Claude; see
[how sign-in works](deployment.md#how-sign-in-works).

## Level 3: Components of the local MCP server

```mermaid
C4Component
  title Components: local MCP server (stdio)

  System_Ext(claude, "Claude", "MCP client")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")
  System_Ext(web, "Public web")
  ContainerDb(tokenFile, "Token, post history and drafts", "JSON")

  Container_Boundary(stdio, "Local MCP server") {
    Component(cli, "CLI / composition root", "src/cli.ts", "Parses the command and wires everything together")
    Component(config, "Configuration", "src/config.ts", "Reads LINKEDIN_* environment variables")
    Component(mcp, "Connector MCP server", "src/mcp/", "Registers linkedin_* tools for the configured scopes; has the user approve what they publish, change or delete; maps errors to tool results")
    Component(localAuth, "LocalAuth", "src/auth/local-auth.ts", "Implements LinkedInAuth: session lookup, token refresh, login, logout, status")
    Component(loopback, "LoopbackLogin", "src/auth/loopback-login.ts", "Temporary localhost listener that receives LinkedIn's redirect")
    Component(store, "TokenStore", "src/auth/token-store.ts", "Persists tokens in the per-user config directory, encrypted with a key that the system's keychain has (src/auth/keychain.ts)")
    Component(history, "PostHistory", "src/auth/post-history.ts", "Remembers posts and comments published from this computer, posts LinkedIn never confirmed, and changes to others, as LinkedIn doesn't let apps read them; and the companies they tagged")
    Component(drafts, "Drafts", "src/auth/drafts.ts", "Posts saved for later")
    Component(updates, "UpdateCheck", "src/auth/updates.ts", "Looks once a day whether a newer version is on npm")
    Component(client, "LinkedIn clients", "src/linkedin/*", "REST client, OAuth, API version fallback, text escaping, URNs, media, link previews and LinkedIn's data export (Connections.csv, Shares.csv, Comments.csv, the profile's files)")
    Component(safeFetch, "safeFetch", "src/net/safe-fetch.ts", "Outbound fetch that refuses private and loopback addresses, also through a proxy, and unpacks compressed answers")
  }

  Rel(claude, mcp, "Calls tools", "stdio")
  Rel(cli, config, "Loads")
  Rel(cli, mcp, "Creates")
  Rel(cli, localAuth, "Creates")
  Rel(cli, history, "Creates")
  Rel(cli, drafts, "Creates")
  Rel(cli, updates, "Creates")
  Rel(mcp, drafts, "Saves, lists, deletes")
  Rel(drafts, tokenFile, "Reads / writes")
  Rel(updates, safeFetch, "Asks npm's registry")
  Rel(mcp, localAuth, "Gets session / starts login")
  Rel(mcp, client, "Posts, comments, reacts")
  Rel(mcp, history, "Records and lists published posts")
  Rel(localAuth, loopback, "Runs sign-in")
  Rel(localAuth, store, "Loads / saves token")
  Rel(store, tokenFile, "Reads / writes")
  Rel(history, tokenFile, "Reads / writes")
  Rel(localAuth, client, "Refreshes token, reads profile")
  Rel(client, linkedin, "HTTPS")
  Rel(client, safeFetch, "Media and preview fetches")
  Rel(safeFetch, web, "HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Level 3: Components of the remote MCP server

```mermaid
C4Component
  title Components: remote MCP server (HTTP)

  Person(member, "LinkedIn member")
  System_Ext(claude, "Claude", "MCP client")
  System_Ext(linkedin, "LinkedIn", "OAuth + REST API")
  System_Ext(web, "Public web")

  Container_Boundary(http, "Remote MCP server") {
    Component(app, "Remote app", "src/remote/app.ts, Express", "Host validation, CORS, OAuth metadata, bearer auth and rate limits (src/remote/rate-limit.ts) on /mcp and OAuth endpoints, turns for large requests (src/remote/large-bodies.ts), /healthz")
    Component(logger, "Logger", "src/remote/logger.ts", "Request IDs; JSON-lines request, sign-in, tool-call audit and error logs on stderr")
    Component(oauth, "OAuth authorization server", "src/remote/oauth-server.ts", "/register, /authorize, /oauth/callback, /token, /revoke; PKCE, single-use codes, token verifier; ended connections, remembered in memory")
    Component(clients, "ClientRegistry + RedirectPolicy", "src/remote/clients.ts", "Dynamic client registration and client ID metadata documents; redirect URI allow-list")
    Component(crypto, "Sealer", "src/remote/crypto.ts", "Keyed by SERVER_SECRET (and SERVER_SECRET_PREVIOUS while rotating): signs client IDs and consent state; seals codes and access tokens (AES-256-GCM); gives each account the key for its approval codes")
    Component(pages, "Pages", "src/remote/pages.ts", "Consent, upload and error pages, and the one browsers get at / and /mcp, which says how to add the server to Claude")
    Component(uploads, "Upload page", "src/remote/uploads.ts", "Takes files from the member's browser with the ticket sealed in the link, passes them on to LinkedIn and signs a receipt for each")
    Component(connAuth, "ConnectorAuth", "src/remote/connector-auth.ts", "Implements LinkedInAuth from the verified access token's sealed LinkedIn grant")
    Component(mcp, "Connector MCP server", "src/mcp/", "Same tools as local mode except sign-in and post history, created per request")
    Component(client, "LinkedIn clients", "src/linkedin/*", "REST client, OAuth, API versions, text, URNs, media, link previews, Connections.csv")
    Component(safeFetch, "safeFetch", "src/net/safe-fetch.ts", "Outbound fetch that refuses private and loopback addresses, also through a proxy, and unpacks compressed answers")
  }

  Rel(claude, app, "Discovery, OAuth, MCP", "HTTPS")
  Rel(member, oauth, "Approves consent", "Browser")
  Rel(app, oauth, "Routes OAuth, verifies bearer tokens")
  Rel(app, mcp, "Creates per request")
  Rel(app, connAuth, "Creates from auth info")
  Rel(member, uploads, "Uploads files", "Browser")
  Rel(app, uploads, "Routes /upload")
  Rel(uploads, crypto, "Seals tickets, signs receipts")
  Rel(uploads, client, "Uploads media")
  Rel(app, logger, "Requests, errors, tool-call audit")
  Rel(app, pages, "Renders")
  Rel(oauth, logger, "Sign-ins, refused requests")
  Rel(oauth, clients, "Looks up / registers clients")
  Rel(oauth, crypto, "Signs and seals state, codes, tokens")
  Rel(oauth, pages, "Renders")
  Rel(oauth, client, "Exchanges code, reads member profile")
  Rel(clients, crypto, "Signs client IDs")
  Rel(clients, safeFetch, "Fetches metadata documents")
  Rel(mcp, connAuth, "Gets session")
  Rel(mcp, client, "Posts, comments, reacts")
  Rel(client, linkedin, "HTTPS")
  Rel(client, safeFetch, "Media and preview fetches")
  Rel(safeFetch, web, "HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Module layering

The code in `src/`, bottom to top; each layer may import only from layers below it.

| Layer | Modules | Notes |
|---|---|---|
| Leaf | `errors.ts`, `version.ts`, `html.ts`, `paths.ts`, `user-folders.ts`, `json.ts` | No project imports |
| Network | `net/` | `safeFetch` refuses private and loopback addresses; no LinkedIn or MCP knowledge |
| LinkedIn | `linkedin/` | REST client, OAuth, text escaping, media, converting images (`images.ts`, each in a thread of its own, `image-worker.ts`, with WebAssembly codecs; `converted-images.ts` keeps the results for a while, and `downloads.ts` the files behind links, both in `kept-media.ts`), link previews, API versions, the data export (`Connections.csv`, `Shares.csv`, `Comments.csv`, the profile's files); the only code allowed to call the global `fetch` |
| Local auth, config | `auth/`, `config.ts` | Token storage, post history, drafts, browser sign-in and the check for a new version; environment variables |
| MCP | `mcp/` | Tools (`server.ts` puts those in `tools/` together, on what `toolkit.ts` gives them: running a call, the signed-in member's client, acting as them or a Page, and uploads, each in a file of its own), approval by the user (`approval.ts`: in Claude's app, or by a code Claude passes on where the app can't ask), in the language of their LinkedIn profile, `wording/`), ready-made requests (`prompts.ts`), memory for media (`media-budget.ts`); transport agnostic |
| Remote | `remote/` | HTTP app, OAuth authorization server, client registration, upload page, logging, rate limits, turns for large requests; the only code allowed to use Express; never uses local token storage |
| Diagnosis | `doctor.ts`, `server-doctor.ts` | What `doctor` looks at, on all layers of local mode; and of a remote server, which it asks from outside (`net/probe.ts`) and, with its secret, about itself (`remote/self-report.ts`) |
| Composition root | `cli.ts` | CLI (`stdio`, `http`, `login`, `logout`, `status`, `doctor`, and `setup`, which runs `scripts/setup-claude-code.mjs`); imported only by `index.ts` |
| Entry | `index.ts` | What `dist/index.js` starts: loads the CLI, or says which Node.js version it needs when an older one can't; imports nothing statically that could fail there |
