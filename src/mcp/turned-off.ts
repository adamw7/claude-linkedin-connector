import { FEATURES, PAGE_ENGAGEMENT, PAGES, READ_PAGE_COMMENTS } from '../linkedin/scopes.js';
import { HOMEPAGE, NAME } from '../version.js';
import type { Mode } from './errors.js';
import { settingName } from './options.js';

/**
 * The features that aren't turned on. Claude has no tools for them, and without being told of them would say that what they are for can't be done.
 * {@link READ_PAGE_COMMENTS} comes with the setting of another, as does {@link PAGE_ENGAGEMENT}, which is only named where the other is there without it.
 */
const featuresOff = (scopes: string[]) =>
  FEATURES.filter((feature) => !scopes.includes(feature.scope) && feature !== READ_PAGE_COMMENTS && (feature !== PAGE_ENGAGEMENT || scopes.includes(PAGES.scope)));

/** What Claude is told of them in every conversation, which is little, as most users never ask for them; linkedin_auth_status has the rest. */
export function mentionOff(scopes: string[]): string[] {
  const off = featuresOff(scopes);
  if (off.length === 0) return [];
  return [
    `Turned off, so there are no tools for it: ${off.map(({ gives }) => gives).join('; ')}. ` +
      "If the user asks for any of this, don't say that it can't be done: linkedin_auth_status says how to turn it on. Otherwise, don't bring it up.",
  ];
}

const HOW: Record<Mode, string> = {
  local:
    'The user turns on what they want in the settings of the Claude Desktop extension or the Claude Code plugin; ' +
    `if setup added the connector to Claude Code, with "npx ${NAME}@latest setup --yes" and the option named like the variable, such as --list-pages for LINKEDIN_LIST_PAGES; ` +
    'or, set up another way, with the variable set to true where the connector is configured. Then they sign in again.',
  remote: 'Whoever runs the server sets the variable to true and restarts it. Then the user disconnects the connector in Claude and connects it again.',
};

/** The settings that are off, what each is for and how to turn it on; undefined when none are. */
export function turnedOff(mode: Mode, scopes: string[]): string | undefined {
  const off = featuresOff(scopes);
  if (off.length === 0) return undefined;
  const settings = off.map((feature) => `${settingName(mode, feature)} for ${feature.gives}`).join('; ');
  return (
    `These settings are off: ${settings}. ${mode === 'local' ? 'Their' : "The server's"} LinkedIn app needs the Community Management API first: with one of these on, signing in fails without it. ` +
    "LinkedIn gives it only to an app without other products, so not to one that has those for signing in and posting: it takes a second app, whose Client ID and Client Secret the connector then needs instead, and which does for signing in and posting too. " +
    'LinkedIn reviews the request first, and takes only registered organizations. ' +
    `Nobody has confirmed yet that signing in with such an app works, so tell the user before they apply, and give them ${HOMEPAGE}/issues/184. ${HOW[mode]}`
  );
}
