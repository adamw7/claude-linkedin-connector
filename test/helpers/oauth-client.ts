import { createHash, randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { OAUTH_BASE } from './fake-linkedin.js';
import { callbackUrl } from './http.js';

/** What a client has to know of the remote connector to sign in to it. */
export interface RemoteServer {
  base: string;
  mcpUrl: URL;
  /** Those it asks LinkedIn for. */
  scopes: string[];
}

/** Plays the user's browser: keeps cookies and never follows redirects automatically. */
export class Browser {
  readonly cookies = new Map<string, string>();

  /** `languages` are those it asks for, as in Accept-Language. */
  constructor(private readonly languages?: string) {}

  async get(url: string): Promise<Response> {
    return this.send(url, { method: 'GET' });
  }

  async post(url: string, form: Record<string, string>, origin?: string): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (origin) headers.Origin = origin;
    return this.send(url, { method: 'POST', headers, body: new URLSearchParams(form).toString() });
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.languages !== undefined) headers.set('Accept-Language', this.languages);
    if (this.cookies.size > 0) headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!value || attributes.some((attribute) => /expires=Thu, 01 Jan 1970/i.test(attribute))) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
}

/**
 * The Origin a browser sends when a form on `page` is submitted to `action`: the Fetch spec
 * replaces it with "null" for POST navigations when the page's referrer policy forbids it.
 */
function formOrigin(page: Response, action: string): string {
  const pageOrigin = new URL(page.url).origin;
  switch (page.headers.get('referrer-policy')) {
    case 'no-referrer':
      return 'null';
    case 'same-origin':
      return new URL(action).origin === pageOrigin ? pageOrigin : 'null';
    default:
      return pageOrigin;
  }
}

/** What the form on the consent page `html` sends once the user has decided. */
export function consentForm(html: string, decision = 'approve') {
  const hidden = (name: string) => {
    const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
    if (!match) throw new Error(`No ${name} field in consent page`);
    return match[1]!;
  };
  return { consent: hidden('consent'), csrf: hidden('csrf'), decision };
}

/** Approves the consent screen and plays LinkedIn's redirect back. Returns where the client is finally sent. */
export async function approve(
  browser: Browser,
  authorizationUrl: string,
  options: { decision?: string; linkedInQuery?: Record<string, string>; scope?: string } = {},
): Promise<URL> {
  const consentPage = await browser.get(authorizationUrl);
  expect(consentPage.status).toBe(200);
  const action = new URL('/authorize', authorizationUrl).href;
  const decided = await browser.post(action, consentForm(await consentPage.text(), options.decision), formOrigin(consentPage, action));
  expect(decided.status).toBe(302);
  const next = destination(decided);
  if (next.origin !== OAUTH_BASE) return next;
  expect(next.pathname).toBe('/oauth/v2/authorization');
  expect(next.searchParams.get('client_id')).toBe('test-client');
  expect(next.searchParams.get('scope')).toBe(options.scope ?? 'openid profile email w_member_social');
  expect(next.searchParams.get('redirect_uri')).toBe(new URL('/oauth/callback', authorizationUrl).href);
  const back = await browser.get(callbackUrl(next.href, options.linkedInQuery ?? { code: 'li-code' }));
  expect(back.status).toBe(302);
  return destination(back);
}

/** Where `response` redirects to. */
export const destination = (response: Response) => new URL(response.headers.get('location')!);

export const postJson = (url: string | URL, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal });

/** The JSON a server answered with, and the status. */
export const jsonOf = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, any> });

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export const register = async (remote: RemoteServer, metadata: Record<string, unknown>) => jsonOf(await postJson(`${remote.base}/register`, metadata));

export const REDIRECT = 'http://localhost:7777/callback';

/** Registers a public client and returns its ID. */
export async function registerClient(remote: RemoteServer, metadata: Record<string, unknown> = {}): Promise<string> {
  return (await register(remote, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', ...metadata })).body.client_id;
}

/** Where a client sends the user to connect; `params` has its ID, and what differs from a request that is fine. */
export function authorizeUrl(remote: RemoteServer, params: Record<string, string | undefined>): string {
  const url = new URL('/authorize', remote.base);
  const fine = { response_type: 'code', redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256' };
  for (const [key, value] of Object.entries({ ...fine, ...params })) if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}

export async function token(remote: RemoteServer, form: Record<string, string>, headers: Record<string, string> = {}) {
  return jsonOf(await fetch(`${remote.base}/token`, { method: 'POST', headers, body: new URLSearchParams(form) }));
}

/** Registers a public client and runs the browser part of the flow; returns the code, and the form that exchanges it for a token. */
export async function obtainCode(remote: RemoteServer, extra: Record<string, string> = {}) {
  const clientId = await registerClient(remote, { client_name: 'Test' });
  const { verifier, challenge } = pkce();
  const params = { client_id: clientId, code_challenge: challenge, state: 'client-state', resource: remote.mcpUrl.href, ...extra };
  const landing = await approve(new Browser(), authorizeUrl(remote, params), { scope: remote.scopes.join(' ') });
  const code = landing.searchParams.get('code')!;
  return { clientId, verifier, code, landing, form: { grant_type: 'authorization_code', code, client_id: clientId, code_verifier: verifier } };
}

/** Runs the whole flow and returns the client's ID, its access token for /mcp and, if LinkedIn gives them, its refresh token. */
export async function connect(remote: RemoteServer) {
  const { clientId, form } = await obtainCode(remote);
  const { access_token: bearer, refresh_token: refresh } = (await token(remote, form)).body as Record<string, string>;
  return { clientId, bearer: bearer!, refresh: refresh! };
}
