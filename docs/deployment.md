# Deploying the remote server

How to run the connector in production as a remote MCP server (a Claude custom connector). The
[README](../README.md#remote-server) explains how to add it to Claude, and lists every setting in its
[configuration table](../README.md#configuration). You need:

- a LinkedIn app with your server's callback URL, `https://<your-domain>/oauth/callback`, among its redirect URLs
  (see the [quick start](../README.md#quick-start));
- a domain name, served over HTTPS;
- somewhere to run a container: a VM with Docker, Kubernetes, or a container platform.

## Checklist

| | Why |
|---|---|
| `PUBLIC_URL` is the `https://` origin Claude connects to | Tokens are issued for `<PUBLIC_URL>/mcp`; nothing else is accepted |
| `SERVER_SECRET` is at least 32 random characters, the same on every replica, and stored as a secret | It seals every token. The server refuses to start without it unless `PUBLIC_URL` is localhost |
| `LINKEDIN_ALLOWED_MEMBERS` lists who may connect | Otherwise anyone who finds the URL could post through your LinkedIn app |
| `ALLOWED_HOSTS` is your domain | Rejects requests for other host names (DNS rebinding) |
| `TRUST_PROXY` is the number of proxies in front | Rate limits and logs then see real client addresses instead of the proxy's |
| `KEEP_ALIVE_TIMEOUT` is above your proxy's upstream idle timeout | Otherwise the proxy reuses connections the server is closing and some requests fail with 502 |
| The container may use 768 MB of memory | Enough for the default `MEDIA_MEMORY`; see [Memory](#memory) |
| Health checks use `GET /healthz` | Answers `{"status":"ok"}` whatever the `Host` header. It doesn't call LinkedIn, so an outage there won't restart your containers |
| The orchestrator's stop grace period is above `SHUTDOWN_TIMEOUT` (8 s) | Uploads in flight get to finish |
| stderr is collected | Logs are JSON lines, including the audit trail of tool calls |

## The image

Each release after 0.1.0 publishes `ghcr.io/adamw7/claude-linkedin-connector` for `linux/amd64` and `linux/arm64`,
with an SBOM and build provenance attached, tagged `<version>` (e.g. `0.6.0`; pin this in production),
`<major.minor>` and `latest`. It runs `node dist/index.js http` as the unprivileged user 1000, listens on port 3000
(`PORT`), writes nothing to disk (so a read-only root file system works) and has a Docker `HEALTHCHECK`. To build
it yourself: `docker build -t claude-linkedin-connector .` in a clone.

## Docker Compose with automatic HTTPS

[`deploy/`](../deploy) runs the connector behind [Caddy](https://caddyserver.com), which obtains and renews its
HTTPS certificate automatically. On a machine with Docker, ports 80 and 443 open to the internet, and DNS for your
domain pointing at it:

```sh
git clone https://github.com/adamw7/claude-linkedin-connector.git
cd claude-linkedin-connector/deploy
cp .env.example .env && chmod 600 .env
# Fill in .env: DOMAIN, LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, SERVER_SECRET, LINKEDIN_ALLOWED_MEMBERS
docker compose up -d
docker compose logs -f connector
```

Then add `https://<DOMAIN>/mcp` to Claude. Opened in a browser, that address shows how, so you can check there first that
the server is reachable. Only Caddy is published on the host, and it accepts TLS 1.3 only; the connector runs read-only,
without capabilities, and Caddy waits for it to report healthy. To update, set `CONNECTOR_IMAGE` to the new version (or
keep `latest`) and run `docker compose pull && docker compose up -d`. To run your own build instead, run
`docker build -t claude-linkedin-connector ..` in `deploy/` and set `CONNECTOR_IMAGE=claude-linkedin-connector` in `.env`.

Behind a different proxy, pass the original `Host` header through, set `X-Forwarded-For`, accept TLS 1.3 only (as
the connector's own outbound connections do), and keep the proxy's upstream keep-alive below `KEEP_ALIVE_TIMEOUT`
(65 s by default). The defaults of nginx and AWS load balancers (60 s) are fine; those of Caddy (2 minutes) and
Google Cloud load balancers (10 minutes) are not, so the Caddyfile lowers Caddy's, and on Google Cloud you'd set
`KEEP_ALIVE_TIMEOUT=620`. Pass request bodies on as they come, with their `Content-Length` and not compressed: the server
refuses those of more than 256 KB without one with `413`.

If the server itself reaches the internet only through a proxy, see
[Behind a company proxy](../README.md#behind-a-company-proxy).

## Kubernetes

A Deployment with two replicas behind an Ingress that terminates TLS. Adjust the image version, domain and
member list:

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
          image: ghcr.io/adamw7/claude-linkedin-connector:0.6.0 # the release you deploy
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
              memory: 768Mi # mostly media uploads in flight; see Memory below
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

Point an Ingress for your domain at the Service on port 80. Request bodies can be up to 30 MB (images, documents and videos
sent inline), so raise the ingress's body limit if it has one, e.g. `nginx.ingress.kubernetes.io/proxy-body-size: 30m`
for ingress-nginx, whose default is 1 MB. To accept TLS 1.3 only, set `ssl-protocols: "TLSv1.3"` in the
ingress-nginx controller's ConfigMap; it applies to every Ingress that controller serves.

## Other platforms

Any platform that runs a container and gives it an HTTPS URL works (Fly.io, Render, Railway, Cloud Run, Azure
Container Apps and the like): set the variables from the checklist, keep the secrets in the platform's secret store,
use `/healthz` as the health check, and set `PORT` if the platform expects a port other than 3000. The server keeps
no state, so scaling to zero and back is fine.

## How sign-in works

The server is its own small OAuth 2.1 authorization server, as Claude expects of a custom connector, and leaves the
sign-in itself to LinkedIn:

- Claude registers through dynamic client registration (or a client ID metadata document), then sends you to
  `/authorize`, whose consent screen names the application and where it will redirect, and then to LinkedIn.
- The server encrypts LinkedIn's token with `SERVER_SECRET` (AES-256-GCM) inside the access token it issues to
  Claude, and never stores it. There is no database, so any replica with the same secret can serve any request.
- Codes require PKCE (S256), expire after 5 minutes and are single-use (tracked per server instance). Access tokens
  are bound to the `/mcp` resource and expire with the LinkedIn token (at most 60 days); Claude then asks you to
  reconnect. So it does when LinkedIn stops accepting the token earlier, for example because you removed the app's access
  in your LinkedIn settings: the call that finds out fails, and later requests get `401`.
- A client can end a connection at `/revoke` (RFC 7009). The server then refuses the access token, but LinkedIn's own token
  inside it, which the client can't read, stays valid until it expires or you remove the app's access in your LinkedIn settings:
  LinkedIn documents no way for apps to revoke one. Ended connections are remembered in memory, so another replica, or the server
  after a restart, still accepts the token. To cut someone off for good, take them off `LINKEDIN_ALLOWED_MEMBERS`, or change
  `SERVER_SECRET` for everyone.
- By default only Claude's callback URLs and localhost redirects may register, and only the accounts in
  `LINKEDIN_ALLOWED_MEMBERS` can finish connecting. The list is checked on every request, so removing someone (and
  restarting) cuts off the tokens they have. Anyone refused is told their member ID, which linkedin.com shows
  nowhere, to have it added; an email only matches an account's primary email, once LinkedIn has verified it.

## Rotating `SERVER_SECRET`

`SERVER_SECRET` encrypts every access token and signs every client registration, so changing it outright
disconnects everyone, which is what you want if it leaked. To rotate it without disconnecting anyone:

1. Set `SERVER_SECRET_PREVIOUS` to the current secret and `SERVER_SECRET` to a new one (`openssl rand -base64 32`)
   on every replica. New tokens and registrations use the new secret; those issued before keep working.
2. After 60 days, the longest an access token lives, remove `SERVER_SECRET_PREVIOUS`. Clients that registered before
   the rotation and not since are then unknown: in Claude, reconnecting such a connector shows "Unknown
   application", and removing and adding the connector again fixes it.

## Updating and scaling

Pull the new version and restart; rolling updates are fine. On `SIGTERM` the server stops accepting connections and
lets requests in flight finish for up to `SHUTDOWN_TIMEOUT` seconds. Read the [changelog](../CHANGELOG.md) for
changes that need action.

Run as many replicas as you like behind a load balancer, without sticky sessions, as long as they share
`SERVER_SECRET`. The OAuth endpoints allow `RATE_LIMIT_OAUTH` requests per minute per client IP (per /64 network for IPv6), and `/mcp` allows
`RATE_LIMIT_MCP` per connected LinkedIn account, or per connection when LinkedIn gives no member ID (`LINKEDIN_SCOPES`
without `openid`); over the limit the server answers `429` with `Retry-After`. Rate limits are counted per replica, so
each allows the full limit, and so are single-use authorization codes; a stolen code still can't be used without the
PKCE verifier only the client has, and it expires after 5 minutes.

## Memory

The server keeps the images, documents and videos of a post in memory until they are uploaded to LinkedIn: up to 100 MB for
one post, and images and documents twice while they are being sent. `MEDIA_MEMORY` (100 MB by default) limits how much all requests
together set aside for them. Others wait their turn for up to 20 seconds, and are then told that the connector is busy and that
nothing was published.

Node.js needs memory of its own on top, and frees what it has sent only a little later, so give the container about 500 MB more
than `MEDIA_MEMORY`. With the default, 14 posts at once with 90 to 100 MB of media each took up to 540 MB. Raise it if people
often post large videos at the same time.

Files sent inline, in the request itself, are limited apart from that: requests of more than 256 KB are only read while those under
way have at most 30 MB together. Others wait for up to 20 seconds and then get `503`, and an account that has 30 MB under way or
waiting gets `429` for more. With 25 accounts sending 25 MB each at the same time as the 14 posts above, the server took up to 520 MB.

## Monitoring

The server writes one JSON object per line to stderr, with `time`, `level` (`info`, `warn`, `error`) and `event`:

| Event | Level | Meaning |
|---|---|---|
| `listening` / `listen_failed` | info / error | Started, with the MCP URL and the LinkedIn redirect URL to register; or the port couldn't be opened |
| `warning` | warn | Something to look at, e.g. LinkedIn retired the configured API version and the server switched to a newer one |
| `http_request` | info, error for 5xx | One per request except health checks: method, path, status, duration, client IP, request ID; `aborted` if the client left before the answer was complete, e.g. as a tool call took longer than it waits (without a status if the answer hadn't begun) |
| `member_authorized` / `member_not_allowed` | info / warn | Someone finished connecting, or was refused by `LINKEDIN_ALLOWED_MEMBERS`; its `member` is the ID to add to let them in; without one, see `linkedin_userinfo_failed` |
| `member_disconnected` | info | A client ended someone's connection at `/revoke` |
| `linkedin_token_rejected` | warn | LinkedIn no longer accepts someone's token, which expired early or was revoked; Claude asks them to reconnect |
| `tool_call` | info, warn if it failed | Audit trail: tool, member, client, duration, request ID, for what was published, changed or deleted how the user approved it (`approval`: `app` if the connector asked them, `claude` if Claude says that they did, none if `LINKEDIN_ASK_APPROVAL` is off), and for a failure its kind with LinkedIn's HTTP status and error code (e.g. `LinkedInApiError: HTTP 403 ACCESS_DENIED`, after `UserInputError: ` when the connector explained it to the user) and LinkedIn's ID for the request (`linkedinRequestId`); never the arguments, nor the error message, which can quote them |
| `oauth_refused` | warn | The connector refused a sign-in request: path, error code, usually the reason, and the client if it is a known one. `invalid_redirect_uri` on `/register` means an app whose address isn't in `OAUTH_ALLOWED_REDIRECT_URIS`; `invalid_client` on `/authorize` often one registered under an earlier `SERVER_SECRET` |
| `linkedin_token_exchange_failed` | warn | LinkedIn rejected a sign-in, often a wrong client secret or redirect URL, or couldn't be reached (see the error's `cause`) |
| `linkedin_userinfo_failed` | warn | LinkedIn didn't say who signed in, so unless `LINKEDIN_ALLOWED_MEMBERS` is `*` they are refused, even if they are on the list; the error is its HTTP status or the network failure |
| `linkedin_scope_not_authorized` | warn | LinkedIn refused a scope because the app lacks the product that grants it, e.g. `LINKEDIN_COMMENTS` without the Community Management API: add the product or turn the feature off |
| `mcp_error` | warn | A malformed or unsupported MCP request |
| `unhandled_error`, `uncaught_exception`, `unhandled_rejection` | error | Bugs; please [report them](https://github.com/adamw7/claude-linkedin-connector/issues) |
| `shutting_down`, `shutdown_timeout` | info, warn | Stopping; requests still running after `SHUTDOWN_TIMEOUT` were cancelled |

Every response carries an `X-Request-Id` header, which also appears as `requestId` in every entry about that
request: `http_request`, `tool_call`, `mcp_error`, `unhandled_error` and those about signing in. An `X-Request-Id` your proxy sends is kept, so proxy and connector logs line up.

Entries about a failure on LinkedIn's side have its own ID for the request as `linkedinRequestId`, if LinkedIn gave one. Pass it on
when you report the failure to LinkedIn's support, who can look the request up by it.

Worth alerting on: any `error` (a `503` on `/mcp` among them: large uploads that waited too long for memory); a rise in
failed `tool_call`s, which often means LinkedIn changed something or the
app lost a product; `429` responses; and `member_not_allowed`, someone not on the list trying to connect.
