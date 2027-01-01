import { z } from 'zod';
import type { LinkedInClient } from '../../linkedin/client.js';
import { LIST_PAGES } from '../../linkedin/scopes.js';
import { organizationUrn, pageUrl } from '../../linkedin/urn.js';
import { advise } from '../advice.js';
import { mapParallel } from '../parallel.js';
import type { Toolkit } from '../toolkit.js';

/** What linkedin.com calls the roles the API names differently, or with other words. */
const ROLES: Record<string, string> = {
  ADMINISTRATOR: 'super admin',
  CONTENT_ADMINISTRATOR: 'content admin',
  CONTENT_ADMIN: 'content admin',
};
const roleName = (role: string): string => ROLES[role] ?? role.toLowerCase().replaceAll('_', ' ');
/** The roles that let the member post, comment and react as the Page. */
const POSTING_ROLES = ['super admin', 'content admin'];

/** The most names asked for one by one, of the few requests a day LinkedIn allows apps in development. */
const MAX_SINGLE_LOOKUPS = 20;
const PARALLEL_LOOKUPS = 4;

/**
 * The names of these Pages, by their numbers, as far as LinkedIn tells them. It gives a Page's own super admins its name one by
 * one. For the others there is only a request for several at once, which apps that are still in development may not make.
 */
async function lookUpNames(client: LinkedInClient, pages: Array<{ id: string; roles: string[] }>): Promise<Record<string, string | undefined>> {
  const administered = pages.filter(({ roles }) => roles.includes('super admin')).slice(0, MAX_SINGLE_LOOKUPS);
  const names = Object.fromEntries(
    await mapParallel(administered, PARALLEL_LOOKUPS, async ({ id }) => [id, await client.getPageName(id).catch(() => undefined)] as const),
  );
  const unnamed = pages.filter(({ id }) => names[id] === undefined).map(({ id }) => id);
  return unnamed.length > 0 ? { ...names, ...(await client.getPageNames(unnamed).catch(() => ({}))) } : names;
}

/** Finding the Pages the member may act as, which needs the Community Management API. */
export function registerPageTools({ listsPages, organizations, pageNames, tool }: Toolkit): void {
  if (!listsPages) return;

  tool(
    'linkedin_list_pages',
    {
      title: 'List your LinkedIn Pages',
      description:
        'Lists the LinkedIn Pages the signed-in member has a role on, with their names.' +
        (organizations ? ' Use it when the user names a Page to act as, and pass its organization on to the tool that posts, comments or reacts.' : ''),
      inputSchema: z.object({}),
      outputSchema: z.object({
        pages: z.array(
          advise(
            z.object({
              organization: z.string().describe('The URN of the Page.'),
              name: z.string().optional().describe("Missing when LinkedIn doesn't tell it."),
              url: z.string(),
              roles: z.array(z.string()),
              canPost: z.boolean().describe('Whether the member may post, comment and react as this Page.'),
            }),
            "LinkedIn doesn't tell the name of those without one: have the user open the url to see which Page it is.",
            ({ name }) => name === undefined,
          ),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, { connect }) => {
      const { client } = await connect(LIST_PAGES);
      const roles = new Map<string, string[]>();
      for (const { organization, role } of await client.getPageRoles()) {
        // Not a brand's (urn:li:organizationBrand:…), as which the connector can't act.
        const id = /^urn:li:organization:(\d+)$/.exec(organization)?.[1];
        if (id !== undefined) roles.set(id, [...new Set([...(roles.get(id) ?? []), roleName(role)])]);
      }
      const pages = [...roles].map(([id, roles]) => ({ id, roles }));
      const names = await lookUpNames(client, pages);
      return {
        pages: pages.map(({ id, roles }) => {
          const [organization, name] = [organizationUrn(id), names[id]];
          // For the question whether to post as it, which is likely to come next.
          if (name !== undefined) pageNames.set(organization, name);
          return { organization, name, url: pageUrl(organization), roles, canPost: roles.some((role) => POSTING_ROLES.includes(role)) };
        }),
      };
    },
  );
}
