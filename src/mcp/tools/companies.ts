import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import { foldField, foldText, matchesWords } from '../../linkedin/search-text.js';
import { LIST_PAGES } from '../../linkedin/scopes.js';
import { companyTag } from '../../linkedin/text.js';
import { companyAddress, organizationId, pageUrl } from '../../linkedin/urn.js';
import { isSignedOut } from '../errors.js';
import { given } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

/** Finding the exact name and the ID of a company, both of which tagging it takes. */
export function registerCompanyTools({ history, listsPages, settingName, tool }: Toolkit): void {
  if (!history && !listsPages) return;

  const lookedUp = "by the address of its Page, such as linkedin.com/company/acme";
  tool(
    'linkedin_find_company',
    {
      title: 'Find a company to tag',
      description:
        "Finds the exact name and the ID of a company's LinkedIn Page, which tagging it in a post takes: " +
        [...(history ? ['those the user has tagged from this computer before, by name'] : []), ...(listsPages ? [`any, ${lookedUp}`] : [])].join('; or ') +
        '. Use it before you ask the user for them. Returns the tag to put in the text of the post.',
      inputSchema: z.strictObject({
        company: z.string().optional().describe(
          [...(history ? ['Its name, or the start of it'] : []), ...(listsPages ? ['The address of its Page'] : [])].join('. ') + (history ? '. Leave it out for all that were tagged before.' : '.'),
        ),
      }),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string(),
            organization: z.string(),
            url: z.string(),
            tag: z.string().describe('Goes in the text of the post as it is.'),
            lastTaggedAt: z.string().optional(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { connect }) => {
      const company = given(args.company);
      const address = company === undefined ? undefined : companyAddress(company);
      const described = (name: string, organization: string, lastTaggedAt?: string) => ({ name, organization, url: pageUrl(organization), tag: companyTag(name, organization), lastTaggedAt });
      const remembered = (await history?.companies()) ?? [];
      const known = remembered.filter(({ name, organization }) =>
        address === undefined ? matchesWords(foldField(name), foldText(company ?? '')) : organizationId(organization) === address,
      );
      const before = { companies: known.map(({ name, organization, taggedAt }) => described(name, organization, taggedAt)) };
      // LinkedIn is asked for the name of a Page given by its address, as it may have another since, or the tag was wrong.
      if (company === undefined || (known.length > 0 && (address === undefined || !listsPages))) return before;
      const elsewhere =
        "Ask the user for the exact name of its LinkedIn Page and its ID: the number after currentCompany in the address of the search that opens when they click the number of employees on the Page.";
      if (address === undefined) {
        const byAddress = listsPages ? ` Or ask for ${lookedUp.replace(/^by /, '')}, and pass that.` : '';
        throw new UserInputError(`${history ? `No company like "${company}" was tagged from this computer yet.` : `"${company}" is not the address of a Page.`} ${elsewhere}${byAddress}`);
      }
      if (!listsPages) {
        throw new UserInputError(`Looking up a Page by its address needs ${settingName(LIST_PAGES)} turned on for this connector (Community Management API). ${elsewhere}`);
      }
      const { client } = await connect(LIST_PAGES);
      const lookUp = async () => (/^\d+$/.test(address) ? { id: address, name: (await client.getPageNames([address]))[address] } : client.findPage(address));
      const page = await lookUp().catch((error: unknown) => {
        if (known.length === 0 || isSignedOut(error)) throw error;
        return undefined;
      });
      if (page?.name === undefined && known.length > 0) return before;
      if (page?.name === undefined) throw new UserInputError(`LinkedIn has no Page at linkedin.com/company/${address}, or doesn't tell its name. Check the address. ${elsewhere}`);
      return { companies: [described(page.name, `urn:li:organization:${page.id}`, known[0]?.taggedAt)] };
    },
  );
}
