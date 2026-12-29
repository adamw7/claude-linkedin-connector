/** Thrown when a LinkedIn REST or upload call returns a non-2xx response. */
export class LinkedInApiError extends Error {
  override readonly name = 'LinkedInApiError';

  constructor(
    readonly status: number,
    message: string,
    readonly details: {
      code?: string;
      serviceErrorCode?: number;
      retryAfter?: string;
      /** LinkedIn's ID for the request, by which its support can look it up. */
      requestId?: string;
    } = {},
  ) {
    super(message);
  }
}

/** Whether this is LinkedIn's OAuth error for a wrong Client ID or Client Secret. */
export const refusesCredentials = (error: unknown) => error === 'invalid_client' || error === 'invalid_client_id';

/** Thrown when LinkedIn's OAuth endpoints reject a code or refresh token. */
export class LinkedInOAuthError extends Error {
  override readonly name = 'LinkedInOAuthError';

  constructor(
    readonly error: string,
    readonly description?: string,
    /** The HTTP status, when LinkedIn's token endpoint answered with the error, and LinkedIn's ID for that request. */
    readonly status?: number,
    readonly requestId?: string,
  ) {
    super(description ? `${error}: ${description}` : error);
  }

  /** Whether LinkedIn refused the app's Client ID or Client Secret, so that signing in fails until they are corrected. */
  get refusedCredentials(): boolean {
    return refusesCredentials(this.error);
  }
}

/** LinkedIn's ID for the request that failed, also when that is only the cause of `error`; undefined when LinkedIn gave none. */
export function linkedInRequestId(error: unknown): string | undefined {
  // Causes can form a loop, so only the first few are looked at.
  for (let at = error, left = 5; at instanceof Error && left > 0; at = at.cause, left--) {
    if (at instanceof LinkedInApiError) return at.details.requestId;
    if (at instanceof LinkedInOAuthError) return at.requestId;
  }
  return undefined;
}

/**
 * LinkedIn may have published something although the request for it failed, e.g. it didn't answer in time; the
 * message says where to look before trying again, so it isn't published twice. `cause` is the failure.
 */
export class UnconfirmedError extends Error {
  override readonly name = 'UnconfirmedError';
}

/** The MCP client cancelled the tool call; thrown before anything more is sent, so nothing is published after it. */
export class CancelledError extends Error {
  override readonly name = 'CancelledError';

  constructor() {
    super('The request was cancelled.');
  }
}

/**
 * How the question whether to go ahead ended without a yes. `closed`: by the user, or by an app that says it can show questions but
 * has nobody to show them to, as Claude Code does when it runs in a script. `blank`: it came back accepted, but without the yes it
 * asks for, because the user overlooked that, or the app accepts questions by itself.
 */
export type NoApproval = 'declined' | 'closed' | 'blank';

/** What the user turns on in the connector's question to say yes. */
export const APPROVE_LABEL = 'Yes, go ahead';

/** The user was asked whether to go ahead, and didn't say yes. */
export class DeclinedError extends Error {
  override readonly name = 'DeclinedError';

  constructor(how: NoApproval) {
    super(NOT_APPROVED[how]);
  }
}

const NOT_APPROVED: Record<NoApproval, string> = {
  declined: "The user was asked to approve this and didn't, so nothing was done. Ask them what they would like instead before trying again.",
  closed:
    "The connector's question was closed without an answer, so nothing was done. If the user closed it, ask them what they would like instead before trying again. " +
    "If they never saw it, this app can't show it, as when Claude Code runs in a script (claude -p), and trying again won't help, not even after a yes in the chat. " +
    "Tell them to do this in an app that shows it, or that LINKEDIN_ASK_APPROVAL=false turns the question off: then only Claude can ask them, and in a script nobody does. That is for them to decide: don't change it yourself.",
  blank:
    `The connector's question was sent back without a yes to "${APPROVE_LABEL}", so nothing was done. If the user saw it, ask them whether they want this: if so, call the tool again, and have them turn that on before they accept. ` +
    "If they never saw it, this app accepts questions by itself, and trying again won't help, not even after a yes in the chat: tell them to do this in an app, or with settings, that lets them answer.",
};

/** Starts the note, in "not signed in" messages, on why the last browser sign-in failed. */
const LAST_FAILURE = 'The last sign-in attempt failed:';

/**
 * There is no usable LinkedIn token. The message says why (`reason`), why the last sign-in failed, if one did, and how
 * to get a token (`hint`); whoever signs the user in right away needs only some of these.
 */
export class NotAuthenticatedError extends Error {
  override readonly name = 'NotAuthenticatedError';

  constructor(
    readonly reason: string,
    readonly details: { lastFailure?: string; hint?: string } = {},
  ) {
    const { lastFailure, hint } = details;
    super([reason, lastFailure && `${LAST_FAILURE} ${lastFailure}`, hint].filter(Boolean).join(' '));
  }

  /** The message without the hint. */
  get explanation(): string {
    return new NotAuthenticatedError(this.reason, { lastFailure: this.details.lastFailure }).message;
  }
}

/** A tool argument is invalid in a way the input schema cannot express. */
export class UserInputError extends Error {
  override readonly name = 'UserInputError';
}

/** Explains `cause`, a failure, to the user where its own message or the generic advice wouldn't help. */
export const explained = (cause: unknown, message: string) => new UserInputError(message, { cause });

/** Required configuration is missing or malformed. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** `text` ending in a full stop, unless another mark ends it, so a sentence can follow it; LinkedIn's own messages often lack one. */
export function sentence(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
