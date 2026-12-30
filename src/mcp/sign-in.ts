import { otherComputerHint, signInPageHint } from '../auth/local-auth.js';
import type { LinkedInAuth } from '../auth/types.js';
import { NotAuthenticatedError, sentence } from '../errors.js';
import { duration } from './errors.js';
import type { Report } from './progress.js';

/** How long a tool call waits for the user to finish signing in in the browser: MCP clients often give up on a call after 60 seconds. */
const SIGN_IN_WAIT_MS = 45_000;

/** Where the user pastes the address of the page their browser can't reach, and what Claude does with it. */
export const PASTE_TO_CLAUDE = 'paste it here in the chat: Claude finishes the sign-in with it (linkedin_login with that address)';

export interface SignInOutcome {
  signedIn: boolean;
  name?: string;
  authorizationUrl?: string;
  expiresInSeconds?: number;
  message: string;
}

/** Says that the user is signed in, and as whom when that is known. */
export const signedInAs = (name: string | undefined): string => `Signed in to LinkedIn${name ? ` as ${name}` : ''}.`;

/** Local mode: starts a browser sign-in and waits a while for the user to finish it, or until `signal` is aborted, as nobody waits for the answer then. */
export async function startSignIn(
  login: NonNullable<LinkedInAuth['login']>,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal,
  report: Report,
): Promise<SignInOutcome> {
  const start = await login();
  // The page may have opened behind Claude's window, where nothing else would tell the user what the call is waiting for.
  if (start.browserOpened) report("Waiting for you to approve access on LinkedIn's sign-in page in your browser");
  // A page that didn't open can't be approved while this call waits: the user needs its link now.
  const finished: SignInOutcome | undefined = start.browserOpened && !signal.aborted
    ? await Promise.race([
        start.completion.then(
          (name) => ({ signedIn: true, name, message: signedInAs(name) }),
          // A failed sign-in has closed its link, so there is nothing to open: the failure says what to do.
          (error: unknown) => ({ signedIn: false, message: sentence(error instanceof Error ? error.message : String(error)) }),
        ),
        sleep(SIGN_IN_WAIT_MS).then(() => undefined),
        new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ])
    : undefined;
  if (finished) {
    report(finished.message);
    return finished;
  }
  // Little may be left of a sign-in that was already waiting.
  const valid = start.expiresInSeconds < 90 ? duration(start.expiresInSeconds) : `${Math.round(start.expiresInSeconds / 60)} minutes`;
  const link = start.browserOpened
    ? `The LinkedIn sign-in page is open in your browser; if it didn't appear, open this link (valid for ${valid}): ${start.authorizationUrl}`
    : `Open this link to sign in to LinkedIn and approve access (valid for ${valid}): ${start.authorizationUrl}`;
  const message = [link, signInPageHint(start.redirectUri), ...(start.browserOpened ? [] : [otherComputerHint(start.redirectUri, PASTE_TO_CLAUDE)])].join(' ');
  return { signedIn: false, authorizationUrl: start.authorizationUrl, expiresInSeconds: start.expiresInSeconds, message };
}

/**
 * A tool found the user signed out, as `error` says: has them sign in now, rather than only saying how to, so that the call can
 * go on. Resolves with whom they signed in as; rejects with what they have to do if they aren't signed in yet, which ends the call.
 */
export async function signInFor(error: NotAuthenticatedError, signIn: () => Promise<SignInOutcome>): Promise<string> {
  // Fails e.g. for missing app credentials or a busy callback port: that is what the user has to fix first.
  const { signedIn, message, authorizationUrl } = await signIn();
  if (signedIn) return message;
  // While the sign-in is under way, how to start one is left out. One that failed again says why itself, so the previous
  // attempt's failure would only repeat it.
  throw new NotAuthenticatedError(
    authorizationUrl === undefined ? `${error.reason} ${message}` : `${error.explanation} ${message} Once you have approved access, try again.`,
  );
}
