# Deploying the remote server

How to run the connector in production as a remote MCP server, a custom connector in Claude. The README says how to
[add it to Claude](../README.md#remote-server) and lists [every setting](../README.md#configuration). You need:

- a [LinkedIn app](../README.md#quick-start) with `https://<your-domain>/oauth/callback` among its redirect URLs;
- a domain name, served over HTTPS;
- somewhere to run a container: a VM with Docker, Kubernetes, or a container platform.

**Set it up:** [checklist](#checklist) · [the image](#the-image) ·
[Docker Compose](#docker-compose-with-automatic-https) · [Kubernetes](#kubernetes) · [other platforms](#other-platforms)
· [behind your own proxy](#behind-your-own-proxy)

**Run it:** [checking it](#checking-it) · [how sign-in works](#how-sign-in-works) · [the upload page](#the-upload-page)
· [rotating the secret](#rotating-server_secret) · [updating and scaling](#updating-and-scaling) · [memory](#memory) ·
[monitoring](#monitoring)

## Checklist

| | Why |
|---|---|
| `PUBLIC_URL` is the `https://` origin Claude connects to | Tokens are issued for `<PUBLIC_URL>/mcp`; nothing else is accepted |
| `SERVER_SECRET` is at least 32 random characters, the same on every replica, and stored as a secret | It seals every token |
| `LINKEDIN_ALLOWED_MEMBERS` lists who may connect | With `*`, anyone who finds the URL could post through your LinkedIn app |
| `ALLOWED_HOSTS` is your domain | Rejects requests for other host names (DNS rebinding) |
| `TRUST_PROXY` is the number of proxies in front | Rate limits and logs then see client addresses instead of the proxy's |
| `KEEP_ALIVE_TIMEOUT` is above your [proxy's](#behind-your-own-proxy) upstream idle timeout | Otherwise some requests fail with 502 |
| The container may use 1 GB of memory | Enough for the default [`MEDIA_MEMORY`](#memory) |
| Health checks use `GET /healthz` | It answers `{"status":"ok"}` whatever the `Host` header, without calling LinkedIn, so an outage there won't restart your containers |
| The orchestrator's stop grace period is above `SHUTDOWN_TIMEOUT` (8 s) | Uploads in flight get to finish |
| stderr is collected | It has the [logs](#monitoring), with the audit trail of tool calls |

## The image

Each release publishes `ghcr.io/adamw7/claude-linkedin-connector` for `linux/amd64` and `linux/arm64`, with an SBOM and
build provenance, tagged `<version>` (e.g. `0.9.0`; pin this in production), `<major.minor>` and `latest`. It runs
`node dist/index.js http` as the unprivileged user 1000 on port 3000 (`PORT`), writes nothing to disk (so a read-only
root file system works) and has a Docker `HEALTHCHECK`. To build it yourself, run
`docker build -t claude-linkedin-connector .` in a clone.

## Docker Compose with automatic HTTPS

[`deploy/`](../deploy) runs the connector behind [Caddy](https://caddyserver.com), which gets and renews its HTTPS
certificate by itself. On a machine with Docker that your domain's DNS points at, with ports 80 and 443 open to the
internet:

```sh
git clone https://github.com/adamw7/claude-linkedin-connector.git
cd claude-linkedin-connector/deploy
cp .env.example .env && chmod 600 .env
# Fill in .env: DOMAIN, LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, SERVER_SECRET, LINKEDIN_ALLOWED_MEMBERS
docker compose up -d
docker compose logs -f connector
```

Then add `https://<DOMAIN>/mcp` to Claude. Opened in a browser, that address shows how, if the server is reachable. Only
Caddy is published on the host, and it accepts TLS 1.3 only; the connector runs read-only and without capabilities.

- **To update**, set `CONNECTOR_IMAGE` in `.env` to the new version (or keep `latest`) and run
  `docker compose pull && docker compose up -d`.
- **For your own build**, run `docker build -t claude-linkedin-connector ..` in `deploy/` and set
  `CONNECTOR_IMAGE=claude-linkedin-connector`.

## Kubernetes

Two replicas behind an Ingress that terminates TLS. Adjust the image version, domain and member list:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: linkedin-connector
type: Opaque
stringData:
  LINKEDIN_CLIENT_SECRET: your-client-secret
  SERVER_SECRET: your-generated-secret # openssl rand -base64 32
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: linkedin-connector
spec:
  replicas: 2
  selector:
    matchLabels:
      app: linkedin-connector
  template:
    metadata:
      labels:
        app: linkedin-connector
    spec:
      terminationGracePeriodSeconds: 15 # above SHUTDOWN_TIMEOUT
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: connector
          image: ghcr.io/adamw7/claude-linkedin-connector:0.9.0 # the release you deploy
          ports:
            - name: http
              containerPort: 3000
          env:
            - name: PUBLIC_URL
              value: https://linkedin-mcp.example.com
            - name: ALLOWED_HOSTS
              value: linkedin-mcp.example.com
            - name: LINKEDIN_CLIENT_ID
              value: your-client-id
            - name: LINKEDIN_ALLOWED_MEMBERS
              value: you@example.com
            - name: TRUST_PROXY
              value: '1' # the ingress controller
          envFrom:
            - secretRef:
                name: linkedin-connector
          readinessProbe:
            httpGet:
              path: /healthz
              port: http
          livenessProbe:
            httpGet:
              path: /healthz
              port: http
          resources:
            requests:
              cpu: 50m
              memory: 128Mi
            limits:
              memory: 1Gi # mostly media uploads in flight; see Memory below
          securityContext:
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
            capabilities:
              drop: [ALL]
---
apiVersion: v1
kind: Service
metadata:
  name: linkedin-connector
spec:
  selector:
    app: linkedin-connector
  ports:
    - name: http
      port: 80
      targetPort: http
```

Point an Ingress for your domain at the Service on port 80, set up as [below](#behind-your-own-proxy). For
ingress-nginx, raise the body limit of 1 MB with the annotation `nginx.ingress.kubernetes.io/proxy-body-size: 100m`. To
accept TLS 1.3 only, set `ssl-protocols: "TLSv1.3"` in the controller's ConfigMap, which applies to every Ingress it
serves.

## Other platforms

Any platform that runs a container behind an HTTPS URL works, such as Fly.io, Render, Railway, Cloud Run or Azure
Container Apps. Go by the [checklist](#checklist), keep the secrets in the platform's secret store, and set `PORT` if it
expects a port other than 3000. The server keeps no state, so scaling to zero is fine.

## Behind your own proxy

Have a reverse proxy or load balancer other than the Caddy of [`deploy/`](../deploy)

- pass the original `Host` header through and set `X-Forwarded-For`;
- accept TLS 1.3 only, as the connector's own outbound connections do (in nginx: `ssl_protocols TLSv1.3`);
- let request bodies through uncompressed and with their `Content-Length`, up to 30 MB on `/mcp` (media sent inline) and
  100 MB on `/upload` ([the upload page](#the-upload-page)): without one, the server refuses those on `/upload`, and
  those of more than 256 KB on `/mcp`;
- keep idle connections to the server open for less than `KEEP_ALIVE_TIMEOUT` (65 s by default):

  | Proxy | Its default | What to do |
  |---|---|---|
  | nginx, AWS load balancers | 60 s | Nothing |
  | Caddy | 2 minutes | Lower it, as [`deploy/Caddyfile`](../deploy/Caddyfile) does |
  | Google Cloud load balancers | 10 minutes | Set `KEEP_ALIVE_TIMEOUT=620` |

If `PUBLIC_URL` has no port, the server tells browsers to open its domain over HTTPS only, for a year
(`Strict-Transport-Security`), on all ports. So give it a domain of its own, or have your proxy remove that header.

If the server itself reaches the internet only through a proxy, see
[Behind a company proxy](../README.md#behind-a-company-proxy).

## Checking it

`doctor` looks at a server the way Claude reaches it, and says what to fix. It changes nothing and signs nobody in. Run
it in the server's container, where it has the same settings:

```sh
docker compose exec connector node dist/index.js doctor                 # in deploy/
kubectl exec deploy/linkedin-connector -- node dist/index.js doctor     # on Kubernetes
```

It checks that

- the settings are complete, and LinkedIn accepts the Client ID and Client Secret;
- the connector answers at `PUBLIC_URL`, with a certificate Claude accepts and over TLS 1.3, and was started with that
  address;
- your proxy refuses TLS 1.2;
- your proxy passes on the `Host` header and all paths, and lets a request with a photo in it through;
- all replicas have the same `SERVER_SECRET` and version;
- `TRUST_PROXY` is the number of proxies there are: with fewer, all clients share one rate limit, and with more, anyone
  can get around it.

For the last two, it asks the server at `/doctor`, which answers only whoever has its `SERVER_SECRET`. If the server
can't reach its own public address, run the same image with the same settings on another computer, with
`node dist/index.js doctor` as its command.

## How sign-in works

The server is its own small OAuth 2.1 authorization server, as Claude expects of a custom connector, and leaves the
sign-in itself to LinkedIn:

- **Connecting:** Claude registers through dynamic client registration (or a client ID metadata document), then sends
  you to `/authorize`, whose consent screen names the application and where it will redirect, and then to LinkedIn.
  Codes require PKCE (S256), expire after 5 minutes and are single-use.
- **Tokens:** the server encrypts LinkedIn's token with `SERVER_SECRET` (AES-256-GCM) inside the access token it issues
  to Claude for `/mcp`, and never stores it. So any replica with the same secret can serve any request.
- **Who may connect:** by default only Claude's callback URLs and localhost redirects may register, and only the
  accounts in `LINKEDIN_ALLOWED_MEMBERS` can connect. The list is checked on every request, so removing someone (and
  restarting) cuts them off. Anyone refused is told their member ID, which linkedin.com shows nowhere, to have it added.
  An email only matches an account's primary email, once LinkedIn has verified it.
  With [what needs the Community Management API](../README.md#tools) turned on, LinkedIn tells no email addresses: list
  member IDs. Someone who isn't on the list is told theirs when they try to connect.
- **Reconnecting:** Claude asks you to reconnect when the access token expires with LinkedIn's, after at most 60 days,
  or when LinkedIn stops accepting it earlier, e.g. because you removed the app's access: the call that finds out fails,
  and later requests get `401`. Approved partners' apps get refresh tokens from LinkedIn, with which Claude renews the
  connection by itself for up to a year: the server encrypts LinkedIn's inside one of its own, replaced at every use.
- **Ending a connection:** a client can do so at `/revoke` (RFC 7009). The server remembers that in memory only, so
  another replica, or the server after a restart, still accepts the token (or renews it). To cut someone off for good,
  take them off `LINKEDIN_ALLOWED_MEMBERS`, or change `SERVER_SECRET` for everyone. LinkedIn's own token inside, which
  the client can't read, stays valid until it expires or you remove the app's access on LinkedIn: apps have no
  documented way to revoke one.

## The upload page

As a remote server can't read files on people's devices, nor Claude pass on what is attached to a chat,
`linkedin_get_upload_link` gives them a link to `<PUBLIC_URL>/upload`. The server checks the files they pick there and
passes them straight on to LinkedIn.

- **It is in the language of the browser**, or the one `LINKEDIN_LANGUAGE` names, as is the consent screen. Only what is
  wrong with a file is said in English.
- **The server keeps nothing.** The LinkedIn token is sealed with `SERVER_SECRET` in the link, so any replica can take
  the files.
- **The link works for 30 minutes**, or until the client [ends the connection](#how-sign-in-works) or the member is
  taken off `LINKEDIN_ALLOWED_MEMBERS`. Whoever has it can upload files to that member's LinkedIn account, but neither
  publish nor read anything.
- **It stays out of your logs.** The sealed part follows a `#`, which browsers don't send; the page sends it in the
  header `X-Upload-Ticket`, which you shouldn't log.
- **For each file, people get a receipt** to paste into the chat, signed for their account and the file's name: nobody
  else can use it.

## Rotating `SERVER_SECRET`

Changing `SERVER_SECRET` outright disconnects everyone, which is what you want if it leaked. To rotate it without that:

1. On every replica, set `SERVER_SECRET_PREVIOUS` to the current secret and `SERVER_SECRET` to a new one
   (`openssl rand -base64 32`). What was issued before keeps working.
2. After 60 days, the longest an access token lives, remove `SERVER_SECRET_PREVIOUS`. For clients that registered before
   the rotation, Claude then can't renew the connection, and reconnecting shows "Unknown application": remove the
   connector in Claude and add it again.

## Updating and scaling

**To update**, look in the [changelog](../CHANGELOG.md) for changes that need action, pull the new version and restart;
rolling updates are fine. On `SIGTERM` the server finishes the requests in flight, for up to `SHUTDOWN_TIMEOUT` seconds.

**To scale**, run any number of replicas with the same `SERVER_SECRET` behind a load balancer, without sticky sessions.
Each keeps these to itself, in memory:

- **The [statistics](../README.md#tools) LinkedIn gave in the past hour**, so another may ask LinkedIn for the same
  again.
- **Rate limits**, so each allows the full `RATE_LIMIT_OAUTH` and `RATE_LIMIT_MCP`. Over the limit, the server answers
  `429` with `Retry-After`.
- **The files behind links and the photos it converted of the past ten minutes**, for each account apart, so another
  downloads and converts them again.
- **Which authorization codes were used.** A stolen code still can't be used without the PKCE verifier only the client
  has.
- **Which refresh tokens were replaced.** One that comes back more than a minute after its use, as if somebody had
  copied it, ends the connection, but only on the replica that replaced it.
- **Which connections were ended** at [`/revoke`](#how-sign-in-works).

## Memory

The server keeps a post's media in memory until it is uploaded to LinkedIn: up to 100 MB per post, and images and
documents twice while they are being sent. `MEDIA_MEMORY` (100 MB by default) limits that for all requests together.
Others wait up to 20 seconds for their turn, and are then told that the connector is busy and that nothing was
published.

**Files on their way from [the upload page](#the-upload-page)** have 150 MB of their own, as they can take minutes over a
slow connection: posts made in Claude never wait for them, and only the copy of an image or document that is made to send
it on counts for `MEDIA_MEMORY`. One account can have 100 MB of them under way, so that there is always some left for
others. A file of which nothing comes for 30 seconds is given up.

**Give the container about 900 MB more than `MEDIA_MEMORY`**, and raise both if people often post large videos at the
same time. The rest is for

- Node.js itself, which frees what it has sent only a little later;
- one image at a time that is converted (HEIC or WebP of up to 12 megapixels, AVIF of up to 8) or made smaller for
  Claude to look at, which takes up to 375 MB for some seconds, or 800 MB for an AVIF image that is partly see-through
  and keeps its colors in full (4:4:4). One that would take more, whatever size it says it has, is refused;
- up to 50 MB of files behind links and of converted photos, kept until their post is published, or for ten minutes
  after their last use, so that publishing doesn't download and convert those of the preview again.

[`deploy/`](../deploy) limits it to 1 GB, which `CONNECTOR_MEMORY` in `.env` changes. With the defaults, 14 posts at
once with a video of 95 MB each, 25 accounts sending 25 MB inline and 6 uploading 95 MB on the page took up to 760 MB.

**Files sent inline**, in the request itself, have a limit of their own: requests of more than 256 KB are only read
while those under way have at most 40 MB together. Others wait up to 20 seconds and then get `503`, and an account that
has 30 MB under way or waiting gets `429` for more, so that one that sends slowly leaves room for others.

## Monitoring

The server writes one JSON object per line to stderr, with `time`, `level` (`info`, `warn`, `error`) and `event`:

| Event | Level | Meaning |
|---|---|---|
| `listening` / `start_failed`, `listen_failed` | info / error | Started, with the MCP URL and the LinkedIn redirect URL to register; or not, as a setting is missing or wrong (`message`) or the port couldn't be opened |
| `warning` | warn | Something to look at, e.g. LinkedIn retired the configured API version and the server switched to the closest one it still has |
| `http_request` | info, error for 5xx | One per request except health checks: method, path, status, duration, client IP, the `member` if signed in, request ID; `aborted` if the client left before the answer was complete, e.g. as a tool call took too long (without a status if it hadn't begun) |
| `host_refused` | warn | A request got `403` as its `Host` header, `host`, is not in `ALLOWED_HOSTS`. If every request does, your proxy sends a name of its own instead |
| `member_authorized` / `member_not_allowed` | info / warn | Someone finished connecting, or was refused by `LINKEDIN_ALLOWED_MEMBERS`: add the `member` ID to let them in, or without one, see `linkedin_userinfo_failed` |
| `member_disconnected` | info | A client ended someone's connection at `/revoke` |
| `member_renewed` | info | LinkedIn renewed someone's connection |
| `linkedin_refresh_failed` | warn | LinkedIn didn't renew a connection. After `invalid_request` or `invalid_grant`, Claude asks the member to reconnect; after anything else, such as a network failure, it can try again |
| `linkedin_token_rejected` | warn | LinkedIn no longer accepts someone's token; Claude asks them to reconnect |
| `file_uploaded` / `upload_failed` | info / warn | A file was uploaded on the [upload page](#the-upload-page), or refused: its kind and size, the member and the kind of failure |
| `tool_call` | info, warn if it failed | Audit trail: who called which tool, and how it went; see [below](#tool-calls) |
| `oauth_refused` | warn | The connector refused a sign-in request: path, error code, usually the reason, and the client if it is a known one. `invalid_token` on `/mcp` means an access token that no longer counts, and whose (`member`): its connection has ended, the member is no longer allowed or, without a `member`, it can't be read, e.g. as `SERVER_SECRET` was changed. A `401` there without this entry means no token yet, an expired one, or one from before `PUBLIC_URL` was changed. `invalid_redirect_uri` on `/register` means an app whose address isn't in `OAUTH_ALLOWED_REDIRECT_URIS`; `invalid_client` on `/authorize` often one registered under an earlier `SERVER_SECRET` |
| `client_metadata_failed` | warn | The server refused an app as unknown, as it couldn't fetch the document that describes it: the HTTP status, or the network error's code, e.g. `FetchError: ENOTFOUND` without internet access |
| `linkedin_sign_in_failed` | warn, info if the user cancelled | LinkedIn sent someone back without signing them in: its error code, e.g. `user_cancelled_login`, or `missing_code` if it gave none |
| `linkedin_token_exchange_failed` | warn | LinkedIn rejected a sign-in, often for a wrong client secret or redirect URL, or couldn't be reached (see the error's `cause`, and the `errors` in that for each address tried) |
| `linkedin_userinfo_failed` | warn | LinkedIn didn't say who signed in (the error has its HTTP status or the network failure), so they are refused, even if listed, unless `LINKEDIN_ALLOWED_MEMBERS` is `*` |
| `linkedin_scope_not_authorized` | warn | LinkedIn refused a scope because the app lacks the product that grants it, e.g. `LINKEDIN_COMMENTS` without the Community Management API: turn the feature off until the app has that ([how to apply](../README.md#tools)). For another scope, add the product |
| `mcp_error` | warn | A malformed or unsupported MCP request |
| `unhandled_error`, `uncaught_exception`, `unhandled_rejection` | error | Bugs; please [report them](https://github.com/adamw7/claude-linkedin-connector/issues) |
| `shutting_down`, `shutdown_timeout` | info, warn | Stopping; requests still running after `SHUTDOWN_TIMEOUT` were cancelled |

### Tool calls

A `tool_call` entry has the tool, member, client, duration and request ID, but never the arguments, nor an error
message, which can quote them. It also has

- for what was published, changed or deleted, how the user approved it (`approval`): `app` if the connector asked them,
  `claude` if Claude says that they did, none if `LINKEDIN_ASK_APPROVAL` is off;
- for a failure, its kind and LinkedIn's HTTP status and error code (`error`), e.g.
  `LinkedInApiError: HTTP 403 ACCESS_DENIED`, after `UserInputError: ` when the connector explained it to the user. For
  a link that couldn't be fetched, it is the site's HTTP status or the network error's code, e.g.
  `FetchError: HTTP 404`.

### Request IDs

Every log entry about a request has its ID as `requestId`, which the response has in the `X-Request-Id` header. If your
proxy sends one, that is used, so its logs and the connector's line up. Entries about a failure on LinkedIn's side also
have LinkedIn's ID, if it gave one, as `linkedinRequestId`: pass it on when you report the failure to LinkedIn's
support.

### What to alert on

- Any `error`, a `503` on `/mcp` among them: large uploads that waited too long for memory.
- A rise in failed `tool_call`s, which often means LinkedIn changed something or the app lost a product.
- `429` responses. On `/mcp`, `member` says whose requests they were.
- `host_refused` right after a deployment.
- `member_not_allowed`: someone not on the list trying to connect.
