import type { Request, Response, Router } from 'express';
import { lookUpMember, memberInfo } from '../auth/member.js';
import { linkedInRequestId } from '../errors.js';
import { decodeHtmlEntities, decodePercent } from '../html.js';
import { LinkedInClient } from '../linkedin/client.js';
import { describeNetworkFailure } from '../linkedin/network-failure.js';
import { buildAuthorizationUrl, exchangeAuthorizationCode } from '../linkedin/oauth.js';
import { BASIC_PROFILE, COMMENTS, hasOnlyBasicProfile, LIST_PAGES, PAGE_ENGAGEMENT, PAGES, PROFILE_STATISTICS, READ_PAGES, type RefusedScope, refusedScope, STATISTICS } from '../linkedin/scopes.js';
import { errorKind } from '../mcp/errors.js';
import type { Capability, PageWording } from '../mcp/wording/types.js';
import { type OAuthClient, redirectUriMatches } from './clients.js';
import { randomToken, safeEqual } from './crypto.js';
import { type AuthorizationRequest, type CodePayload, formBody, formOf, type LinkedInGrant, type OAuthContext, type Renewal, sameResource, type Step, str } from './oauth-context.js';
import { pageWords, sendConsentPage, sendErrorPage } from './pages.js';

type ConsentPayload = Step<{ csrf: string }>;
type PendingPayload = Step<{ ls: string }>;

/** LinkedIn's error codes for a sign-in the user called off, which nobody has to look into. */
const CANCELLED = new Set(['user_cancelled_login', 'user_cancelled_authorize']);

const CONSENT_TTL_S = 10 * 60;
const CODE_TTL_S = 5 * 60;

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return decodePercent(part.slice(index + 1).trim());
  }
  return undefined;
}

const clientAccepts = (client: OAuthClient | undefined, redirectUri: string): client is OAuthClient =>
  client !== undefined && client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri));

/** What to tell the client when the LinkedIn app lacks the product for a scope this server asks for, which only its operator can change. */
function missingProduct(denied: RefusedScope): string {
  const product = denied.product ? `the ${denied.product} product` : `the product that grants ${denied.scope}`;
  const fix = denied.features
    ? `turn off ${denied.features.map(({ variable }) => variable).join(', ') || `${denied.scope} in LINKEDIN_SCOPES`} until it does`
    : denied.conflicts
      ? 'take openid, profile and email out of LINKEDIN_SCOPES and add r_basicprofile, as an app with the Community Management API has no other product'
      : 'add it';
  return `This connector's LinkedIn app doesn't have ${product}. Ask whoever runs the connector to ${fix}.`;
}

