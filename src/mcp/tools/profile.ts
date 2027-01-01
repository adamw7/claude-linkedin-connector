import { z } from 'zod';
import { memberInfo } from '../../auth/member.js';
import { UserInputError } from '../../errors.js';
import { findProfileExports, PROFILE_SECTIONS, readExportedProfile } from '../../linkedin/exported-profile.js';
import { personUrn } from '../../linkedin/urn.js';
import { unsearchedFolders } from '../../paths.js';
import { advise } from '../advice.js';
import { DATA_EXPORT_URL, searchExports, unreadableExports } from '../exports.js';
import { nonEmpty } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

/** The member's own profile. */
export function registerProfileTools(toolkit: Toolkit): void {
  const { auth, tool, localFileDirs, loadExport } = toolkit;

  tool(
    'linkedin_get_profile',
    {
      title: 'Get LinkedIn profile',
      description:
        "Returns the signed-in LinkedIn member's basic profile: name, email, profile photo URL, locale and member URN." +
        (localFileDirs === undefined ? '' : ' linkedin_read_exported_profile has the rest, such as their positions and skills.'),
      inputSchema: z.object({}),
      outputSchema: z.object({
        memberUrn: z.string(),
        name: z.string().optional(),
        givenName: z.string().optional(),
        familyName: z.string().optional(),
        email: z.string().optional(),
        emailVerified: z.boolean().optional(),
        pictureUrl: z.string().optional(),
        locale: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, { connect }) => {
      const { client, session } = await connect();
      const info = await client.getUserInfo();
      await auth.rememberMember(memberInfo(info), session);
      const locale = typeof info.locale === 'string' ? info.locale : [info.locale?.language, info.locale?.country].filter(Boolean).join('_');
      return {
        memberUrn: personUrn(info.sub),
        name: info.name,
        givenName: info.given_name,
        familyName: info.family_name,
        email: info.email,
        emailVerified: info.email_verified,
        pictureUrl: info.picture,
        locale: locale || undefined,
      };
    },
  );

  // Only on the user's own computer: a remote server has no files of theirs.
  if (localFileDirs === undefined) return;

  tool(
    'linkedin_read_exported_profile',
    {
      title: 'Read your exported LinkedIn profile',
      description:
        "Reads the user's own LinkedIn profile from LinkedIn's data export: headline, summary, positions, education, skills and more, which linkedin_get_profile doesn't have. " +
        "Use it to improve their profile or CV, or to write about their work. The connector can't change the profile: give the user the text to paste. " +
        `If they have no export, they can request one at ${DATA_EXPORT_URL} (the larger archive) and save it in ${localFileDirs.length > 0 ? 'one of the folders local files may come from' : 'a folder the connector may read'}.`,
      inputSchema: z.strictObject({
        sections: z.array(z.enum(PROFILE_SECTIONS)).min(1).default(PROFILE_SECTIONS).describe('What to read. profile has the headline and summary.'),
      }),
      outputSchema: z.object({
        file: z.string().describe('The export it comes from.'),
        sections: z
          .partialRecord(z.enum(PROFILE_SECTIONS), z.array(z.record(z.string(), z.string())))
          .describe("With the names of LinkedIn's columns. A section the user has filled in nothing of is missing. The address and date of birth are left out."),
        unreadableSections: advise(z.array(z.string()).optional(), "The connector couldn't make out the files of these sections. Tell the user."),
        unreadableExports: advise(
          z.array(z.object({ file: z.string(), reason: z.string() })).optional(),
          "These newer files look like an export but couldn't be read, so an older one was: tell the user that the profile may have changed since.",
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sections }, { signal }) => {
      const read = (file: string) => readExportedProfile(file, sections, (path) => loadExport(path, signal));
      const { found, ...passedOver } = await searchExports(await findProfileExports(localFileDirs), read);
      const unreadable = unreadableExports(passedOver);
      if (!found) {
        throw new UserInputError(
          `No LinkedIn data export with the user's profile was found in ${localFileDirs.join(', ') || 'any folder: local files are disabled'}.${await unsearchedFolders(localFileDirs)} ` +
            (unreadable ?? []).map(({ file, reason }) => `${file}: ${reason} `).join('') +
            `To get one, choose the larger archive at ${DATA_EXPORT_URL}, and save the zip archive LinkedIn emails you in one of those folders.`,
        );
      }
      return {
        file: found.file,
        sections: found.content.sections,
        unreadableSections: nonEmpty(found.content.unreadable),
        unreadableExports: unreadable,
      };
    },
  );
}
