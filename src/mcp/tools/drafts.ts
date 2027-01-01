import { z } from 'zod';
import { foldText, hasWords } from '../../linkedin/connections.js';
import { advise } from '../advice.js';
import { checkOneAttachment } from '../attachments.js';
import { given, isoDate, localDay, nonEmpty, shownLiterally } from '../inputs.js';
import { postInput } from '../post-input.js';
import type { Toolkit } from '../toolkit.js';

const draftField = z.string().describe('The ID of the draft, as linkedin_save_draft or linkedin_list_drafts returned it.');

/** Posts kept for later on the user's computer, in local mode: LinkedIn's API can't keep or schedule them. */
export function registerDraftTools(toolkit: Toolkit): void {
  const { drafts, now, tool } = toolkit;
  if (!drafts) return;

  tool(
    'linkedin_save_draft',
    {
      title: 'Save a draft of a LinkedIn post',
      description:
        "Keeps a post on this computer to publish later, if the user likes with the day they mean to; nothing goes to LinkedIn. It is not scheduled: it goes out only when the user asks for it then, and approves it. " +
        'Takes the same arguments as linkedin_create_post, which describes them. To change a draft, pass all of it again with its ID as draft. ' +
        'Tell the user that they have to come back for it, for example by asking which drafts are due.',
      inputSchema: postInput(toolkit, { brief: true }).extend({
        draft: z.string().optional().describe('The ID of a draft to replace with this one. Leave it out for a new one.'),
        day: isoDate.optional().describe("The day the user means to publish it (YYYY-MM-DD, in their time zone). Leave it out if they didn't name one."),
      }),
      outputSchema: z.object({
        draft: z.string().describe('Its ID.'),
        day: z.string().optional(),
        warnings: advise(z.array(z.string()).optional().describe('What LinkedIn would show differently than the user may expect.'), 'Fix it now, or tell the user.'),
        previous: advise(
          z.object({ day: z.string().optional(), post: z.record(z.string(), z.unknown()) }).optional(),
          'This is what the draft was before. If its day, images or anything else got lost by mistake, save it again with that.',
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ draft, day, ...post }) => {
      checkOneAttachment(post);
      const { saved, replaced } = await drafts.save({ post, day }, given(draft));
      return { draft: saved.id, day, ...shownLiterally(post.text, 'post'), previous: replaced && { day: replaced.day, post: replaced.post } };
    },
  );

  tool(
    'linkedin_list_drafts',
    {
      title: 'List your LinkedIn drafts',
      description:
        'Lists the posts saved with linkedin_save_draft on this computer, by the day the user means to publish them. Use it when they ask what is due or planned, or for a draft from an earlier conversation. ' +
        'To publish one, check it with linkedin_preview_post and call linkedin_create_post, both with everything in its post and its ID as draft, which then deletes the draft. ' +
        "Drafts kept on linkedin.com aren't among them: LinkedIn's API doesn't have those.",
      inputSchema: z.strictObject({
        due: z.boolean().default(false).describe('Only drafts for today or an earlier day.'),
        query: z.string().optional().describe('Only drafts whose text has all of these words, in any order. Words match from their start, ignoring case and accents.'),
      }),
      outputSchema: z.object({
        today: z.string().describe("The user's date."),
        drafts: z.array(
          z.object({
            draft: z.string().describe('Its ID.'),
            day: z.string().optional(),
            due: z.boolean().optional().describe('Its day is today or has passed.'),
            post: z.record(z.string(), z.unknown()).describe('The arguments for linkedin_create_post.'),
            createdAt: z.string(),
            changedAt: z.string().optional(),
          }),
        ),
        others: z.number().optional().describe("Drafts that don't match."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const today = localDay(new Date(now()).toISOString());
      const query = foldText(args.query ?? '');
      const all = await drafts.list();
      const isDue = (day: string | undefined) => day !== undefined && day <= today;
      const found = all.filter(({ day, post }) => (!args.due || isDue(day)) && hasWords(post.text, query));
      return {
        today,
        drafts: found.map(({ id, day, ...draft }) => ({ draft: id, day, due: isDue(day) || undefined, ...draft })),
        others: nonEmpty(all.slice(found.length))?.length,
      };
    },
  );

  tool(
    'linkedin_delete_draft',
    {
      title: 'Delete a LinkedIn draft',
      description: `Deletes a draft saved with linkedin_save_draft; nothing on LinkedIn changes. Of ${drafts.capacity} at most, publishing one deletes it by itself.`,
      inputSchema: z.strictObject({ draft: draftField }),
      outputSchema: z.object({
        deleted: z.boolean(),
        day: z.string().optional(),
        post: z.record(z.string(), z.unknown()).describe('What it was, in case the user wants it back: linkedin_save_draft takes it.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ draft }) => {
      const { day, post } = await drafts.delete(draft);
      return { deleted: true, day, post };
    },
  );
}
