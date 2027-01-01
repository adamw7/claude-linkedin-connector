import { HOMEPAGE, NAME } from '../version.js';

// What to do about signing in. Both modes load these, so they are apart from the sign-in itself, which only local mode may load.

/**
 * Claude reads this (linkedin_auth_status), so it names no terminal command: most installs (the Claude Desktop
 * extension, a clone set up with `npm run setup`) have no `claude-linkedin-connector` on the PATH, nor the app
 * credentials in the shell.
 */
export const SIGN_IN_HINT = "Ask Claude to run the linkedin_login tool, which opens LinkedIn's sign-in page in your browser.";

/** LinkedIn signs in whoever is signed in to linkedin.com in the browser, so signing in again alone doesn't switch accounts. */
export const SWITCH_ACCOUNT_HINT =
  'If you meant to switch to another LinkedIn account, sign out of linkedin.com in your browser first, then sign in again: LinkedIn signs in whoever is signed in there.';

/**
 * LinkedIn shows a redirect URL its app doesn't list, or a Client ID it doesn't know, on its own page and never
 * sends the browser back, so the connector can't tell that the sign-in failed: only say what to check.
 */
export function signInPageHint(redirectUri: string): string {
  return (
    `If LinkedIn shows an error instead of asking you to approve access, add ${redirectUri} to the authorized redirect URLs ` +
    `on the Auth tab of your LinkedIn app at https://www.linkedin.com/developers/apps, exactly as written, and check that the connector's Client ID is the app's.`
  );
}

/**
 * For a sign-in page that didn't open here, often because this is a server the user is connected to: LinkedIn sends their
 * browser to localhost, which is then their own computer, where no connector listens. `paste` says where the address it ends on goes.
 */
export function otherComputerHint(redirectUri: string, paste: string): string {
  const { host } = new URL(redirectUri);
  return (
    `If your browser is on another computer than the connector, for example because you use Claude over SSH, approving access ends on a page at ${host} that can't be reached. ` +
    `That is fine: copy the whole address of that page from the address bar, and ${paste}.`
  );
}

/** For a stored token LinkedIn rejects: linkedin_login alone would report "already signed in". */
export const REAUTH_HINT =
  'To sign in again, run the linkedin_login tool with force: true. ' +
  'If LINKEDIN_ACCESS_TOKEN is set, replace it with a fresh token instead.';

/** LINKEDIN_ACCESS_TOKEN outranks the token a sign-in stores, so signing in again changes nothing while it is set. */
export const ACCESS_TOKEN_HINT =
  'Replace LINKEDIN_ACCESS_TOKEN with a fresh token, or remove it to sign in through the browser instead: ' +
  'while it is set, the connector ignores the token a sign-in stores.';

/** Signing out deletes the token a sign-in stored, which changes nothing while LINKEDIN_ACCESS_TOKEN is set. */
export const STILL_CONNECTED_HINT =
  'The connector is still connected, as it uses the access token in LINKEDIN_ACCESS_TOKEN. ' +
  'To sign out, remove LINKEDIN_ACCESS_TOKEN where the connector is configured, then restart Claude.';

/**
 * Without the LinkedIn app's credentials the browser sign-in can't start, so this, not SIGN_IN_HINT, is what to fix
 * first. Most users configure them in the Claude Desktop extension's settings, which it names as the extension does.
 * Whoever installed the connector another way may not know yet that it takes a LinkedIn app, so it links to how to create one.
 */
export const CREDENTIALS_HINT =
  'LinkedIn sign-in needs the Client ID and Client Secret of a LinkedIn app of your own. ' +
  `If you have none yet, create one first, which is free and takes about five minutes: ${HOMEPAGE}#quick-start. ` +
  'Then enter them as "LinkedIn Client ID" and "LinkedIn Client Secret" in the Claude Desktop extension\'s settings, ' +
  `run "npx ${NAME}@latest setup" in a terminal for Claude Code, which asks for them, ` +
  'or set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET where the connector is configured, and restart Claude. Or provide LINKEDIN_ACCESS_TOKEN directly.';
