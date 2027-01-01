import type { LinkedInSession } from '../auth/types.js';
import { explained, LinkedInApiError, sentence, type UserInputError } from '../errors.js';
import { postUrl } from '../linkedin/urn.js';
import { EMBED_HINT } from './inputs.js';

/**
 * LinkedIn's refusals that say nothing about the post a request names: the token (401, which signs the user in again),
 * the API version (426) or the rate limit (429).
 */
const NOT_ABOUT_THE_POST = new Set([401, 426, 429]);

/** Explains LinkedIn's refusal of a request that names a post, when that may be because it was named by its activity URN. */
export function activityMixUp(verb: string, urn: string, error: LinkedInApiError, source = ''): UserInputError | undefined {
  if (!urn.startsWith('urn:li:activity:') || error.status >= 500 || NOT_ABOUT_THE_POST.has(error.status)) return undefined;
  return explained(
    error,
    `LinkedIn could not ${verb} ${urn}. This needs the post's share or ugcPost URN${source}, not the activity URN that links copied from linkedin.com often contain. ${EMBED_HINT} LinkedIn said: ${error.message}`,
  );
}

/** For a `catch`: explains why LinkedIn didn't give the `what` of a Page to somebody who isn't one of its `admins`. */
export const pageRefusal = (what: string, page: string, admins = 'super admins') => (error: unknown): never => {
  if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
  throw explained(
    error,
    `LinkedIn didn't give the ${what} of ${page}: ${sentence(error.message)} Only a Page's ${admins} get them: ` +
      "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
  );
};

/** Statuses with which LinkedIn refuses a post for what is in it. */
const REFUSED_CONTENT = new Set([400, 404, 409, 422]);

/** Whether LinkedIn refused a post it takes for one published before, which its message may name: "Content is a duplicate of urn:li:share:…". */
export function duplicateOf(error: unknown): { existing?: string; message: string } | undefined {
  if (!(error instanceof LinkedInApiError)) return undefined;
  const { status, message, details } = error;
  if (!REFUSED_CONTENT.has(status) || !/duplicate/i.test(`${details.code ?? ''} ${message}`)) return undefined;
  return { existing: /urn:li:(?:share|ugcPost|activity):\d+/.exec(message)?.[0], message };
}

/** Says why LinkedIn may have refused to publish a post, where its own message or the generic advice wouldn't help. */
export function explainRefusal(
  error: unknown,
  { repostOf, stillProcessing, session, organization }: { repostOf?: string; stillProcessing?: boolean; session: LinkedInSession; organization?: string },
): unknown {
  if (!(error instanceof LinkedInApiError)) return error;
  const duplicate = duplicateOf(error);
  if (duplicate) {
    return explained(
      error,
      `LinkedIn didn't publish the post, because the same one was published before${duplicate.existing ? `: ${postUrl(duplicate.existing)}` : ''}. ` +
        `If that is the post you meant, there is nothing left to do. To post it again, change the text. LinkedIn said: ${sentence(duplicate.message)}`,
    );
  }
  if (stillProcessing && REFUSED_CONTENT.has(error.status)) {
    return explained(error, `LinkedIn didn't publish the post, perhaps because it was still processing the video: ${sentence(error.message)} Nothing was published. A shorter or smaller video is processed sooner.`);
  }
  if (repostOf === undefined) return error;
  const mixUp = activityMixUp('repost', repostOf, error);
  if (mixUp) return mixUp;
  if (error.status === 403 && (organization || session.scopes.includes('w_member_social'))) {
    const role = organization ? " Posting as a Page also needs you to be one of the Page's super admins or content admins." : '';
    return explained(
      error,
      `LinkedIn didn't let you repost ${repostOf}: ${sentence(error.message)} Its author may have turned off reposts, or not everyone can see it: check on linkedin.com that you can repost it.${role} Signing in again won't help with that.`,
    );
  }
  return error;
}
