import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import type { Request, Response, Router } from 'express';
import { linkedInRequestId, LinkedInOAuthError, refusesCredentials } from '../errors.js';
import { decodePercent } from '../html.js';
import { EXPIRY_MARGIN_MS, type LinkedInTokens, refreshAccessToken } from '../linkedin/oauth.js';
import type { OAuthClient } from './clients.js';
import { pkceChallenge, randomToken, safeEqual } from './crypto.js';
import { type CodePayload, formBody, formOf, type LinkedInGrant, type OAuthContext, type Renewal, sameResource, str } from './oauth-context.js';
import { Revocations } from './revocations.js';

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

/** LinkedIn tokens last 60 days; never outlive them (or that). */
const MAX_TOKEN_TTL_S = 60 * 24 * 60 * 60;
/** LinkedIn refresh tokens last a year from the sign-in. */
const MAX_REFRESH_TTL_S = 365 * 24 * 60 * 60;
/** How long a refresh token that was replaced still works, for a client that never got the answer with the new one. */
const REPLACED_GRACE_S = 60;
/** Far more than are replaced while one of them is of use to a thief; the oldest are forgotten beyond this. */
const MAX_REPLACED = 10_000;

/** What the server does with the tokens it has given out. */
export interface Tokens {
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

/**
 * Whether LinkedIn says that a refresh token is no good any more, with an OAuth error (without one, the code is just the status).
 * It documents a 400 for that, but answers a code it doesn't know with a 401. Anything else may pass: a failure for now, or the
 * app's own credentials refused, which its operator can correct.
 */
const refusesRenewal = (error: unknown): boolean =>
  error instanceof LinkedInOAuthError && (error.status === 400 || error.status === 401) && !error.error.startsWith('http_') && !refusesCredentials(error.error);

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

/** A request for tokens, by a client that is known. */
interface TokenRequest {
  req: Request;
  res: Response;
  clientId: string;
  /** Turns it down. */
  refuse: (error: string, description: string) => void;
  /** Whether the client asks for a token for something else than what it is allowed to use, `allowed`. */
  otherResource: (allowed: string) => boolean;
}

/** The client's part: it gets tokens for the code of a sign-in, has them renewed, and ends the connection. What was used or ended is only known to this process. */
export function addTokens(router: Router, { sealer, clients, logger, nowSeconds, linkedInApp, refused, clientFor, memberAllowed }: OAuthContext): Tokens {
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

  /** Gives the tokens for the code of a sign-in, once. */
  const redeem = ({ req, res, clientId, refuse, otherResource }: TokenRequest): void => {
    const body = formOf(req);
    const code = str(body.code);
    const payload = code ? sealer.unseal<CodePayload>('code', code) : undefined;
    if (!payload || payload.exp < nowSeconds() || payload.req.cid !== clientId) {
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
    if (!issue(res, li, rt, { jti, cid: clientId, res: payload.req.res })) refuse('invalid_grant', 'The LinkedIn authorization has already expired.');
  };

  /**
   * Has LinkedIn renew a connection. Each refresh token is replaced by a new one (OAuth 2.1 §4.3.1): when one comes back that was
   * replaced a while ago, somebody has a copy, and nobody can tell who, so the connection ends for both.
   */
  const renew = async ({ req, res, clientId, refuse, otherResource }: TokenRequest): Promise<void> => {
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

  router.post('/token', formBody, async (req, res) => {
    const body = formOf(req);
    const grantType = body.grant_type;
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return turnDown(req, res, 'unsupported_grant_type', 'Only the authorization_code and refresh_token grants are supported.');
    }
    const client = await authenticated(req, res);
    if (!client) return;
    const { clientId } = client;
    const requested = str(body.resource);
    const request: TokenRequest = {
      req,
      res,
      clientId,
      refuse: (error, description) => turnDown(req, res, error, description, clientId),
      otherResource: (allowed) => requested !== undefined && !sameResource(requested, allowed),
    };
    return grantType === 'refresh_token' ? renew(request) : redeem(request);
  });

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

  const counts: Tokens['counts'] = (id, member) => memberAllowed(member) && !revocations.hasId(id);

  return { verifierFor, revoke, counts };
}
