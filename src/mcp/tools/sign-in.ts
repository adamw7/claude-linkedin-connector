import { z } from 'zod';
import { ACCESS_TOKEN_HINT, STILL_CONNECTED_HINT, SWITCH_ACCOUNT_HINT } from '../../auth/local-auth.js';
import { UserInputError } from '../../errors.js';
import { given } from '../inputs.js';
import { signedInAs } from '../sign-in.js';
import type { Toolkit } from '../toolkit.js';
import { turnedOff } from '../turned-off.js';

/** Sign-in status, and signing in and out in local mode. */
export function registerSignInTools(toolkit: Toolkit): void {
  const { mode, scopes, auth, signIn, tool, updateNotice } = toolkit;
  // Nothing is said of it when all is on: Claude pays for every word about a tool in every conversation.
  const off = turnedOff(mode, scopes);

  tool(
    'linkedin_auth_status',
    {
      title: 'LinkedIn sign-in status',
      description: `Reports whether LinkedIn is connected, as whom, until when, and with which scopes${off === undefined ? '' : ', and how to turn on what is turned off'}.`,
      inputSchema: z.object({}),
      outputSchema: z.object({
        authenticated: z.boolean(),
        source: z.string(),
        name: z.string().optional(),
        email: z.string().optional(),
        memberUrn: z.string().optional(),
        expiresAt: z.string().optional(),
        scopes: z.array(z.string()),
        missingScopes: z.array(z.string()).optional().describe('Configured scopes the sign-in predates; signing in again grants them.'),
        message: z.string(),
        update: z.string().optional().describe('When a newer version of the connector is out: tell the user how to get it.'),
        ...(off === undefined ? {} : { turnedOff: z.string().describe('How to turn on what there are no tools for. Tell the user only of what they asked for.') }),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ ...(await auth.status()), update: updateNotice?.(), turnedOff: off }),
  );

  if (signIn && auth.logout) {
    tool(
      'linkedin_login',
      {
        title: 'Sign in to LinkedIn',
        description:
          "Opens LinkedIn's sign-in page in the user's browser and waits a while for them to approve access. Use it when the user asks to connect or switch LinkedIn accounts. If it returns a link, show it to the user; once they say they approved access, retry what they asked for. If they closed the page, call this again. If they give you the address of a page that couldn't be reached, pass it as address. " +
          'To switch accounts, the user must sign out of linkedin.com in that browser first, as LinkedIn signs in whoever is signed in there.',
        inputSchema: z.object({
          force: z.boolean().default(false).describe(
            'Start a new sign-in even if already signed in: to switch accounts, or when LinkedIn rejected the stored token.',
          ),
          address: z.string().max(4000).optional().describe(
            "The whole address of the page the user's browser ended on after they approved access, if it couldn't be reached, which finishes the sign-in. Only as the user gives it.",
          ),
        }),
        outputSchema: z.object({
          alreadySignedIn: z.boolean(),
          signedIn: z.boolean().describe('Whether the user is signed in now.'),
          name: z.string().optional(),
          authorizationUrl: z.string().optional().describe('The sign-in link, while it waits for the user.'),
          expiresInSeconds: z.number().optional(),
          message: z.string(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args, { signal, report }) => {
        const address = given(args.address);
        if (address !== undefined && auth.finishLogin) {
          const name = await auth.finishLogin(address);
          return { alreadySignedIn: false, signedIn: true, name, message: signedInAs(name) };
        }
        const before = await auth.status().catch((error: unknown) => {
          // A stored sign-in that can't be refreshed now mustn't stop the new one the user asked for.
          if (args.force) return undefined;
          throw error;
        });
        if (!args.force && before?.authenticated && !before.missingScopes) return { alreadySignedIn: true, signedIn: true, message: before.message };
        // The sign-in would succeed, and the tools would go on using LINKEDIN_ACCESS_TOKEN.
        if (before?.source === 'environment') throw new UserInputError(`The connector uses the access token in LINKEDIN_ACCESS_TOKEN. ${ACCESS_TOKEN_HINT}`);
        const outcome = await signIn!(signal, report, true);
        // Users force a sign-in to switch accounts, but LinkedIn keeps whoever is signed in to linkedin.com in the browser.
        if (args.force && outcome.signedIn && before?.memberUrn !== undefined && (await auth.status()).memberUrn === before.memberUrn) {
          outcome.message += ` That is the account you were already signed in with. ${SWITCH_ACCOUNT_HINT}`;
        }
        return { alreadySignedIn: false, ...outcome };
      },
    );

    tool(
      'linkedin_logout',
      {
        title: 'Sign out of LinkedIn',
        description: 'Deletes the locally stored LinkedIn token. LinkedIn tools stop working until the user signs in again.',
        inputSchema: z.object({}),
        outputSchema: z.object({ removed: z.boolean(), message: z.string() }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      async () => {
        const removed = await auth.logout!();
        if ((await auth.status()).source === 'environment') {
          return { removed, message: `${removed ? 'The stored LinkedIn token was deleted. ' : ''}${STILL_CONNECTED_HINT}` };
        }
        return {
          removed,
          message: removed
            ? 'Signed out: the stored LinkedIn token was deleted. To also revoke the app, visit https://www.linkedin.com/mypreferences/d/data-sharing-for-permitted-services'
            : 'There was no stored LinkedIn token.',
        };
      },
    );
  }
}
