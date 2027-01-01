import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import { PAGES } from '../../linkedin/scopes.js';
import type { Toolkit } from '../toolkit.js';
import { type UploadKind, UPLOADS } from '../upload-page.js';

/** Getting the user's own files where the connector can't read them, on a remote server. */
export function registerUploadTools({ uploadPage, withOrganization, organizations, memberEngagement, pageEngagement, actorUrn, tool }: Toolkit): void {
  if (!uploadPage) return;

  tool(
    'linkedin_get_upload_link',
    {
      title: 'Get a page to upload files for a post',
      description:
        "Returns a link to a page where the user picks images, a document or a video on their phone or computer. The files go to their LinkedIn account, but nothing is published. Use it when they want to post a file of their own, such as one they attached to the chat, that isn't on the web. " +
        'Show them the link exactly as it is, as a Markdown link. The page gives them a code for each file, which starts with urn:li:, to paste here: pass each one as the source of an image, a document or a video to linkedin_preview_post and linkedin_create_post, in the order the user wants' +
        (memberEngagement || pageEngagement ? ', or that of an image as the image of linkedin_comment_on_post. ' : '. ') +
        `The files can be published only as the one the link was made for: the user${organizations ? ', or the Page given as organization' : ''}.`,
      inputSchema: withOrganization({
        kind: z.enum(Object.keys(UPLOADS) as [UploadKind, ...UploadKind[]]).default('image').describe('What they want to upload.'),
        count: z.number().int().min(1).max(UPLOADS.image.most).default(1).describe('How many at most: on a page for one, another file takes the place of the first. Only images can be several.'),
      }),
      outputSchema: z.object({ url: z.string(), expiresInMinutes: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ kind, count, organization }, { connect }) => {
      const { noun, most } = UPLOADS[kind];
      if (count > most) throw new UserInputError(`A post can have only one ${noun}. Only images can be several.`);
      const { client, session } = await connect(organization ? PAGES : undefined);
      return uploadPage.link(kind, await actorUrn(client, session, organization), count);
    },
  );
}
