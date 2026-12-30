import { ConfigError, LinkedInOAuthError, refusesCredentials, sentence } from '../errors.js';
import { errorText } from '../html.js';
import { parseJson } from '../json.js';
import { USER_AGENT } from '../version.js';
import { requestIdFrom } from './request-id.js';
import { retrying } from './retry.js';

export const LINKEDIN_OAUTH_BASE = 'https://www.linkedin.com';

/** How long before its end a token counts as expired. */
export const EXPIRY_MARGIN_MS = 60_000;

/** Whether a token is expired at `now`, or so close to it that it counts as expired. */
export function isExpired(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && expiresAt - EXPIRY_MARGIN_MS <= now;
}

export interface LinkedInOAuthApp {
  clientId: string;
  clientSecret: string;
  scopes: string[];
  oauthBaseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Waits before a request is sent again (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface LinkedInTokens {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  refreshToken?: string;
  /** Epoch milliseconds. */
  refreshTokenExpiresAt?: number;
  scopes: string[];
}

function oauthUrl(app: Pick<LinkedInOAuthApp, 'oauthBaseUrl'>, path: string): string {
  return `${(app.oauthBaseUrl ?? LINKEDIN_OAUTH_BASE).replace(/\/+$/, '')}${path}`;
}

/** LinkedIn reports granted scopes comma-separated; requests use spaces. Accept both. */
export function parseScopes(value: string | undefined | null): string[] {
  return (value ?? '').split(/[\s,]+/).filter(Boolean);
}

export function buildAuthorizationUrl(app: LinkedInOAuthApp, redirectUri: string, state: string): string {
  const url = new URL(oauthUrl(app, '/oauth/v2/authorization'));
  const params = { response_type: 'code', client_id: app.clientId, redirect_uri: redirectUri, state, scope: app.scopes.join(' ') };
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

export function exchangeAuthorizationCode(app: LinkedInOAuthApp, code: string, redirectUri: string): Promise<LinkedInTokens> {
  // LinkedIn takes a code only once, so a request that may have reached it isn't sent again.
  return retrying(() => requestToken(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri }), { repeatable: false, sleep: app.sleep });
}

/** Only LinkedIn-approved apps receive refresh tokens; others re-authorize every 60 days. */
export function refreshAccessToken(app: LinkedInOAuthApp, refreshToken: string): Promise<LinkedInTokens> {
  return retrying(() => requestToken(app, { grant_type: 'refresh_token', refresh_token: refreshToken }), { repeatable: true, sleep: app.sleep });
}

/**
 * Throws if LinkedIn refuses the app's Client ID or Client Secret, before the user is sent to sign in: otherwise it says
 * so only on its own page, or once they have approved access. Asks about a made-up token, for which LinkedIn looks at the
 * app first; for a made-up code, it only says that there is no such code. Any other answer, or none, says nothing
 * against the credentials, so the sign-in goes on and shows.
 */
export async function checkCredentials(app: LinkedInOAuthApp): Promise<void> {
  await testCredentials(app).catch((error: unknown) => {
    if (error instanceof LinkedInOAuthError) throw error;
  });
}

/** Like {@link checkCredentials}, but fails also when LinkedIn can't be asked. Resolves with whether it surely accepts them: something in between may have answered. */
export async function testCredentials(app: LinkedInOAuthApp): Promise<boolean> {
  const answer = await post(app, '/oauth/v2/introspectToken', { token: 'credentials-check' }, 5_000);
  if (refusesCredentials(answer.json.error)) throw refusalFrom(answer);
  // About the token, which it only tells an app it knows. What answered in its place may have sent JSON that is no object.
  return answer.response.ok && Object.hasOwn(answer.json, 'active');
}

/**
 * Throws if the Client Secret was pasted as the Client ID, which nothing hides: it would be in the sign-in link, and LinkedIn
 * quotes a Client ID it doesn't know in its refusal, which Claude gets to see.
 */
export function checkClientId(clientId: string | undefined): void {
  if (!clientId?.startsWith('WPL_')) return;
  throw new ConfigError(
    '"LinkedIn Client ID" (LINKEDIN_CLIENT_ID) is set to a Client Secret, so the two may be swapped. The Client ID is the shorter code above it ' +
      'on the Auth tab of your LinkedIn app at https://www.linkedin.com/developers/apps. Correct it where you entered it, then restart Claude or the connector.',
  );
}

interface OAuthAnswer {
  response: Response;
  text: string;
  json: Record<string, unknown>;
}

async function post(app: LinkedInOAuthApp, path: string, params: Record<string, string>, timeoutMs: number): Promise<OAuthAnswer> {
  const fetchImpl = app.fetch ?? globalThis.fetch;
  const response = await fetchImpl(oauthUrl(app, path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': USER_AGENT },
    body: new URLSearchParams({ ...params, client_id: app.clientId, client_secret: app.clientSecret }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { response, text, json: (parseJson(text) ?? {}) as Record<string, unknown> };
}

function refusalFrom({ response, text, json }: OAuthAnswer): LinkedInOAuthError {
  const code = typeof json.error === 'string' ? json.error : undefined;
  // Without a code or description (a proxy's error page, say) the body is all there is to go on.
  const said = (typeof json.error_description === 'string' ? json.error_description.trim() : code ? '' : [...errorText(text)].slice(0, 300).join('')) || undefined;
  // Usually mistyped, or a regenerated Client Secret; LinkedIn's own description doesn't say where to look.
  const description = refusesCredentials(code)
    ? `${sentence(said ?? 'Client authentication failed')} Check that the Client ID and Client Secret you configured are the ones on the Auth tab of your LinkedIn app.`
    : said;
  return new LinkedInOAuthError(code ?? `http_${response.status}`, description, response.status, requestIdFrom(response.headers));
}

async function requestToken(app: LinkedInOAuthApp, params: Record<string, string>): Promise<LinkedInTokens> {
  const answer = await post(app, '/oauth/v2/accessToken', params, 30_000);
  const { json } = answer;
  if (!answer.response.ok || typeof json.access_token !== 'string') throw refusalFrom(answer);
  const expiry = (seconds: unknown) => (typeof seconds === 'number' ? Date.now() + seconds * 1000 : undefined);
  const scopes = parseScopes(typeof json.scope === 'string' ? json.scope : undefined);
  return {
    accessToken: json.access_token,
    scopes: scopes.length > 0 ? scopes : [...app.scopes],
    expiresAt: expiry(json.expires_in),
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
    refreshTokenExpiresAt: expiry(json.refresh_token_expires_in),
  };
}
