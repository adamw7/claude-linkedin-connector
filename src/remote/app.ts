import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler, type Response } from 'express';
import {
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidation,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { buildOAuthProtectedResourceMetadata, createMcpHandler } from '@modelcontextprotocol/server';
import type { RemoteConfig } from '../config.js';
import { ConfigError, linkedInRequestId } from '../errors.js';
import { escapeHtml } from '../html.js';
import { KeptMedia } from '../linkedin/kept-media.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { errorKind } from '../mcp/errors.js';
import { MediaBudget } from '../mcp/media-budget.js';
import { createConnectorServer } from '../mcp/server.js';
import { StatisticsCache } from '../mcp/statistics-cache.js';
import type { ToolSchemas } from '../mcp/tool-schema.js';
import { clientNetwork } from '../net/address.js';
import { isLoopbackHostname, LOOPBACK_HOSTNAMES } from '../net/loopback.js';
import { HOMEPAGE } from '../version.js';
import { ClientRegistry, RedirectPolicy } from './clients.js';
import { connectionFromAuthInfo, ConnectorAuth, grantFromAuthInfo } from './connector-auth.js';
import { Sealer } from './crypto.js';
import { declaredSize, largeBodies, Room, SMALL_BODY_BYTES } from './large-bodies.js';
import { pathOf, requestId, requestLogger, silentLogger, type Logger } from './logger.js';
import { type LinkedInGrant, MAX_OAUTH_BODY } from './oauth-context.js';
import { cors, createOAuthServer } from './oauth-server.js';
import { sendPage } from './pages.js';
import { rateLimit } from './rate-limit.js';
import { REPORT_PATH, selfReport } from './self-report.js';
import { uploadPageFor, uploadRouter } from './uploads.js';

export interface RemoteAppOptions {
  config: RemoteConfig;
  version: ApiVersion;
  /** Used for LinkedIn API and OAuth calls (tests). */
  fetch?: typeof globalThis.fetch;
  /** Permit fetching media and client metadata from private networks (tests only). */
  allowPrivateNetwork?: boolean;
  /** Overrides how Client ID Metadata Documents are fetched (tests). */
  fetchClientMetadata?: (url: string) => Promise<string>;
  /** Receives request, error and audit events; silent by default. */
  logger?: Logger;
}

export interface RemoteApp {
  app: Express;
  /** The MCP endpoint URL to add to Claude. */
  mcpUrl: URL;
  close: () => Promise<void>;
}

const LOOPBACK_BINDS = new Set(['127.0.0.1', 'localhost', '::1']);

/** MCP request bodies above this are rejected; base64 inflates media by a third, so data: URIs top out around 20 MB. */
const MAX_BODY_MB = 30;
const MAX_BODY_BYTES = MAX_BODY_MB * 1024 * 1024;
/** What is left for the large requests of others while one account sends the largest: enough for photos. Not more, as each takes several times its size while it is parsed. */
const SPARE_BODY_BYTES = 10 * 1024 * 1024;

/** What files from links and converted images may take of the server's memory, for everyone together: about those of one post with 20 photos. */
const MAX_KEPT_BYTES = 50 * 1024 * 1024;

const PASS_A_URL = 'pass large images, documents or videos as an http(s) URL instead of a data: URI.';

/**
 * Stands for the LinkedIn account a request comes from. Without a member ID (no OpenID scopes), the connection's LinkedIn token
 * does: the client ID can't, as everyone using the same app shares it. Hashed, so nobody who keeps this holds a token.
 */
const accountOf = (grant: LinkedInGrant): string => grant.sub ?? createHash('sha256').update(grant.at).digest('base64url');

/** Endpoints a browser or OAuth client calls before it has a token; limited per client IP. */
const OAUTH_PATHS = ['/authorize', '/oauth/callback', '/token', '/revoke', '/register'];

function sendJsonError(req: Request, res: Response, status: number, message: string): void {
  if (pathOf(req) === '/mcp') {
    res.status(status).json({ jsonrpc: '2.0', error: { code: status < 500 ? -32600 : -32603, message }, id: null });
  } else {
    const error = status === 429 ? 'too_many_requests' : status < 500 ? 'invalid_request' : 'server_error';
    res.status(status).json({ error, error_description: message });
  }
}

/** What Express and its body parser say about a failure, if anything. */
interface HttpFailure {
  status?: number;
  type?: string;
  limit?: number;
}

/** What to tell the client about a request to `path` that failed. */
function failureMessage({ type, limit }: HttpFailure, path: string, status: number): string {
  if (type === 'entity.too.large') {
    if (path !== '/mcp') return 'The request body is too large.';
    return limit === SMALL_BODY_BYTES
      ? `Requests larger than ${SMALL_BODY_BYTES / 1024} KB must say how large they are: send them uncompressed and with a Content-Length header. Or ${PASS_A_URL}`
      : `The request is larger than ${MAX_BODY_MB} MB. ${PASS_A_URL[0]!.toUpperCase()}${PASS_A_URL.slice(1)}`;
  }
  if (type === 'entity.parse.failed') return 'The request body is not valid JSON.';
  if (type === 'encoding.unsupported') return 'This Content-Encoding is not supported here. Send the request body uncompressed.';
  return status < 500 ? 'The request could not be processed.' : 'Internal server error.';
}

/**
 * Answers body-parser failures (and anything else unhandled) with JSON instead
 * of Express's HTML page, which MCP clients show verbatim and which includes a
 * stack trace outside production. Server errors are logged with their stack.
 */
const jsonErrors = (logger: Logger): ErrorRequestHandler => (error: HttpFailure, req, res, next) => {
  const status = typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 500;
  if (status >= 500) logger('error', 'unhandled_error', { method: req.method, path: pathOf(req), requestId: req.get('x-request-id'), error });
  if (res.headersSent) return next(error);
  sendJsonError(req, res, status, failureMessage(error, pathOf(req), status));
};

/** Browser-based MCP clients need CORS; tokens travel in a header, not cookies, so any origin is fine. */
const mcpCors = cors((req) => ({
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'Authorization, Content-Type',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
}));

/** A client authenticating with client_secret_basic sends an Authorization header, which takes a preflight. */
const oauthCors = cors(() => ({
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
}));

/**
 * Has browsers open the server over https only, for a year, so that nobody on the way can show them a consent or upload page of their
 * own. They apply it to every port of the host, so it is left out where the server may share that: at a port of its own, or on this machine,
 * which is also the only place where PUBLIC_URL may be plain http.
 */
const httpsOnly: RequestHandler = (_req, res, next) => {
  res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
};
const hasHostToItself = ({ port, hostname }: URL) => port === '' && !isLoopbackHostname(hostname);

/** The HTTP server for claude.ai custom connectors: OAuth + Streamable HTTP MCP endpoint. */
export function createRemoteApp(options: RemoteAppOptions): RemoteApp {
  const { config } = options;
  const mcpUrl = new URL('/mcp', config.publicUrl);
  const sealer = new Sealer(config.secret, config.previousSecret);
  const { version, fetch, allowPrivateNetwork } = options;
  const logger = options.logger ?? silentLogger;
  const clients = new ClientRegistry(sealer, new RedirectPolicy(config.allowedRedirectUris), {
    allowPrivateNetwork,
    fetchDocument: options.fetchClientMetadata,
  });
  const oauth = createOAuthServer({ config, sealer, clients, resource: mcpUrl, version, fetch, logger });
  const tooMany = (req: Request, res: Response) =>
    sendJsonError(req, res, 429, `Too many requests. Try again in ${res.get('Retry-After')} seconds.`);

  const app = express();
  app.disable('x-powered-by');
  try {
    app.set('trust proxy', config.trustProxy);
  } catch {
    // Express says only that an address is invalid, not where it comes from.
    throw new ConfigError(
      `TRUST_PROXY must be true, false, the number of proxies in front, or their subnets such as "loopback, 10.0.0.0/8", got "${config.trustProxy}".`,
    );
  }
  app.use(requestId, requestLogger(logger, ({ auth }) => grantFromAuthInfo(auth)?.sub));
  if (hasHostToItself(config.publicUrl)) app.use(httpsOnly);
  // Ahead of the Host check: load balancers and orchestrators probe the container's own address.
  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }));
  // A loopback bind is usually reached through a tunnel, so accept the public hostname too.
  const allowedHosts =
    config.allowedHosts ??
    (LOOPBACK_BINDS.has(config.host) ? [config.publicUrl.hostname, ...LOOPBACK_HOSTNAMES] : undefined);
  if (allowedHosts) {
    const checkHost = hostHeaderValidation(allowedHosts);
    app.use((req, res, next) => {
      let accepted = false;
      checkHost(req, res, () => {
        accepted = true;
        next();
      });
      // A proxy that sends a name of its own has every request refused. No name is longer than 255 characters.
      if (!accepted) logger('warn', 'host_refused', { host: req.headers.host?.slice(0, 255), requestId: req.get('x-request-id') });
    });
  }

  const metadataOptions = {
    oauthMetadata: oauth.metadata,
    resourceServerUrl: mcpUrl,
    resourceName: 'LinkedIn',
    serviceDocumentationUrl: new URL(HOMEPAGE),
  };
  app.use(mcpAuthMetadataRouter(metadataOptions));
  const resourceMetadata = buildOAuthProtectedResourceMetadata(metadataOptions);
  app.get('/.well-known/oauth-protected-resource', (_req, res) => void res.set('Access-Control-Allow-Origin', '*').json(resourceMetadata));

  /** Limits requests that come before a sign-in by where they come from; each use counts its own. */
  const perAddress = () => rateLimit({ limit: config.oauthRateLimit, key: ({ ip }) => (ip === undefined ? undefined : clientNetwork(ip)), reject: tooMany });
  // Ahead of the limit and the body parser, so that browsers let clients read what those refuse too. It answers
  // preflights, which therefore don't count towards the limit.
  app.all(['/token', '/revoke', '/register'], oauthCors);
  app.use(
    OAUTH_PATHS,
    perAddress(),
    // OAuth clients don't compress these small bodies. Refusing compressed ones keeps decompression, and its bugs
    // (such as GHSA-27r3-jxmh-p828), out of reach of anyone who hasn't signed in.
    express.json({ limit: MAX_OAUTH_BODY, inflate: false }),
  );
  app.use(oauth.router);
  app.get(REPORT_PATH, perAddress(), selfReport(sealer));

  const mediaBudget = new MediaBudget(config.mediaMemoryBytes);
  const statisticsCache = new StatisticsCache();
  const keptMedia = new KeptMedia(MAX_KEPT_BYTES);
  const toolSchemas: ToolSchemas = new Map();
  /** MCP requests that were malformed, unsupported or failed; warn, since most are a client's doing. */
  const mcpError = (error: Error) => logger('warn', 'mcp_error', { requestId: mcpRequestId.getStore(), error });
  /** The ID of the MCP request being served, as the SDK reports errors without saying which request they are about. */
  const mcpRequestId = new AsyncLocalStorage<string | undefined>();
  const handler = createMcpHandler(
    (ctx) => {
      const grant = grantFromAuthInfo(ctx.authInfo);
      const clientId = ctx.authInfo?.clientId;
      const requestId = ctx.requestInfo?.headers.get('x-request-id') ?? undefined;
      const rejected = () => {
        oauth.revoke(ctx.authInfo!.token);
        logger('warn', 'linkedin_token_rejected', { member: grant?.sub, clientId, requestId });
      };
      const server = createConnectorServer({
        mode: 'remote',
        auth: new ConnectorAuth(grant, undefined, rejected),
        version,
        scopes: config.scopes,
        apiBaseUrl: config.apiBaseUrl,
        fetch,
        allowPrivateNetwork,
        askApproval: config.askApproval,
        language: config.language,
        // The same on every replica. Nobody is there to approve anything without a grant, which the verifier always gives.
        confirmationKey: sealer.mac('confirmation', grant ? accountOf(grant) : ''),
        mediaBudget,
        statisticsCache,
        keptMedia,
        account: grant && accountOf(grant),
        ...(grant && {
          // Only with the upload page, without which the tools are others.
          toolSchemas,
          uploadPage: uploadPageFor({ sealer, publicUrl: config.publicUrl, account: accountOf(grant), connection: connectionFromAuthInfo(ctx.authInfo!), grant }),
        }),
        // The audit trail: who called which tool and how it went. Never the arguments, which hold post text, nor
        // the error message, which can quote them.
        onToolCall: ({ tool, ok, durationMs, approval, error }) =>
          logger(ok ? 'info' : 'warn', 'tool_call', {
            tool,
            ok,
            durationMs,
            approval,
            member: grant?.sub,
            clientId,
            requestId,
            error: ok ? undefined : errorKind(error),
            linkedinRequestId: linkedInRequestId(error),
          }),
      });
      // The SDK serves 2025-era requests through a transport of its own, which reports what it refuses (an
      // unsupported protocol version, an Accept header without text/event-stream) only to the server it serves.
      server.server.onerror = mcpError;
      return server;
    },
    // What the SDK refuses before a server is made, such as a body that is not JSON-RPC.
    { onerror: mcpError },
  );
  const mcp = toNodeHandler(handler);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);
  const bearer: RequestHandler = (req, res, next) =>
    requireBearerAuth({ verifier: oauth.verifierFor(req), resourceMetadataUrl, expectedResource: mcpUrl })(req, res, next);
  const account = ({ auth }: Request) => {
    const grant = grantFromAuthInfo(auth);
    return grant && accountOf(grant);
  };
  const mcpLimit = rateLimit({ limit: config.mcpRateLimit, key: account, reject: tooMany });
  // Tool calls can carry base64 images, so allow large JSON bodies, but only from authenticated callers within their
  // rate limit, and 30 MB of them at a time from each: buffering that for anyone who asks would let them exhaust memory.
  // Apart from the media's budget, which a call waits for while it holds its body: with one for both, it could wait for itself.
  const mcpTurns = largeBodies({
    largest: MAX_BODY_BYTES,
    room: new Room(MAX_BODY_BYTES, SPARE_BODY_BYTES),
    account,
    tooMany: (req, res) =>
      sendJsonError(req, res, 429, `You have too many large requests under way. Try again once they are done, or ${PASS_A_URL}`),
    busy: (req, res, error) => sendJsonError(req, res, 503, error.message),
  });
  const sizedBody = express.json({ limit: MAX_BODY_BYTES });
  const unsizedBody = express.json({ limit: SMALL_BODY_BYTES });
  const mcpBody: RequestHandler = (req, res, next) => (declaredSize(req) === undefined ? unsizedBody : sizedBody)(req, res, next);
  app.use('/upload', perAddress());
  app.use(uploadRouter({ sealer, counts: oauth.counts, version, apiBaseUrl: config.apiBaseUrl, fetch, mediaBudget, logger, language: config.language }));
  const landingPage = (res: Response) =>
    sendPage(res, 200, 'LinkedIn connector for Claude', `<h1>LinkedIn connector for Claude</h1>
<p>This is an MCP server. In Claude, open <strong>Settings → Connectors → Add custom connector</strong> and enter:</p>
<p><code class="address">${escapeHtml(mcpUrl.href)}</code></p>
<p><a href="${escapeHtml(HOMEPAGE)}">Documentation</a></p>`);
  app.get('/', (_req, res) => landingPage(res));
  // People open the address they were given for Claude, to see whether it works. MCP clients never ask for a web page.
  app.get('/mcp', (req, res, next) => (req.get('accept')?.includes('text/html') ? landingPage(res) : next()));
  app.all('/mcp', mcpCors, bearer, mcpLimit, mcpTurns, mcpBody, (req, res) =>
    mcpRequestId.run(req.get('x-request-id'), () => void mcp(req, res, req.body)),
  );

  app.use(jsonErrors(logger));

  return { app, mcpUrl, close: () => handler.close() };
}
