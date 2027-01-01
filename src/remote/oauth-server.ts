import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthMetadata, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { lookUpMember, memberInfo } from '../auth/member.js';
import type { RemoteConfig } from '../config.js';
import { decodeHtmlEntities, decodePercent } from '../html.js';
import { LinkedInClient } from '../linkedin/client.js';
import { describeNetworkFailure } from '../linkedin/network-failure.js';
import { buildAuthorizationUrl, exchangeAuthorizationCode, EXPIRY_MARGIN_MS, type LinkedInOAuthApp, type LinkedInTokens, refreshAccessToken } from '../linkedin/oauth.js';
import { BASIC_PROFILE, COMMENTS, hasOnlyBasicProfile, LIST_PAGES, PAGES, PROFILE_STATISTICS, READ_PAGES, refusedScope, STATISTICS } from '../linkedin/scopes.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { linkedInRequestId, LinkedInOAuthError, refusesCredentials } from '../errors.js';
import { errorKind } from '../mcp/errors.js';
import { HOMEPAGE } from '../version.js';
import { AUTH_METHODS, GRANT_TYPES, redirectUriMatches, type ClientRegistry, type OAuthClient } from './clients.js';
import { pkceChallenge, randomToken, safeEqual, type Sealer } from './crypto.js';
import { pathOf, silentLogger, type Logger } from './logger.js';
import type { Capability, PageWording } from '../mcp/wording/types.js';
import { pageWords, sendConsentPage, sendErrorPage } from './pages.js';
import { Revocations } from './revocations.js';

/** The LinkedIn credentials an access token carries (encrypted inside it). */
export interface LinkedInGrant {
  /** LinkedIn access token. */
  at: string;
  /** LinkedIn token expiry, epoch milliseconds. */
  exp?: number;
  sc: string[];
  sub?: string;
  name?: string;
  email?: string;
  /** What the member uses LinkedIn in. */
  lang?: string;
}

interface AuthorizationRequest {
  cid: string;
  ru: string;
  cc: string;
  res: string;
  st?: string;
}

/** What each step of the flow carries forward: the client's request, valid until `exp`. */
type Step<T> = T & { req: AuthorizationRequest; exp: number };
type ConsentPayload = Step<{ csrf: string }>;
type PendingPayload = Step<{ ls: string }>;
type CodePayload = Step<{ li: LinkedInGrant; rt?: Renewal; jti: string }>;

/** What LinkedIn renews a grant with, which only apps it approved for that get. */
interface Renewal {
  /** LinkedIn refresh token. */
  t: string;
  /** Its expiry, epoch milliseconds. Renewing doesn't put it off. */
  exp?: number;
}

interface AccessTokenPayload {
  /** The connection it belongs to, which all tokens renewed from the same sign-in share; tokens issued by earlier versions have none. */
  jti?: string;
  cid: string;
  res: string;
  li: LinkedInGrant;
  iat: number;
  exp: number;
}

interface RefreshTokenPayload {
  /** The connection it belongs to, as in its access tokens. */
  jti: string;
  /** Tells it from the ones it replaced. */
  id: string;
  cid: string;
  res: string;
  li: Omit<LinkedInGrant, 'at' | 'exp'>;
  rt: Renewal;
  exp: number;
}

/** Request bodies above this are rejected on the OAuth endpoints, which anyone can call before signing in. */
export const MAX_OAUTH_BODY = '64kb';

/** LinkedIn's error codes for a sign-in the user called off, which nobody has to look into. */
const CANCELLED = new Set(['user_cancelled_login', 'user_cancelled_authorize']);

const CONSENT_TTL_S = 10 * 60;
const CODE_TTL_S = 5 * 60;
/** LinkedIn tokens last 60 days; never outlive them (or that). */
const MAX_TOKEN_TTL_S = 60 * 24 * 60 * 60;
/** LinkedIn refresh tokens last a year from the sign-in. */
const MAX_REFRESH_TTL_S = 365 * 24 * 60 * 60;
/** How long a refresh token that was replaced still works, for a client that never got the answer with the new one. */
const REPLACED_GRACE_S = 60;
/** Far more than are replaced while one of them is of use to a thief; the oldest are forgotten beyond this. */
const MAX_REPLACED = 10_000;

