import type { OAuthMetadata } from '@modelcontextprotocol/server';
import express, { type Request, type RequestHandler, type Router } from 'express';
import { HOMEPAGE } from '../version.js';
import { AUTH_METHODS, GRANT_TYPES } from './clients.js';
import { createOAuthContext, type OAuthServerOptions } from './oauth-context.js';
import { addSignIn } from './oauth-sign-in.js';
import { addTokens, type Tokens } from './oauth-tokens.js';

export interface OAuthServer extends Tokens {
  router: Router;
  metadata: OAuthMetadata;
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
  const context = createOAuthContext(options);
  const { clients, issuer, endpoint, refused } = context;
  const router = express.Router();
  addSignIn(router, context);
  const tokens = addTokens(router, context);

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

  return { router, metadata, ...tokens };
}
