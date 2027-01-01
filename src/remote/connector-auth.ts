import type { AuthInfo } from '@modelcontextprotocol/server';
import { sessionStatus } from '../auth/status.js';
import type { AuthStatus, LinkedInAuth, LinkedInSession, MemberInfo } from '../auth/types.js';
import { NotAuthenticatedError } from '../errors.js';
import { isExpired } from '../linkedin/oauth.js';
import { RECONNECT_HINT } from '../mcp/errors.js';
import type { LinkedInGrant } from './oauth-context.js';

export function grantFromAuthInfo(authInfo: AuthInfo | undefined): LinkedInGrant | undefined {
  const grant = authInfo?.extra?.linkedin as LinkedInGrant | undefined;
  return grant && typeof grant.at === 'string' ? grant : undefined;
}

/** Stands for the connection a request comes over: the OAuth server tells by it whether that still counts. */
export const connectionFromAuthInfo = ({ extra }: AuthInfo): string => extra!.connection as string;

/** Tokens for HTTP mode: the LinkedIn grant carried inside the caller's verified access token. */
export class ConnectorAuth implements LinkedInAuth {
  /** `onRejected` is called when LinkedIn no longer accepts the grant's token. */
  constructor(
    private grant: LinkedInGrant | undefined,
    private readonly now: () => number = Date.now,
    private readonly onRejected: () => void = () => {},
  ) {}

  async getSession(): Promise<LinkedInSession> {
    const grant = this.grant;
    if (!grant) throw new NotAuthenticatedError('This request carries no LinkedIn authorization.', { hint: RECONNECT_HINT });
    if (isExpired(grant.exp, this.now())) {
      throw new NotAuthenticatedError('The LinkedIn authorization has expired.', { hint: RECONNECT_HINT });
    }
    return { accessToken: grant.at, scopes: grant.sc, expiresAt: grant.exp, memberId: grant.sub, name: grant.name, email: grant.email, language: grant.lang };
  }

  async rememberMember(member: MemberInfo): Promise<void> {
    if (this.grant) this.grant = { ...this.grant, sub: member.id, name: member.name ?? this.grant.name, lang: member.language ?? this.grant.lang };
  }

  /** From the next request on, the client is told to have the user reconnect. */
  async rejected(): Promise<boolean> {
    this.onRejected();
    return true;
  }

  status(): Promise<AuthStatus> {
    return sessionStatus(
      () => this.getSession(),
      ({ name }) => ({ source: 'connector', message: `Connected to LinkedIn${name ? ` as ${name}` : ''}.` }),
    );
  }
}