export interface OAuthServerOptions {
  config: RemoteConfig;
  sealer: Sealer;
  clients: ClientRegistry;
  /** The MCP endpoint URL, i.e. the RFC 8707 resource tokens are issued for. */
  resource: URL;
  version: ApiVersion;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  logger?: Logger;
}

export interface OAuthServer {
  router: Router;
  metadata: OAuthMetadata;
  /** Checks the access token that `req` carries, and logs why one is turned down, which otherwise only the client learns. */
  verifierFor: (req: Request) => OAuthTokenVerifier;
  /** Makes an access token count no longer, so that the client has the user connect again. */
  revoke: (token: string) => void;
  /**
   * Whether a connection still counts for what was given out under it, by the `connection` in the `extra` of its access token's
   * AuthInfo: the client hasn't ended it, and its member is still allowed.
   */
  counts: (connection: string, member: Pick<LinkedInGrant, 'sub' | 'email'>) => boolean;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Compares resource indicators, ignoring case of scheme/host, a trailing slash and any fragment. */
function sameResource(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const url = URL.parse(value);
    if (url) url.hash = '';
    return url?.href.replace(/\/$/, '');
  };
  const left = normalize(a);
  return left !== undefined && left === normalize(b);
}

const renewalFrom = ({ refreshToken, refreshTokenExpiresAt }: LinkedInTokens): Renewal | undefined =>
  refreshToken === undefined ? undefined : { t: refreshToken, exp: refreshTokenExpiresAt };

/**
 * Whether LinkedIn says that a refresh token is no good any more, with an OAuth error (without one, the code is just the status).
 * It documents a 400 for that, but answers a code it doesn't know with a 401. Anything else may pass: a failure for now, or the
 * app's own credentials refused, which its operator can correct.
 */
const refusesRenewal = (error: unknown): boolean =>
  error instanceof LinkedInOAuthError && (error.status === 400 || error.status === 401) && !error.error.startsWith('http_') && !refusesCredentials(error.error);

/** The form a request sends, empty when it sends none. */
const formOf = (req: Request): Record<string, unknown> => req.body ?? {};

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return decodePercent(part.slice(index + 1).trim());
  }
  return undefined;
}

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

function parseBasicAuth(header: string | undefined): { id: string; secret: string } | undefined {
  const match = /^Basic\s+(.+)$/i.exec(header ?? '');
  if (!match) return undefined;
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return undefined;
  const [id, secret] = [decoded.slice(0, colon), decoded.slice(colon + 1)].map(decodePercent);
  return id === undefined || secret === undefined ? undefined : { id, secret };
}

/** Lets browser-based MCP clients call an endpoint from any origin, with `headers` for the request; answers preflights. */
export const cors = (headers: (req: Request) => Record<string, string>): RequestHandler => (req, res, next) => {
  res.set({ 'Access-Control-Allow-Origin': '*', ...headers(req), 'Access-Control-Max-Age': '86400' });
  if (req.method === 'OPTIONS') res.status(204).end();
  else next();
};

