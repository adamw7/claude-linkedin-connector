import type { CallToolResult } from '@modelcontextprotocol/server';
import { otherComputerHint, signInPageHint } from '../auth/local-auth.js';
import type { LinkedInAuth } from '../auth/types.js';
import { NotAuthenticatedError, sentence } from '../errors.js';
import { describeError, duration } from './errors.js';

/** How long a tool call waits for the user to finish signing in in the browser: MCP clients often give up on a call after 60 seconds. */
const SIGN_IN_WAIT_MS = 45_000;

export interface SignInOutcome {
  signedIn: boolean;
  name?: string;
  authorizationUrl?: string;
  expiresInSeconds?: number;
  message: string;
}

/** Local mode: starts a browser sign-in and waits a while for the user to finish it, or until `signal` is aborted, as nobody waits for the answer then. */
export async function startSignIn(
  login: NonNullable<LinkedInAuth['login']>,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal,
): Promise<SignInOutcome> {
  const start = await login();
  // A page that didn't open can't be approved while this call waits: the user needs its link now.
  const finished: SignInOutcome | undefined = start.browserOpened && !signal.aborted
    ? await Promise.race([
        start.completion.then(
          (name) => ({ signedIn: true, name, message: `Signed in to LinkedIn${name ? ` as ${name}` : ''}.` }),
          // A failed sign-in has closed its link, so there is nothing to open: the failure says what to do.
          (error: unknown) => ({ signedIn: false, message: sentence(error instanceof Error ? error.message : String(error)) }),
        ),
        sleep(SIGN_IN_WAIT_MS).then(() => undefined),
        new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ])
    : undefined;
  if (finished) return finished;
  // Little may be left of a sign-in that was already waiting.
  const valid = start.expiresInSeconds < 90 ? duration(start.expiresInSeconds) : `${Math.round(start.expiresInSeconds / 60)} minutes`;
  const link = start.browserOpened
    ? `The LinkedIn sign-in page is open in your browser; if it didn't appear, open this link (valid for ${valid}): ${start.authorizationUrl}`
    : `Open this link to sign in to LinkedIn and approve access (valid for ${valid}): ${start.authorizationUrl}`;
  const message = [link, signInPageHint(start.redirectUri), ...(start.browserOpened ? [] : [otherComputerHint(start.redirectUri)])].join(' ');
  return { signedIn: false, authorizationUrl: start.authorizationUrl, expiresInSeconds: start.expiresInSeconds, message };
}

/** A tool found the user signed out: sign them in now, so a retry works, rather than only saying how to. */
export async function signInFor(tool: string, error: NotAuthenticatedError, signIn: () => Promise<SignInOutcome>): Promise<CallToolResult> {
  let text: string;
  try {
    const outcome = await signIn();
    const waiting = outcome.authorizationUrl !== undefined;
    // The sign-in is under way, so how to start one is left out. One that failed again says why itself, so the previous
    // attempt's failure would only repeat it.
    const reason = waiting ? error.explanation : error.reason;
    text = outcome.signedIn
      ? `${outcome.message} Nothing was done yet: call ${tool} again to continue.`
      : `${reason} ${outcome.message}${waiting ? ' Once you have approved access, try again.' : ''}`;
  } catch (cause) {
    // E.g. missing app credentials or a busy callback port: that is what the user has to fix first.
    text = describeError(cause, 'local');
  }
  return { isError: true, content: [{ type: 'text', text }] };
}
