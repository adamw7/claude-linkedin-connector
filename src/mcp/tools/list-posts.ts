import { z } from 'zod';
import { MAX_REMEMBERED_POSTS, type PostHistory } from '../../auth/post-history.js';
import { foldText } from '../../linkedin/connections.js';
import { MAX_EXPORT_BYTES } from '../../linkedin/data-export.js';
import { readSource } from '../../linkedin/media.js';
import { type ExportedPost, findSharesExports, NoSharesCsvError, parseShares } from '../../linkedin/shares.js';
import { DATA_EXPORT_URL, searchExports } from '../exports.js';
import { checkPeriod, inPeriod, isoDate, nonEmpty } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

/** The day of an ISO 8601 time in this computer's time zone, as YYYY-MM-DD: "this month" is the user's, not UTC's. */
function localDay(time: string): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

/**
 * The posts of an export that aren't remembered, as they are now as far as the connector knows: an export stays as it was made,
 * so without what was done from here since, a deleted post would come back, and an edit would be made to the old text and undo
 * the one before.
 */
async function exportedSince(history: PostHistory, exported: ExportedPost[]): Promise<Array<ExportedPost & { editedAt?: string }>> {
  const remembered = new Set((await history.list()).map(({ postUrn }) => postUrn));
  const changes = new Map((await history.changes()).map((change) => [change.postUrn, change]));
  return exported.flatMap((post) => {
    const change = changes.get(post.postUrn);
    if (remembered.has(post.postUrn) || (change && change.text === undefined)) return [];
    return change ? { ...post, text: change.text!, editedAt: change.changedAt } : post;
  });
}

/** Finding the member's own posts, in local mode: those the connector remembers, and those in LinkedIn's data export. */
export function registerPostListTool({ history, localFileDirs = [], tool, sources }: Toolkit): void {
  if (!history) return;

  tool(
    'linkedin_list_posts',
    {
      title: 'List your LinkedIn posts',
      description:
        "Lists the user's own posts, newest first, with their URN and text: those published with linkedin_create_post on this computer and, if they saved LinkedIn's data export in " +
        `${localFileDirs.join(', ') || 'a folder the connector may read'}, all others in it. LinkedIn's API doesn't let apps read the member's posts. ` +
        'Use it to find an earlier post to edit or delete; to edit one, change the text it returns. ' +
        `If a post is missing and the result has no export, tell the user that they can get one at ${DATA_EXPORT_URL}: the larger archive, as the quick one with only the connections has no posts.`,
      // Strict, like linkedin_read_connections: a mistyped filter must not return every post.
      inputSchema: z.strictObject({
        query: z.string().optional().describe('Only posts whose text has all of these words, in any order. Ignores case and accents.'),
        publishedAfter: isoDate.optional().describe("Only posts published on or after this date (YYYY-MM-DD, in the user's time zone)."),
        publishedBefore: isoDate.optional().describe("Only posts published on or before this date (YYYY-MM-DD, in the user's time zone)."),
        limit: z.number().int().min(1).max(MAX_REMEMBERED_POSTS).default(10).describe('Maximum posts to return.'),
      }),
      outputSchema: z.object({
        posts: z.array(
          z.object({
            postUrn: z.string(),
            url: z.string(),
            author: z.string().optional(),
            text: z.string(),
            visibility: z.string().optional(),
            attachment: z.string().optional(),
            publishedAt: z.string().optional(),
            editedAt: z.string().optional(),
            fromExport: z.boolean().optional().describe(
              "It is only in the export, so it may have been edited or deleted on linkedin.com since. Before editing it, have the user check on LinkedIn that it still says this: an edit replaces the whole text.",
            ),
          }),
        ),
        matched: z.number().describe('Posts matching the filters.'),
        unconfirmed: z.array(
          z.object({ author: z.string(), text: z.string(), visibility: z.string(), attachment: z.string(), attemptedAt: z.string() }),
        ).optional().describe(
          "Posts that may or may not be on LinkedIn, as it never answered or the connector was stopped first. Have the user look for them there before publishing one again; a link they copy there can be used to edit or delete it.",
        ),
        export: z.object({
          file: z.string(),
          latestPostAt: z.string().optional().describe('When the newest post in it was published. Later ones made elsewhere than with this connector are missing.'),
        }).optional().describe('The data export the other posts come from, when there is one that has posts.'),
        unreadableExports: z.array(z.object({ file: z.string(), reason: z.string() })).optional().describe(
          "Newer files that look like an export but couldn't be read. Tell the user if a post they look for is missing.",
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { signal }) => {
      checkPeriod(args, 'publishedAfter', 'publishedBefore');
      const words = foldText(args.query ?? '').split(' ');
      const wanted = (post: { text: string }, time: string | undefined) => {
        const text = foldText(post.text);
        return words.every((word) => text.includes(word)) && inPeriod(time && localDay(time), args.publishedAfter, args.publishedBefore);
      };
      const read = async (file: string) => parseShares((await readSource(file, MAX_EXPORT_BYTES, 'file', { ...sources, signal })).data);
      const { found, damaged, skipped } = await searchExports(await findSharesExports(localFileDirs), read, (error) => error instanceof NoSharesCsvError);
      const exported = found ? await exportedSince(history, found.content) : [];
      const posts = [...(await history.list()), ...exported.map((post) => ({ ...post, fromExport: true }))];
      // Newest first; the times are all in one format, so they sort as text. The sort is stable, and posts without one go last.
      const matches = posts
        .filter((post) => wanted(post, post.publishedAt))
        .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
      const unconfirmed = (await history.unconfirmed()).filter((post) => wanted(post, post.attemptedAt)).map(({ id: _id, ...post }) => post);
      const latestPostAt = found?.content.reduce<string | undefined>((latest, { publishedAt }) => ((publishedAt ?? '') > (latest ?? '') ? publishedAt : latest), undefined);
      return {
        posts: matches.slice(0, args.limit),
        matched: matches.length,
        unconfirmed: nonEmpty(unconfirmed),
        export: found && { file: found.file, latestPostAt },
        unreadableExports: nonEmpty([...damaged.map((file) => ({ file, reason: 'The archive is damaged or incomplete: it has to be downloaded from LinkedIn again.' })), ...skipped]),
      };
    },
  );
}
