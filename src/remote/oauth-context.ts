import express, { type Request } from 'express';
import type { RemoteConfig } from '../config.js';
import type { LinkedInOAuthApp } from '../linkedin/oauth.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { errorKind } from '../mcp/errors.js';
import type { ClientRegistry } from './clients.js';
import type { Sealer } from './crypto.js';
import { type Logger, pathOf, silentLogger } from './logger.js';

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

export interface AuthorizationRequest {
  cid: string;
  ru: string;
  cc: string;
  res: string;
  st?: string;
}

/** What each step of the flow carries forward: the client's request, valid until `exp`. */
export type Step<T> = T & { req: AuthorizationRequest; exp: number };

/** What LinkedIn renews a grant with, which only apps it approved for that get. */
export interface Renewal {
  /** LinkedIn refresh token. */
  t: string;
  /** Its expiry, epoch milliseconds. Renewing doesn't put it off. */
  exp?: number;
}

/** What the authorization code carries from the sign-in (oauth-sign-in.ts) to the tokens (oauth-tokens.ts). */
export type CodePayload = Step<{ li: LinkedInGrant; rt?: Renewal; jti: string }>;

/** Request bodies above this are rejected on the OAuth endpoints, which anyone can call before signing in. */
export const MAX_OAUTH_BODY = '64kb';
/** Browsers and OAuth clients don't compress these forms; see the JSON parser in app.ts. */
export const formBody = express.urlencoded({ extended: false, limit: MAX_OAUTH_BODY, inflate: false });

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

/** A parameter of a request, if it has one. */
export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Compares resource indicators, ignoring case of scheme/host, a trailing slash and any fragment. */
export function sameResource(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const url = URL.parse(value);
    if (url) url.hash = '';
    return url?.href.replace(/\/$/, '');
  };
  const left = normalize(a);
  return left !== undefined && left === normalize(b);
}

/** The form a request sends, empty when it sends none. */
export const formOf = (req: Request): Record<string, unknown> => req.body ?? {};

/** What the parts of the OAuth server share: its settings, who may use it, and what it notes about requests it turns down. */
export function createOAuthContext(options: OAuthServerOptions) {
  const { config, sealer, clients, resource, version, fetch } = options;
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
  const { clientId, clientSecret, scopes, oauthBaseUrl } = config;
  const linkedInApp: LinkedInOAuthApp = { clientId, clientSecret, scopes, oauthBaseUrl, fetch };

  /** Whether LINKEDIN_ALLOWED_MEMBERS admits this member (by member ID or verified email). */
  const memberAllowed = (grant: Pick<LinkedInGrant, 'sub' | 'email'>): boolean => {
    if (config.allowedMembers.includes('*')) return true;
    const identities = [grant.sub, grant.email].filter((id): id is string => !!id).map((id) => id.toLowerCase());
    return identities.some((id) => config.allowedMembers.includes(id));
  };

  return { config, sealer, clients, resource, version, fetch, logger, nowSeconds, issuer, endpoint, linkedInApp, refused, clientFor, memberAllowed };
}

export type OAuthContext = ReturnType<typeof createOAuthContext>;
