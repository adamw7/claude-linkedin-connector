import { NotAuthenticatedError } from '../errors.js';
import { personUrn } from '../linkedin/urn.js';
import type { AuthStatus, LinkedInSession } from './types.js';

/** The status of the session `getSession` gives, with what `describe` adds about it, or why there is none. */
export async function sessionStatus(
  getSession: () => Promise<LinkedInSession>,
  describe: (session: LinkedInSession) => Pick<AuthStatus, 'source' | 'missingScopes' | 'message'>,
): Promise<AuthStatus> {
  let session: LinkedInSession;
  try {
    session = await getSession();
  } catch (error) {
    if (!(error instanceof NotAuthenticatedError)) throw error;
    return { authenticated: false, source: 'none', scopes: [], message: error.message };
  }
  const { scopes, name, email, memberId, expiresAt } = session;
  return {
    authenticated: true,
    scopes,
    name,
    email,
    memberUrn: memberId && personUrn(memberId),
    expiresAt: expiresAt === undefined ? undefined : new Date(expiresAt).toISOString(),
    ...describe(session),
  };
}
