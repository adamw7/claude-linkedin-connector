import type { LinkedInSession } from '../auth/types.js';
import { lookUpMember, memberInfo } from '../auth/member.js';
import { explained, LinkedInApiError, sentence } from '../errors.js';
import type { LinkedInClient } from '../linkedin/client.js';
import { LIST_PAGES } from '../linkedin/scopes.js';
import { isOrganizationUrn, organizationId, organizationUrn, pageUrl, personUrn } from '../linkedin/urn.js';
import { oneLine } from './approval.js';
import { isSignedOut } from './errors.js';
import type { ConnectorOptions } from './options.js';
import { en, type Wording } from './wording/index.js';

/**
 * The name of a Page, as far as LinkedIn tells it. Its super admins get it directly; others only in a request for several, which
 * LinkedIn refuses apps that are still in development. It is only for the user's convenience, so nothing fails without it but a
 * call that would fail anyway, as LinkedIn no longer accepts the sign-in.
 */
async function pageName(client: LinkedInClient, urn: string): Promise<string | undefined> {
  const id = organizationId(urn);
  const untold = (error: unknown) => {
    if (isSignedOut(error)) throw error;
    return undefined;
  };
  return (await client.getPageName(id).catch(untold)) ?? (await client.getPageNames([id]).catch(untold))?.[id];
}

/** Who acts on LinkedIn: the signed-in member, or a Page of theirs. */
export function createActors({ auth, scopes, askApproval = true }: ConnectorOptions) {
  const listsPages = scopes.includes(LIST_PAGES.scope);

  const memberUrn = async (client: LinkedInClient, session: LinkedInSession): Promise<string> => {
    if (session.memberId) return personUrn(session.memberId);
    try {
      const member = memberInfo(await lookUpMember(client, session.scopes));
      await auth.rememberMember(member, session);
      // For the question to the user, which must read the same when the call comes again with the answer: they'd be asked twice otherwise.
      // Their ID is for the code that may come with it, which counts for this member only.
      Object.assign(session, { memberId: member.id, name: member.name, language: member.language });
      return personUrn(member.id);
    } catch (error) {
      if (error instanceof LinkedInApiError && error.status === 403) {
        throw explained(
          error,
          'Could not look up your LinkedIn member ID: the token has neither the "openid" and "profile" scopes nor "r_basicprofile". Add the "Sign In with LinkedIn using OpenID Connect" product to your LinkedIn app and sign in again. ' +
            'If LinkedIn doesn\'t let you add it, as the app has the Community Management API, make sure that LINKEDIN_SCOPES, if it is set, has r_basicprofile, and sign in again.',
        );
      }
      throw error;
    }
  };

  /** The names of Pages by URN, once looked up: a question to the user must read the same when the call comes again with the answer. */
  const pageNames = new Map<string, string | undefined>();

  /** A Page as the user knows it: by its name, if that was looked up, and by its address, which shows them which one it is. Hardly anyone knows its number. */
  const describePage = (urn: string, words: Wording = en): string => {
    const name = pageNames.get(urn);
    return words.page(name && oneLine(name), pageUrl(urn));
  };

  /** Who `actor` is, for a question to the user. */
  const actorName = async (words: Wording, client: LinkedInClient, actor: string, { name, scopes }: LinkedInSession): Promise<string> => {
    if (!isOrganizationUrn(actor)) return name ?? words.you;
    // Not for a question that nobody is asked.
    if (askApproval && listsPages && scopes.includes(LIST_PAGES.scope) && !pageNames.has(actor)) pageNames.set(actor, await pageName(client, actor));
    return describePage(actor, words);
  };

  /** The URN of the Page given as `organization`. */
  const pageUrn = (organization: string): string =>
    organizationUrn(organization, listsPages ? 'Find the Page by its name with linkedin_list_pages, and pass the organization that gives.' : undefined);

  const actorUrn = async (client: LinkedInClient, session: LinkedInSession, organization: string | undefined) =>
    organization ? pageUrn(organization) : memberUrn(client, session);

  /**
   * Runs `operation` for `actor`. The generic message for a 403 suggests signing in again, which won't fix the ones
   * explained here instead: a Page refuses its actions to members without the right role on it, and `refusal`, when
   * given, says why a post may refuse the member although their sign-in has the scope the action needs.
   */
  const actingAs = async <T>(actor: string, operation: () => Promise<T>, refusal?: (detail: string) => string): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
      const detail = sentence(error.message);
      if (isOrganizationUrn(actor)) {
        throw explained(
          error,
          `LinkedIn didn't let you act as ${describePage(actor)}: ${detail} ` +
            "Only a Page's super admins and content admins can post, comment and react as it: check your role on the Page, and that it is the right Page.",
        );
      }
      throw refusal ? explained(error, refusal(detail)) : error;
    }
  };

  return { pageNames, describePage, actorName, pageUrn, actorUrn, actingAs };
}