/** The browser's part: the user lets the client in on the consent screen, signs in at LinkedIn, and goes back to the client with a code. */
export function addSignIn(router: Router, context: OAuthContext): void {
  const { config, sealer, resource, version, fetch, logger, nowSeconds, issuer, endpoint, linkedInApp, refused, clientFor, memberAllowed } = context;
  const { scopes } = config;
  const callbackUrl = endpoint('/oauth/callback');
  const secureCookies = config.publicUrl.protocol === 'https:';
  const cookieName = (name: string) => (secureCookies ? `__Host-${name}` : name);
  /** A cookie that lasts as long as the next step of the sign-in may take. */
  const setCookie = (res: Response, name: string, value: string, sameSite: 'strict' | 'lax') =>
    res.cookie(cookieName(name), value, { httpOnly: true, secure: secureCookies, sameSite, path: '/', maxAge: CONSENT_TTL_S * 1000 });
  /** The value of a cookie, which is then deleted: each is for one request. */
  const takeCookie = (req: Request, res: Response, name: string) => {
    res.clearCookie(cookieName(name), { httpOnly: true, secure: secureCookies, path: '/' });
    return readCookie(req, cookieName(name));
  };

  /** Turns down a request made in a browser, with a page that says so. */
  const showRefusal = (req: Request, res: Response, problem: keyof PageWording['problems'], error: string, reason: string, clientId?: string) => {
    refused(req, error, reason, clientId);
    sendErrorPage(res, pageWords(req, config.language), problem);
  };
  /** Sends the browser back to the client, with the `state` it gave and who answers it. */
  const sendBack = (res: Response, { ru, st }: Pick<AuthorizationRequest, 'ru' | 'st'>, params: Record<string, string>) => {
    const url = new URL(ru);
    for (const [key, value] of Object.entries({ ...params, state: st, iss: issuer })) if (value !== undefined) url.searchParams.set(key, value);
    res.set('Cache-Control', 'no-store').redirect(302, url.href);
  };

  const optional: Array<[scope: string, ...capabilities: Capability[]]> = [
    [COMMENTS.scope, 'engage', 'commentsOff'],
    [PAGES.scope, 'pages'],
    [PAGE_ENGAGEMENT.scope, 'pages'],
    [STATISTICS.scope, 'statistics'],
    [PROFILE_STATISTICS.scope, 'followers'],
    [LIST_PAGES.scope, 'listPages'],
    [READ_PAGES.scope, 'readPages'],
  ];
  const capabilities: Capability[] = [
    ...(hasOnlyBasicProfile(scopes) ? [] : (['profile'] as const)),
    ...(scopes.includes(BASIC_PROFILE) ? (['basicProfile'] as const) : []),
    'publish',
    ...new Set(optional.flatMap(([scope, ...granted]) => (scopes.includes(scope) ? granted : []))),
  ];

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
    const cookieCsrf = takeCookie(req, res, 'csrf');
    const consent = str(body.consent);
    const payload = consent ? sealer.verify<ConsentPayload>('consent', consent) : undefined;
    // Defense in depth; the SameSite=Strict CSRF cookie is what stops cross-site posts. Browsers send
    // `null` from opaque origins, which can't carry that cookie anyway.
    const origin = req.headers.origin;
    const foreignOrigin = origin !== undefined && origin !== 'null' && origin !== issuer;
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

  /** What to tell the client when LinkedIn sends the user back with an `error` instead of a code. */
  const refusalOf = (error: string, description: string, clientId: string, requestId: string | undefined): string => {
    const denied = refusedScope(error, description, scopes);
    if (denied) {
      logger('warn', 'linkedin_scope_not_authorized', { scope: denied.scope, clientId, requestId });
      return missingProduct(denied);
    }
    // Only what looks like a code: this comes by way of the browser, where the user can change it.
    const code = /^\w{1,64}$/.test(error) ? error : 'unknown';
    logger(CANCELLED.has(error) ? 'info' : 'warn', 'linkedin_sign_in_failed', { clientId, requestId, error: code });
    return description;
  };

  /** `grant` with whom it is of, as far as LinkedIn says. */
  const identified = async (grant: LinkedInGrant, clientId: string, requestId: string | undefined): Promise<LinkedInGrant> => {
    try {
      const member = await lookUpMember(new LinkedInClient({ accessToken: grant.at, version, apiBaseUrl: config.apiBaseUrl, fetch }), grant.sc);
      const { id, name, email, language } = memberInfo(member);
      // An unconfirmed email could be anyone's address, so only a verified one may match the allowlist.
      return { ...grant, sub: id, name, email: member.emailVerified === true ? email : undefined, lang: language };
    } catch (error) {
      // Without a scope for that, LinkedIn doesn't say who it is; tools report what is missing. With one, this is why a member on
      // the allowlist is refused.
      if (grant.sc.includes('openid') || grant.sc.includes(BASIC_PROFILE)) {
        logger('warn', 'linkedin_userinfo_failed', { clientId, requestId, error: errorKind(error), linkedinRequestId: linkedInRequestId(error) });
      }
      return grant;
    }
  };

  router.get('/oauth/callback', async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const cookie = takeCookie(req, res, 'auth');
    const pending = cookie ? sealer.unseal<PendingPayload>('pending', cookie) : undefined;
    const state = str(query.state);
    if (!pending || pending.exp < nowSeconds() || !state || !safeEqual(state, pending.ls)) {
      return showRefusal(req, res, 'signInExpired', 'invalid_request', 'The sign-in expired or was not started in this browser.');
    }
    const request = pending.req;
    const { cid: clientId } = request;
    const requestId = req.get('x-request-id');
    const back = (params: Record<string, string>) => sendBack(res, request, params);

    const error = str(query.error);
    if (error) {
      // LinkedIn HTML-escapes quotes in descriptions: Scope &quot;w_member_social_feed&quot; is not authorized.
      const description = decodeHtmlEntities(str(query.error_description) ?? 'LinkedIn sign-in was cancelled.');
      return back({ error: 'access_denied', error_description: refusalOf(error, description, clientId, requestId) });
    }
    const code = str(query.code);
    if (!code) {
      logger('warn', 'linkedin_sign_in_failed', { clientId, requestId, error: 'missing_code' });
      return back({ error: 'server_error', error_description: 'LinkedIn did not return an authorization code.' });
    }
    let signedIn: { grant: LinkedInGrant; renewal: Renewal | undefined };
    try {
      const { accessToken, scopes: granted, expiresAt, refreshToken, refreshTokenExpiresAt } = await exchangeAuthorizationCode(linkedInApp, code, callbackUrl);
      signedIn = {
        grant: { at: accessToken, sc: granted, exp: expiresAt },
        renewal: refreshToken === undefined ? undefined : { t: refreshToken, exp: refreshTokenExpiresAt },
      };
    } catch (error) {
      logger('warn', 'linkedin_token_exchange_failed', { clientId, requestId, error, linkedinRequestId: linkedInRequestId(error) });
      return back({ error: 'server_error', error_description: `LinkedIn sign-in failed: ${describeNetworkFailure(error) ?? (error as Error).message}` });
    }
    const grant = await identified(signedIn.grant, clientId, requestId);
    if (!memberAllowed(grant)) {
      logger('warn', 'member_not_allowed', { member: grant.sub, clientId, requestId });
      // The member ID is what the operator can always add: linkedin.com shows it nowhere, and an email only matches
      // the account's primary one, once LinkedIn has verified it.
      const add = grant.sub ? ` Ask whoever runs it to add your LinkedIn member ID, ${grant.sub}, to LINKEDIN_ALLOWED_MEMBERS.` : '';
      return back({ error: 'access_denied', error_description: `This LinkedIn account is not allowed to use this connector.${add}` });
    }
    logger('info', 'member_authorized', { member: grant.sub, clientId, requestId, scopes: grant.sc });
    const codePayload: CodePayload = { req: request, li: grant, rt: signedIn.renewal, jti: randomToken(16), exp: nowSeconds() + CODE_TTL_S };
    back({ code: sealer.seal('code', codePayload) });
  });
}