/**
 * A small OAuth 2.1 authorization server for MCP clients (PKCE, dynamic
 * client registration and client ID metadata documents) that delegates the
 * user's sign-in to LinkedIn. Each issued token carries the user's LinkedIn
 * token encrypted inside it, so the server needs no database.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, sealer, clients, resource } = options;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? silentLogger;
  /**
   * Notes a request this server turned down, whose answer only the client or the user sees. `reason` must not quote the
   * request: that can hold codes, and anyone can send one.
   */
  const refused = (req: Request, error: string, reason?: string, clientId?: string, member?: string) =>
    logger('warn', 'oauth_refused', { path: pathOf(req), error, reason, member, clientId, requestId: req.get('x-request-id') });
  /** The client with this ID; undefined if there is none that may connect. */
  const clientFor = (req: Request, clientId: string) =>
    // Without this, a server that can't reach the document would only say that it doesn't know the client.
    clients.resolve(clientId, (error) => logger('warn', 'client_metadata_failed', { requestId: req.get('x-request-id'), error: errorKind(error) }));
  const nowSeconds = () => Math.floor(now() / 1000);
  const issuer = config.publicUrl.origin;
  const endpoint = (path: string) => new URL(path, config.publicUrl).href;
  const callbackUrl = endpoint('/oauth/callback');
  const secureCookies = config.publicUrl.protocol === 'https:';
  const cookieName = (name: string) => (secureCookies ? `__Host-${name}` : name);
  /** Turns down a request made in a browser, with a page that says so. */
  const showRefusal = (req: Request, res: Response, problem: keyof PageWording['problems'], error: string, reason: string, clientId?: string) => {
    refused(req, error, reason, clientId);
    sendErrorPage(res, pageWords(req, config.language), problem);
  };
  const { clientId, clientSecret, scopes, oauthBaseUrl } = config;
  const linkedInApp: LinkedInOAuthApp = { clientId, clientSecret, scopes, oauthBaseUrl, fetch: options.fetch };

  const usedCodes = new Map<string, number>();
  const markCodeUsed = (jti: string, exp: number): boolean => {
    const current = nowSeconds();
    for (const [id, expiry] of usedCodes) if (expiry < current) usedCodes.delete(id);
    if (usedCodes.has(jti)) return false;
    usedCodes.set(jti, exp);
    return true;
  };

  /** When each refresh token was replaced by a new one. */
  const replaced = new Map<string, number>();
  const markReplaced = (id: string) => {
    if (replaced.has(id)) return;
    replaced.set(id, nowSeconds());
    if (replaced.size > MAX_REPLACED) replaced.delete(replaced.keys().next().value!);
  };

  const revocations = new Revocations(nowSeconds);
  /** What tells an access token from others: LinkedIn may give the same token of its own again when someone reconnects. */
  const identity = ({ jti, cid, iat, li }: AccessTokenPayload) => [jti, cid, iat, li.at] as const;

  /** Stands for all tokens of a connection, those renewed since included. */
  const connection = ({ jti, cid }: { jti: string; cid: string }) => ['connection', jti, cid] as const;
  const endConnection = (tokens: { jti: string; cid: string }) => revocations.add(connection(tokens), nowSeconds() + MAX_REFRESH_TTL_S);
  /** What /revoke ends by an access token: its connection, or just the token when that was issued by an earlier version. */
  const endedWith = (payload: AccessTokenPayload) => (payload.jti === undefined ? identity(payload) : connection({ jti: payload.jti, cid: payload.cid }));
  const ended = ({ jti, cid }: { jti?: string; cid: string }) => jti !== undefined && revocations.has(connection({ jti, cid }));

  const setCookie = (res: Response, name: string, value: string, sameSite: 'strict' | 'lax') =>
    res.cookie(cookieName(name), value, { httpOnly: true, secure: secureCookies, sameSite, path: '/', maxAge: CONSENT_TTL_S * 1000 });
  const clearCookie = (res: Response, name: string) =>
    res.clearCookie(cookieName(name), { httpOnly: true, secure: secureCookies, path: '/' });

  const optional: Array<[scope: string, ...capabilities: Capability[]]> = [
    [COMMENTS.scope, 'engage', 'commentsOff'],
    [PAGES.scope, 'pages'],
    [STATISTICS.scope, 'statistics'],
    [PROFILE_STATISTICS.scope, 'followers'],
    [LIST_PAGES.scope, 'listPages'],
    [READ_PAGES.scope, 'readPages'],
  ];
  const capabilities: Capability[] = [
    ...(hasOnlyBasicProfile(scopes) ? [] : (['profile'] as const)),
    ...(scopes.includes(BASIC_PROFILE) ? (['basicProfile'] as const) : []),
    'publish',
    ...optional.flatMap(([scope, ...granted]) => (scopes.includes(scope) ? granted : [])),
  ];

  /** Whether LINKEDIN_ALLOWED_MEMBERS admits this member (by member ID or verified email). */
  const memberAllowed = (grant: Pick<LinkedInGrant, 'sub' | 'email'>): boolean => {
    if (config.allowedMembers.includes('*')) return true;
    const identities = [grant.sub, grant.email].filter((id): id is string => !!id).map((id) => id.toLowerCase());
    return identities.some((id) => config.allowedMembers.includes(id));
  };

  const clientAccepts = (client: OAuthClient | undefined, redirectUri: string): client is OAuthClient =>
    client !== undefined && client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri));

  /** Sends the browser back to the client, with the `state` it gave and who answers it. */
  const sendBack = (res: Response, { ru, st }: Pick<AuthorizationRequest, 'ru' | 'st'>, params: Record<string, string>) => {
    const url = new URL(ru);
    for (const [key, value] of Object.entries({ ...params, state: st, iss: issuer })) if (value !== undefined) url.searchParams.set(key, value);
    res.set('Cache-Control', 'no-store').redirect(302, url.href);
  };

  /** Turns down a request to /token or /revoke; `clientId` is the client's, once it is known. */
  const turnDown = (req: Request, res: Response, error: string, description: string, clientId?: string) => {
    refused(req, error, description, clientId);
    res.status(error === 'invalid_client' ? 401 : 400).set(NO_STORE).json({ error, error_description: description });
  };

  /** The client that sends a request to /token or /revoke; undefined once it was answered that it isn't known. */
  const authenticated = async (req: Request, res: Response): Promise<OAuthClient | undefined> => {
    const body = formOf(req);
    const basic = parseBasicAuth(req.headers.authorization);
    const bodyClientId = str(body.client_id);
    if (basic && bodyClientId && bodyClientId !== basic.id) {
      return void turnDown(req, res, 'invalid_request', 'client_id does not match the Authorization header.');
    }
    const clientId = basic?.id ?? bodyClientId;
    const client = clientId ? await clientFor(req, clientId) : undefined;
    if (client && clients.authenticate(client, basic?.secret ?? str(body.client_secret))) return client;
    return void turnDown(req, res, 'invalid_client', 'Client authentication failed.');
  };

  const router = express.Router();
  // Browsers and OAuth clients don't compress these forms; see the JSON parser in app.ts.
  const formBody = express.urlencoded({ extended: false, limit: MAX_OAUTH_BODY, inflate: false });

  router.get('/authorize', async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const clientId = str(query.client_id);
    const redirectUri = str(query.redirect_uri);
    if (!clientId || !redirectUri) return showRefusal(req, res, 'incomplete', 'invalid_request', 'client_id or redirect_uri is missing.');
    const client = await clientFor(req, clientId);
    if (!clientAccepts(client, redirectUri)) {
      // Never redirect to an unverified URI: show the error here instead.
      if (client) return showRefusal(req, res, 'unknownApp', 'invalid_redirect_uri', 'The redirect address is not one the client registered.', clientId);
      return showRefusal(req, res, 'unknownApp', 'invalid_client', 'The client is unknown, or none of its redirect addresses are allowed.');
    }
    const state = str(query.state);
    const fail = (error: string, description: string) => {
      refused(req, error, description, clientId);
      sendBack(res, { ru: redirectUri, st: state }, { error, error_description: description });
    };
    if (query.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
    const challenge = str(query.code_challenge);
    if (query.code_challenge_method !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
    }
    const requestedResource = str(query.resource);
    if (requestedResource !== undefined && !sameResource(requestedResource, resource.href)) {
      return fail('invalid_target', `This server only issues tokens for ${resource.href}.`);
    }
    const request: AuthorizationRequest = { cid: client.clientId, ru: redirectUri, cc: challenge, res: resource.href, st: state };
    const csrf = randomToken();
    setCookie(res, 'csrf', csrf, 'strict');
    sendConsentPage(res, {
      words: pageWords(req, config.language),
      client,
      redirectUri,
      consent: sealer.sign('consent', { req: request, csrf, exp: nowSeconds() + CONSENT_TTL_S } satisfies ConsentPayload),
      csrf,
      capabilities,
    });
  });

  router.post('/authorize', formBody, async (req, res) => {
    const body = formOf(req);
    const csrf = str(body.csrf);
    const cookieCsrf = readCookie(req, cookieName('csrf'));
    const consent = str(body.consent);
    const payload = consent ? sealer.verify<ConsentPayload>('consent', consent) : undefined;
    // Defense in depth; the SameSite=Strict CSRF cookie is what stops cross-site posts. Browsers send
    // `null` from opaque origins, which can't carry that cookie anyway.
    const origin = req.headers.origin;
    const foreignOrigin = origin !== undefined && origin !== 'null' && origin !== issuer;
    clearCookie(res, 'csrf');
    const expired = !payload || payload.exp < nowSeconds();
    if (expired || !csrf || !cookieCsrf || !safeEqual(csrf, cookieCsrf) || !safeEqual(csrf, payload.csrf) || foreignOrigin) {
      return showRefusal(req, res, 'expired', 'invalid_request', 'The consent page expired or was not opened in this browser.');
    }
    const request = payload.req;
    if (!clientAccepts(await clientFor(req, request.cid), request.ru)) {
      return showRefusal(req, res, 'notAllowed', 'invalid_client', 'The client is no longer allowed.', request.cid);
    }
    if (body.decision !== 'approve') return sendBack(res, request, { error: 'access_denied', error_description: 'You declined access.' });
    const linkedInState = randomToken();
    setCookie(res, 'auth', sealer.seal('pending', { req: request, ls: linkedInState, exp: nowSeconds() + CONSENT_TTL_S } satisfies PendingPayload), 'lax');
    res.set('Cache-Control', 'no-store').redirect(302, buildAuthorizationUrl(linkedInApp, callbackUrl, linkedInState));
  });

  router.get('/oauth/callback', async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const cookie = readCookie(req, cookieName('auth'));
    const pending = cookie ? sealer.unseal<PendingPayload>('pending', cookie) : undefined;
    const state = str(query.state);
    clearCookie(res, 'auth');
    if (!pending || pending.exp < nowSeconds() || !state || !safeEqual(state, pending.ls)) {
      return showRefusal(req, res, 'signInExpired', 'invalid_request', 'The sign-in expired or was not started in this browser.');
    }
    const request = pending.req;
    const requestId = req.get('x-request-id');
    const back = (params: Record<string, string>) => sendBack(res, request, params);

    const error = str(query.error);
    if (error) {
      // LinkedIn HTML-escapes quotes in descriptions: Scope &quot;w_member_social_feed&quot; is not authorized.
      const description = decodeHtmlEntities(str(query.error_description) ?? 'LinkedIn sign-in was cancelled.');
      // The app lacks a product for a scope this server asks for: only its operator can fix that.
      const denied = refusedScope(error, description, scopes);
      if (!denied) {
        // Only what looks like a code: this comes by way of the browser, where the user can change it.
        const code = /^\w{1,64}$/.test(error) ? error : 'unknown';
        logger(CANCELLED.has(error) ? 'info' : 'warn', 'linkedin_sign_in_failed', { clientId: request.cid, requestId, error: code });
        return back({ error: 'access_denied', error_description: description });
      }
      logger('warn', 'linkedin_scope_not_authorized', { scope: denied.scope, clientId: request.cid, requestId });
      const product = denied.product ? `the ${denied.product} product` : `the product that grants ${denied.scope}`;
      const fix = denied.features
        ? `turn off ${denied.features.map(({ variable }) => variable).join(', ') || `${denied.scope} in LINKEDIN_SCOPES`} until it does`
        : denied.conflicts
          ? 'take openid, profile and email out of LINKEDIN_SCOPES and add r_basicprofile, as an app with the Community Management API has no other product'
          : 'add it';
      return back({
        error: 'access_denied',
        error_description: `This connector's LinkedIn app doesn't have ${product}. Ask whoever runs the connector to ${fix}.`,
      });
    }
    const code = str(query.code);
    if (!code) {
      logger('warn', 'linkedin_sign_in_failed', { clientId: request.cid, requestId, error: 'missing_code' });
      return back({ error: 'server_error', error_description: 'LinkedIn did not return an authorization code.' });
    }
    let grant: LinkedInGrant;
    let renewal: Renewal | undefined;
    try {
      const tokens = await exchangeAuthorizationCode(linkedInApp, code, callbackUrl);
      grant = { at: tokens.accessToken, sc: tokens.scopes, exp: tokens.expiresAt };
      renewal = renewalFrom(tokens);
    } catch (error) {
      logger('warn', 'linkedin_token_exchange_failed', { clientId: request.cid, requestId, error, linkedinRequestId: linkedInRequestId(error) });
      return back({ error: 'server_error', error_description: `LinkedIn sign-in failed: ${describeNetworkFailure(error) ?? (error as Error).message}` });
    }
    try {
      const { version, fetch } = options;
      const member = await lookUpMember(new LinkedInClient({ accessToken: grant.at, version, apiBaseUrl: config.apiBaseUrl, fetch }), grant.sc);
      const { id, name, email, language } = memberInfo(member);
      // An unconfirmed email could be anyone's address, so only a verified one may match the allowlist.
      grant = { ...grant, sub: id, name, email: member.emailVerified === true ? email : undefined, lang: language };
    } catch (error) {
      // Without a scope for that, LinkedIn doesn't say who it is; tools report what is missing. With one, this is why a member on
      // the allowlist is refused.
      if (grant.sc.includes('openid') || grant.sc.includes(BASIC_PROFILE)) {
        logger('warn', 'linkedin_userinfo_failed', { clientId: request.cid, requestId, error: errorKind(error), linkedinRequestId: linkedInRequestId(error) });
      }
    }
    if (!memberAllowed(grant)) {
      logger('warn', 'member_not_allowed', { member: grant.sub, clientId: request.cid, requestId });
      // The member ID is what the operator can always add: linkedin.com shows it nowhere, and an email only matches
      // the account's primary one, once LinkedIn has verified it.
      const add = grant.sub ? ` Ask whoever runs it to add your LinkedIn member ID, ${grant.sub}, to LINKEDIN_ALLOWED_MEMBERS.` : '';
      return back({ error: 'access_denied', error_description: `This LinkedIn account is not allowed to use this connector.${add}` });
    }
    logger('info', 'member_authorized', { member: grant.sub, clientId: request.cid, requestId, scopes: grant.sc });
    const codePayload: CodePayload = { req: request, li: grant, rt: renewal, jti: randomToken(16), exp: nowSeconds() + CODE_TTL_S };
    back({ code: sealer.seal('code', codePayload) });
  });

  /** Answers with an access token for `li`, and with a refresh token when LinkedIn gave one to renew it with. */
  const issue = (res: Response, li: LinkedInGrant, rt: Renewal | undefined, bound: { jti: string; cid: string; res: string }) => {
    const issuedAt = nowSeconds();
    /** In seconds, `max` from now at most, also when LinkedIn doesn't say. */
    const expiry = (linkedIn: number | undefined, max: number) => Math.min(linkedIn === undefined ? Infinity : Math.floor(linkedIn / 1000), issuedAt + max);
    // As soon as LinkedIn's token counts as expired: in its last minute, tools would have the user reconnect, while the client
    // could still have it renewed.
    const expiresAt = expiry(li.exp === undefined ? undefined : li.exp - EXPIRY_MARGIN_MS, MAX_TOKEN_TTL_S);
    if (expiresAt <= issuedAt) return false;
    const { at: _at, exp: _exp, ...member } = li;
    const refresh = rt && ({ ...bound, id: randomToken(16), li: member, rt, exp: expiry(rt.exp, MAX_REFRESH_TTL_S) } satisfies RefreshTokenPayload);
    res.set(NO_STORE).json({
      access_token: sealer.seal('access', { ...bound, li, iat: issuedAt, exp: expiresAt } satisfies AccessTokenPayload),
      token_type: 'Bearer',
      expires_in: expiresAt - issuedAt,
      refresh_token: refresh && sealer.seal('refresh', refresh),
    });
    return true;
  };

  router.post('/token', formBody, async (req, res) => {
    const body = formOf(req);
    const grantType = body.grant_type;
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return turnDown(req, res, 'unsupported_grant_type', 'Only the authorization_code and refresh_token grants are supported.');
    }
    const client = await authenticated(req, res);
    if (!client) return;
    const refuse = (error: string, description: string) => turnDown(req, res, error, description, client.clientId);
    /** Whether the client asks for a token for something else than what it is allowed to use, `allowed`. */
    const otherResource = (allowed: string) => {
      const requested = str(body.resource);
      return requested !== undefined && !sameResource(requested, allowed);
    };
    if (grantType === 'refresh_token') return renew(req, res, client, refuse, otherResource);
    const code = str(body.code);
    const payload = code ? sealer.unseal<CodePayload>('code', code) : undefined;
    if (!payload || payload.exp < nowSeconds() || payload.req.cid !== client.clientId) {
      return refuse('invalid_grant', 'The authorization code is invalid, expired, or was issued to another client.');
    }
    // OAuth 2.1 clients may omit redirect_uri here (PKCE binds the code); if sent it must match.
    const redirectUri = str(body.redirect_uri);
    if (redirectUri !== undefined && redirectUri !== payload.req.ru) {
      return refuse('invalid_grant', 'redirect_uri does not match the authorization request.');
    }
    const verifier = str(body.code_verifier);
    if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(pkceChallenge(verifier), payload.req.cc)) {
      return refuse('invalid_grant', 'PKCE verification failed.');
    }
    if (otherResource(payload.req.res)) return refuse('invalid_target', `This server only issues tokens for ${payload.req.res}.`);
    if (!markCodeUsed(payload.jti, payload.exp)) return refuse('invalid_grant', 'The authorization code was already used.');
    const { li, rt, jti } = payload;
    if (!issue(res, li, rt, { jti, cid: client.clientId, res: payload.req.res })) refuse('invalid_grant', 'The LinkedIn authorization has already expired.');
  });

  /**
   * Has LinkedIn renew a connection. Each refresh token is replaced by a new one (OAuth 2.1 §4.3.1): when one comes back that was
   * replaced a while ago, somebody has a copy, and nobody can tell who, so the connection ends for both.
   */
  const renew = async (
    req: Request,
    res: Response,
    { clientId }: OAuthClient,
    refuse: (error: string, description: string) => void,
    otherResource: (allowed: string) => boolean,
  ): Promise<void> => {
    const token = str(formOf(req).refresh_token);
    const payload = token ? sealer.unseal<RefreshTokenPayload>('refresh', token) : undefined;
    if (!payload || payload.exp < nowSeconds() || payload.cid !== clientId || ended(payload)) {
      return refuse('invalid_grant', 'The refresh token is invalid, expired, revoked, or was issued to another client.');
    }
    if (otherResource(payload.res)) return refuse('invalid_target', `This server only issues tokens for ${payload.res}.`);
    const { jti, id, res: resource, li, rt } = payload;
    if (nowSeconds() - (replaced.get(id) ?? Infinity) > REPLACED_GRACE_S) {
      endConnection({ jti, cid: clientId });
      return refuse('invalid_grant', 'The refresh token was already used. This connection has ended: connect again.');
    }
    if (!memberAllowed(li)) return refuse('invalid_grant', 'This LinkedIn account is no longer allowed.');
    const requestId = req.get('x-request-id');
    let tokens: LinkedInTokens;
    try {
      // An answer that names no scopes grants those of the sign-in it renews (RFC 6749 §6), not the ones configured since.
      tokens = await refreshAccessToken({ ...linkedInApp, scopes: li.sc }, rt.t);
    } catch (error) {
      logger('warn', 'linkedin_refresh_failed', { member: li.sub, clientId, requestId, error, linkedinRequestId: linkedInRequestId(error) });
      if (refusesRenewal(error)) return refuse('invalid_grant', 'LinkedIn no longer renews this connection: connect again.');
      // The refresh token is still good, so the client mustn't have the user connect again.
      res.status(503).set(NO_STORE).json({ error: 'temporarily_unavailable', error_description: 'LinkedIn could not renew the connection just now. Try again later.' });
      return;
    }
    const renewed: LinkedInGrant = { ...li, at: tokens.accessToken, sc: tokens.scopes, exp: tokens.expiresAt };
    // Without a new refresh token, or when it doesn't say until when it is good, what is known of the current one stays true.
    const renewal: Renewal = { t: tokens.refreshToken ?? rt.t, exp: tokens.refreshTokenExpiresAt ?? rt.exp };
    if (!issue(res, renewed, renewal, { jti, cid: clientId, res: resource })) return refuse('invalid_grant', 'The LinkedIn authorization has already expired.');
    markReplaced(id);
    logger('info', 'member_renewed', { member: li.sub, clientId, requestId });
  };

  // RFC 7009. LinkedIn has no such endpoint of its own for its tokens, which users withdraw in their LinkedIn settings.
  router.post('/revoke', formBody, async (req, res) => {
    const client = await authenticated(req, res);
    if (!client) return;
    const { clientId } = client;
    const token = str(formOf(req).token);
    if (!token) return turnDown(req, res, 'invalid_request', 'token is missing.', clientId);
    const access = sealer.unseal<AccessTokenPayload>('access', token);
    const payload = access ?? sealer.unseal<RefreshTokenPayload>('refresh', token);
    if (payload && payload.cid !== clientId) return turnDown(req, res, 'invalid_grant', 'The token was issued to another client.', clientId);
    // One that isn't valid needs no revoking, which the client is told is done.
    if (payload) {
      // Whichever token it sends, the others of the connection go too: it could be renewed otherwise.
      if (payload.jti !== undefined) endConnection({ jti: payload.jti, cid: clientId });
      else if (access) revocations.add(identity(access), access.exp);
      logger('info', 'member_disconnected', { member: payload.li.sub, clientId, requestId: req.get('x-request-id') });
    }
    res.status(200).set(NO_STORE).end();
  });

  router.post('/register', (req, res) => {
    const result = clients.register(req.body);
    // Only the error's code: the description quotes the redirect address.
    const { error } = result.body;
    if (typeof error === 'string') refused(req, error);
    res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
  });

  const metadata: OAuthMetadata = {
    issuer,
    authorization_endpoint: endpoint('/authorize'),
    token_endpoint: endpoint('/token'),
    registration_endpoint: endpoint('/register'),
    revocation_endpoint: endpoint('/revoke'),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: GRANT_TYPES,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: HOMEPAGE,
  };

  const verifierFor = (req: Request): OAuthTokenVerifier => ({
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const payload = sealer.unseal<AccessTokenPayload>('access', token);
      const invalidToken = (reason: string) => {
        refused(req, OAuthErrorCode.InvalidToken, reason, payload?.cid, payload?.li.sub);
        return new OAuthError(OAuthErrorCode.InvalidToken, reason);
      };
      if (!payload) throw invalidToken('Invalid access token');
      // Re-checked on every request, so removing someone from LINKEDIN_ALLOWED_MEMBERS cuts off their tokens too.
      if (!memberAllowed(payload.li)) throw invalidToken('This LinkedIn account is no longer allowed');
      if (ended(payload) || revocations.has(identity(payload))) throw invalidToken('This connection to LinkedIn has ended. Connect again');
      const { cid: clientId, exp: expiresAt, li: linkedin } = payload;
      return { token, clientId, scopes: [], expiresAt, resource: new URL(payload.res), extra: { linkedin, connection: revocations.idOf(endedWith(payload)) } };
    },
  });

  // Not the whole connection: the client may still have LinkedIn renew it, which then says whether it is over.
  const revoke = (token: string) => {
    const payload = sealer.unseal<AccessTokenPayload>('access', token);
    if (payload) revocations.add(identity(payload), payload.exp);
  };

  const counts: OAuthServer['counts'] = (id, member) => memberAllowed(member) && !revocations.hasId(id);

  return { router, metadata, verifierFor, revoke, counts };
}
