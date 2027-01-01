import type { LocalConfig } from '../config.js';
import { ConfigError, LinkedInApiError, LinkedInOAuthError, NotAuthenticatedError, sentence } from '../errors.js';
import { LinkedInClient } from '../linkedin/client.js';
import { checkClientId, isExpired, refreshAccessToken, type LinkedInOAuthApp, type LinkedInTokens } from '../linkedin/oauth.js';
import type { ApiVersion } from '../linkedin/versions.js';
import { CREDENTIALS_HINT, SIGN_IN_HINT } from './hints.js';
import { LoopbackLogin } from './loopback-login.js';
import { memberInfo } from './member.js';
import { sessionStatus } from './status.js';
import { LockedTokenError, TokenStore, type StoredToken } from './token-store.js';
import type { AuthStatus, LinkedInAuth, LinkedInSession, LoginStart, MemberInfo } from './types.js';

/**
 * A user who asks to sign in this long after the page opened has probably closed it. Longer than a tool call waits for
 * the sign-in, so that Claude asking again right after one doesn't open another tab while the user is still at it.
 */
const REOPEN_AFTER_MS = 60_000;

export interface LocalAuthOptions {
  config: LocalConfig;
  version: ApiVersion;
  store?: TokenStore;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Waits before a request for a token is sent again (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Opens a sign-in page in the user's browser, resolving false if it couldn't; without it, sign-in only hands out the link. */
  openBrowser?: (url: string) => Promise<boolean>;
}

/** Tokens for stdio mode: LINKEDIN_ACCESS_TOKEN, or the file written by the browser sign-in. */
export class LocalAuth implements LinkedInAuth {
  readonly store: TokenStore;
  private readonly now: () => number;
  private envMember: MemberInfo | undefined;
  private loopback: LoopbackLogin | undefined;
  /** The refresh under way, which every call made meanwhile waits for instead of starting another. */
  private refreshing: Promise<StoredToken | undefined> | undefined;
  /** The sign-in page last opened in the browser, when, and whether that worked. */
  private opened: { url: string; at: number; result: Promise<boolean> } | undefined;

  constructor(private readonly options: LocalAuthOptions) {
    this.store = options.store ?? new TokenStore(options.config.tokenFile);
    this.now = options.now ?? Date.now;
  }

  private get config(): LocalConfig {
    return this.options.config;
  }

  private oauthApp(): LinkedInOAuthApp {
    const { clientId, clientSecret, scopes, oauthBaseUrl } = this.config;
    if (!clientId || !clientSecret) throw new ConfigError(CREDENTIALS_HINT);
    checkClientId(clientId);
    return { clientId, clientSecret, scopes, oauthBaseUrl, fetch: this.options.fetch, sleep: this.options.sleep };
  }

  async getSession(): Promise<LinkedInSession> {
    if (this.config.accessToken) {
      return { accessToken: this.config.accessToken, scopes: this.config.scopes, ...memberFields(this.envMember) };
    }
    let token = await this.store.read().catch((error: unknown) => {
      // Signing in again helps: where the keychain can't be used, the token is stored without it.
      if (error instanceof LockedTokenError) throw this.notSignedIn(`Your LinkedIn sign-in can't be read: ${sentence(error.message)}`);
      throw error;
    });
    if (!token) throw this.notSignedIn();
    if (isExpired(token.expiresAt, this.now())) {
      this.refreshing ??= this.store.renewing(() => this.tryRefresh()).finally(() => {
        this.refreshing = undefined;
      });
      token = await this.refreshing;
      if (!token) throw this.notSignedIn('Your LinkedIn sign-in has expired.');
    }
    return { accessToken: token.accessToken, scopes: token.scopes, expiresAt: token.expiresAt, ...memberFields(token.member) };
  }

