import { z } from 'zod';
import type { RememberedComment } from '../../auth/post-history.js';
import { type ExportedComment, findCommentsExports, parseComments } from '../../linkedin/comments.js';
import { foldText, hasWords } from '../../linkedin/search-text.js';
import { advise } from '../advice.js';
import { DATA_EXPORT_URL, latest, searchExports, unreadableExports } from '../exports.js';
import { checkPeriod, inPeriod, isoDate, listLimit, localDay } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

interface ListedComment extends Omit<ExportedComment, 'id'> {
  commentId?: string;
  actor?: string;
  editedAt?: string;
  fromExport?: boolean;
}

/**
 * The comments the connector remembers and those of an export, each once, as they are now as far as the connector knows: an export
 * stays as it was made, so it still has those deleted from here since, and the old text of those that were edited.
 */
function merged(remembered: RememberedComment[], exported: ExportedComment[]): ListedComment[] {
  const known = new Map(remembered.map((comment) => [comment.id, comment]));
  const inExport = new Set(exported.map(({ id }) => id));
  const here = remembered.flatMap(({ id, text, ...comment }) =>
    // One that was made elsewhere, and only edited here, is listed with the date the export has.
    text === undefined || (comment.commentedAt === undefined && inExport.has(id)) ? [] : [{ commentId: id, text, ...comment }],
  );
  const others = exported.flatMap(({ id, ...comment }): ListedComment[] => {
    const change = id === undefined ? undefined : known.get(id);
    if (change === undefined) return [{ commentId: id, ...comment, fromExport: true }];
    if (change.text === undefined || change.commentedAt !== undefined) return [];
    return [{ commentId: id, ...comment, text: change.text, editedAt: change.editedAt, fromExport: true }];
  });
  return [...here, ...others];
}

/** Finding the user's own comments, in local mode: those the connector remembers, and those in LinkedIn's data export. */
export function registerCommentListTool({ history, localFileDirs = [], tool, loadExport }: Toolkit): void {
  if (!history) return;

  tool(
    'linkedin_list_comments',
    {
      title: 'List your LinkedIn comments',
      description:
        "Lists the user's own comments and replies, newest first: those made with linkedin_comment_on_post on this computer and, if they saved LinkedIn's data export in " +
        `${localFileDirs.length > 0 ? 'one of the folders local files may come from' : 'a folder the connector may read'}, all others in it. Others' comments are in neither. ` +
        `If one is missing and the result has no export, tell the user that they can get one at ${DATA_EXPORT_URL}: the larger archive.`,
      // Strict, like linkedin_list_posts: a mistyped filter must not return every comment.
      inputSchema: z.strictObject({
        query: z.string().optional().describe('Only comments with all of these words, in any order. Words match from their start, ignoring case and accents.'),
        commentedAfter: isoDate.optional().describe("Only comments made on or after this date (YYYY-MM-DD, in the user's time zone)."),
        commentedBefore: isoDate.optional().describe("Only comments made on or before this date (YYYY-MM-DD, in the user's time zone)."),
        limit: listLimit('comments'),
      }),
      outputSchema: z.object({
        comments: z.array(
          advise(
            z.object({
              commentId: z.string().optional().describe('With postUrn, what editing and deleting it need.'),
              postUrn: z.string().optional(),
              url: z.string().describe("The comment's address, or only that of what it is on."),
              actor: z.string().optional(),
              text: z.string(),
              commentedAt: z.string().optional(),
              editedAt: z.string().optional(),
              fromExport: advise(
                z.boolean().optional().describe('It is only in the export.'),
                'Comments with this are only in the export, so they may have changed on linkedin.com since: have the user check before editing one.',
              ),
            }),
            'To edit or delete one without a commentId, have the user copy the link to it on LinkedIn.',
            ({ commentId }) => commentId === undefined,
          ),
        ),
        matched: z.number().describe('Comments matching the filters.'),
        export: z.object({
          file: z.string(),
          latestCommentAt: z.string().optional().describe('When the newest comment in it was made. Later ones made elsewhere than with this connector are missing.'),
        }).optional(),
        unreadableExports: advise(
          z.array(z.object({ file: z.string(), reason: z.string() })).optional(),
          "These newer files look like an export but couldn't be read. Tell the user if a comment they look for is missing.",
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { signal }) => {
      checkPeriod(args, 'commentedAfter', 'commentedBefore');
      const query = foldText(args.query ?? '');
      const { found, ...passedOver } = await searchExports(await findCommentsExports(localFileDirs), async (file) => parseComments(await loadExport(file, signal)));
      const gone = await history.commentsGone();
      // Without those on a post that has lost its comments since. One without a date is taken to be from before that.
      const exported = (found?.content ?? []).filter(({ postUrn, commentedAt = '' }) => {
        const until = postUrn && gone.get(postUrn);
        return !until || commentedAt > until;
      });
      // Newest first; the sort is stable, and comments without a time go last.
      const matches = merged(await history.comments(), exported)
        .filter(({ text, commentedAt }) => hasWords(text, query) && inPeriod(commentedAt && localDay(commentedAt), args.commentedAfter, args.commentedBefore))
        .sort((a, b) => (b.commentedAt ?? '').localeCompare(a.commentedAt ?? ''));
      return {
        comments: matches.slice(0, args.limit),
        matched: matches.length,
        export: found && { file: found.file, latestCommentAt: latest(found.content.map(({ commentedAt }) => commentedAt)) },
        unreadableExports: unreadableExports(passedOver),
      };
    },
  );
}
