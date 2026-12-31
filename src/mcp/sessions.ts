import { setTimeout as delay } from 'node:timers/promises';
import { SIGN_IN_HINT } from '../auth/local-auth.js';
import type { LinkedInSession } from '../auth/types.js';
import { NotAuthenticatedError } from '../errors.js';
import { LinkedInClient } from '../linkedin/client.js';
import type { Feature } from '../linkedin/scopes.js';
import type { Connect } from './call.js';
import { RECONNECT_HINT } from './errors.js';
import { type ConnectorOptions, settingName } from './options.js';
import type { Report } from './progress.js';
import { signedInAs, signInFor, startSignIn } from './sign-in.js';

/** The tool call a LinkedIn client is for. */
export interface Caller {
  /** The tool's name. */
  name: string;
  signal: AbortSignal;
  report: Report;
  /** Whether Claude has asked the user already, who can't have been told as whom, if they have yet to sign in. */
  askedAlready: boolean;
}

/** Signing the user in, and the LinkedIn client for whoever is signed in. */
export function createSessions(options: ConnectorOptions) {
  const { mode, auth, sleep = delay } = options;
  const login = auth.login?.bind(auth);
  /** Local mode: starts a browser sign-in and waits a while, unless `signal` is aborted, for the user to finish it; `reopen` as for {@link LinkedInAuth.login}. */
  const signIn = login && ((signal: AbortSignal, report: Report, reopen = false) => startSignIn(() => login(reopen), sleep, signal, report));

  /** The session there is now; undefined when the user isn't signed in. */
  const currentSession = (): Promise<LinkedInSession | undefined> =>
    auth.getSession().catch((error: unknown) => {
      if (error instanceof NotAuthenticatedError) return undefined;
      throw error;
    });

  /** Forgets a token LinkedIn rejected; false when that didn't happen, as it isn't the stored one (any more) or can't be removed. */
  const forget = (session: LinkedInSession): Promise<boolean> => auth.rejected?.(session).catch(() => false) ?? Promise.resolve(false);

  /**
   * The client for the signed-in member; `feature` is one the call needs, which a sign-in from before it was turned on lacks.
   * `renewToken` gets a token to go on with when LinkedIn rejects the session's.
   */
  const openClient = async (
    feature: Feature | undefined,
    signal: AbortSignal,
    renewToken: (session: LinkedInSession) => Promise<string | undefined>,
  ): ReturnType<Connect> => {
    const session = await auth.getSession();
    if (feature && !session.scopes.includes(feature.scope)) {
      // Local mode signs the user in again on this error, which also says if the LinkedIn app lacks the product.
      throw new NotAuthenticatedError(
        mode === 'local'
          ? `Your LinkedIn sign-in predates turning on ${settingName(mode, feature)}, so LinkedIn doesn't allow this yet.`
          : `Your LinkedIn connection predates ${feature.variable} being turned on for this connector, so LinkedIn doesn't allow this yet.`,
        { hint: mode === 'local' ? SIGN_IN_HINT : RECONNECT_HINT },
      );
    }
    const { version, apiBaseUrl, fetch } = options;
    const client = new LinkedInClient({ accessToken: session.accessToken, version, apiBaseUrl, fetch, signal, sleep, renewToken: () => renewToken(session) });
    return { client, session };
  };

  /** Opens the LinkedIn client for one tool call; in local mode, has the user sign in first if they have to. */
  const connecting = ({ name, signal, report, askedAlready }: Caller): Connect => {
    const signInNow = signIn && ((error: NotAuthenticatedError) => signInFor(error, () => signIn(signal, report)));
    /** Ends a call although the user has just signed in, when they may not know as whom it would go on. */
    const callAgain = (signedIn: string) => new NotAuthenticatedError(`${signedIn} Nothing was done yet: call ${name} again to continue.`);
    // A token LinkedIn no longer accepts is as good as none once it is forgotten: have the user sign in now, rather than say
    // how to, while status and linkedin_login would still report them signed in. A remote server has them reconnect instead.
    const renewToken = async (session: LinkedInSession): Promise<string | undefined> => {
      const forgotten = await forget(session);
      if (!signInNow) return undefined;
      // Another call, or another connector on this computer, may have found out first: the user has then signed in again
      // since, or is about to. A token that is still there is one they have to replace themselves.
      const since = forgotten ? undefined : await currentSession();
      if (since?.accessToken === session.accessToken) return undefined;
      const signedIn = since
        ? signedInAs(since.name)
        : await signInNow(new NotAuthenticatedError('LinkedIn rejected your sign-in: it has expired or been revoked.'));
      const next = since ?? (await auth.getSession());
      // What the user approved, they approved for the account they were signed in with.
      if (session.memberId === undefined || next.memberId !== session.memberId) throw callAgain(signedIn);
      return next.accessToken;
    };
    return async (feature) => {
      try {
        return await openClient(feature, signal, renewToken);
      } catch (error) {
        if (!signInNow || !(error instanceof NotAuthenticatedError)) throw error;
        const signedIn = await signInNow(error);
        // The connector's question, still to come, names the account. If Claude has asked the user already, it couldn't tell them which it is.
        if (askedAlready) throw callAgain(signedIn);
        return openClient(feature, signal, renewToken);
      }
    };
  };

  return { signIn, connecting, currentSession };
}

export type Sessions = ReturnType<typeof createSessions>;