  /** Whether a browser sign-in can start: it needs the LinkedIn app's credentials. */
  get canSignIn(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  private notSignedIn(reason = 'You are not signed in to LinkedIn.'): NotAuthenticatedError {
    // Why the last browser sign-in failed, which only the browser showed: otherwise Claude just hands out another link.
    const failure = this.loopback?.lastError;
    return new NotAuthenticatedError(reason, {
      lastFailure: failure && sentence(failure.message),
      // Without the app's credentials, they come first: linkedin_login would only fail.
      hint: this.canSignIn ? SIGN_IN_HINT : CREDENTIALS_HINT,
    });
  }

  /**
   * Undefined when the sign-in is over. Throws when LinkedIn couldn't be asked (a network failure, a rate limit or an
   * internal problem), as the refresh token is still good and signing in again would fail the same way.
   */
  private async tryRefresh(): Promise<StoredToken | undefined> {
    // Read again: another connector may have refreshed it while this one waited for its turn, and a slow read that began
    // before the last refresh ended gets here after it, with the token it replaced.
    const token = await this.store.read();
    if (!token) throw this.notSignedIn();
    if (!isExpired(token.expiresAt, this.now())) return token;
    if (!token.refreshToken || isExpired(token.refreshTokenExpiresAt, this.now()) || !this.canSignIn) return undefined;
    let refreshed: LinkedInTokens;
    try {
      // An answer that names no scopes grants those of the sign-in it renews (RFC 6749 §6), not the ones configured since.
      refreshed = await refreshAccessToken({ ...this.oauthApp(), scopes: token.scopes }, token.refreshToken);
    } catch (error) {
      if (!(error instanceof LinkedInOAuthError)) throw error;
      const { status } = error;
      if (status !== undefined && (status === 429 || status >= 500)) throw new LinkedInApiError(status, error.description ?? error.error, { requestId: error.requestId });
      return this.storedSince();
    }
    // Without a new refresh token, the current one stays in use.
    const kept = refreshed.refreshToken
      ? undefined
      : { refreshToken: token.refreshToken, refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt ?? token.refreshTokenExpiresAt };
    const next: StoredToken = { version: 1, ...refreshed, ...kept, member: token.member };
    // The new token works also when it can't be stored, as on a full disk: the next call then refreshes the old one again.
    const current = await this.store.replace(token.accessToken, next).catch(() => true);
    return current ? next : this.storedSince();
  }

  /**
   * The token that took the place of an expired one while that was being refreshed: another connector on this computer may
   * have refreshed it, or the user signed in again. Undefined when the expired one is still there; throws when the user signed out.
   */
  private async storedSince(): Promise<StoredToken | undefined> {
    const current = await this.store.read();
    if (!current) throw this.notSignedIn();
    return isExpired(current.expiresAt, this.now()) ? undefined : current;
  }

  async rememberMember(member: MemberInfo, session: LinkedInSession): Promise<void> {
    if (this.config.accessToken) {
      this.envMember = member;
      return;
    }
    const token = await this.store.read();
    // Not in a token stored since: the user may have signed in to another account while this member was looked up, and
    // everything they post would then name the wrong author.
    if (token?.accessToken !== session.accessToken || token.member?.id === member.id) return;
    // Only saves looking the member up again, so a full disk, say, mustn't fail what they are doing.
    await this.store.replace(token.accessToken, { ...token, member }).catch(() => {});
  }

  status(): Promise<AuthStatus> {
    return sessionStatus(
      () => this.getSession(),
      ({ name, scopes, expiresAt }) => {
        if (this.config.accessToken) return { source: 'environment', message: 'Using the access token from LINKEDIN_ACCESS_TOKEN.' };
        const expires = expiresAt === undefined ? '' : ` until ${new Date(expiresAt).toISOString().slice(0, 10)}`;
        const message = `Signed in${name ? ` as ${name}` : ''}${expires} (token stored in ${this.store.location}).`;
        // Scopes added to LINKEDIN_SCOPES after signing in (e.g. for comments) need a new sign-in to take effect.
        const missingScopes = this.config.scopes.filter((scope) => !scopes.includes(scope));
        if (missingScopes.length === 0) return { source: 'token-file', message };
        const [plural, them] = missingScopes.length > 1 ? ['s', 'them'] : ['', 'it'];
        const missing = `That sign-in predates the ${missingScopes.join(', ')} permission${plural} now configured: sign in again to grant ${them}.`;
        return { source: 'token-file', missingScopes, message: `${message} ${missing}` };
      },
    );
  }

  async login(reopen = false): Promise<LoginStart> {
    const flow = await this.startLoopback();
    const browserOpened = await this.open(flow.authorizationUrl, reopen);
    return {
      authorizationUrl: flow.authorizationUrl,
      expiresInSeconds: Math.max(0, Math.round((flow.expiresAt - this.now()) / 1000)),
      redirectUri: this.config.redirectUri,
      browserOpened,
      completion: flow.completion,
    };
  }

  /**
   * Starts the sign-in and resolves with the member's name once the browser flow completes (CLI use). `onNotOpened` is
   * called if the page didn't open in a browser here.
   */
  async loginAndWait(onUrl: (url: string) => void, onNotOpened: () => void = () => {}): Promise<string | undefined> {
    const flow = await this.startLoopback();
    onUrl(flow.authorizationUrl);
    void this.open(flow.authorizationUrl, false).then((opened) => opened || onNotOpened());
    return flow.completion;
  }

  /** Finishes the sign-in that is waiting with the address LinkedIn sent a browser to that can't reach this computer. */
  async finishLogin(address: string): Promise<string | undefined> {
    this.loopback ??= this.newLoopback();
    return this.loopback.finish(address);
  }

  /**
   * Opens a sign-in page once: every tool call made while signed out (parallel ones, retries) joins the sign-in
   * that is waiting, and would otherwise open another tab of it. Each sign-in has its own URL. Resolves with
   * whether the page opened. `reopen` opens it again once it has been open for a while: the user may have closed it.
   */
  private open(authorizationUrl: string, reopen: boolean): Promise<boolean> {
    if (this.opened?.url !== authorizationUrl || (reopen && this.now() - this.opened.at >= REOPEN_AFTER_MS)) {
      this.opened = { url: authorizationUrl, at: this.now(), result: this.options.openBrowser?.(authorizationUrl) ?? Promise.resolve(false) };
    }
    return this.opened.result;
  }

  private startLoopback() {
    this.loopback ??= this.newLoopback();
    return this.loopback.start();
  }

  private newLoopback(): LoopbackLogin {
    return new LoopbackLogin({ app: this.oauthApp(), redirectUri: this.config.redirectUri, onTokens: (tokens) => this.saveTokens(tokens) });
  }

  async logout(): Promise<boolean> {
    this.envMember = undefined;
    return this.store.clear();
  }

  async rejected(session: LinkedInSession): Promise<boolean> {
    if (this.config.accessToken) return false;
    // Not a token stored since, by a sign-in that finished while this one was in use.
    return this.store.replace(session.accessToken, undefined);
  }

  private async saveTokens(tokens: LinkedInTokens): Promise<string | undefined> {
    let member: MemberInfo | undefined;
    try {
      const { version, fetch } = this.options;
      const info = await new LinkedInClient({ accessToken: tokens.accessToken, version, apiBaseUrl: this.config.apiBaseUrl, fetch }).getUserInfo();
      member = memberInfo(info);
    } catch {
      // Without the openid/profile scopes there is no userinfo; posting will report the problem.
    }
    await this.store.write({ version: 1, ...tokens, member });
    return member?.name;
  }
}

function memberFields(member: MemberInfo | undefined): Partial<LinkedInSession> {
  return member ? { memberId: member.id, name: member.name, email: member.email, language: member.language } : {};
}
