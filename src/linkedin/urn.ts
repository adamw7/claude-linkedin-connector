import { UserInputError } from '../errors.js';
import { decodePercent } from '../html.js';

/** A post's URN, also as a comment's own names the post in links: `urn:li:comment:(activity:1,2)`. */
const POST_URN = /urn:li:(?:comment:\()?(share|ugcPost|activity):(\d+)/;
const POST_SLUG = /(activity|ugcPost|share)-(\d{10,})/g;
/** What only a link to a comment, or a reply, has; its parameters hold the comment's URN. */
const COMMENT_LINK = /(?:comment|reply)Urn=|urn:li:(?:fsd_)?comment:/i;
/** An address of LinkedIn's link shortener. */
const SHORT_LINK = /^(?:https?:\/\/)?lnkd\.in\//i;
/** The address of a Page's admin view, the one place linkedin.com shows its organization ID: linkedin.com/company/<ID>/admin/. */
const COMPANY_URL = /linkedin\.com\/company\/(\d+)(?:[/?#]|$)/i;

export function personUrn(memberId: string): string {
  return memberId.startsWith('urn:li:person:') ? memberId : `urn:li:person:${memberId}`;
}

/** Whether `urn` names a LinkedIn Page (an organization) rather than a member. */
export function isOrganizationUrn(urn: string): boolean {
  return urn.startsWith('urn:li:organization:');
}

/** How to find a Page's ID without looking its name up. */
const FIND_PAGE =
  "Open the Page's admin view on linkedin.com: its address, linkedin.com/company/<ID>/admin/, holds the ID. Pass that number, that address, or urn:li:organization:<ID>.";

/** The URN of a Page; `find` is how to get it, for the error about something that names none. */
export function organizationUrn(idOrUrn: string, find = FIND_PAGE): string {
  const trimmed = idOrUrn.trim();
  const id = COMPANY_URL.exec(trimmed)?.[1] ?? trimmed.replace(/^urn:li:organization:/, '');
  if (!/^\d+$/.test(id)) {
    throw new UserInputError(`"${idOrUrn}" is not a LinkedIn organization ID. ${find}`);
  }
  return `urn:li:organization:${id}`;
}

/** What a Page's address calls it, its number or a name of its own such as "acme" in linkedin.com/company/acme/about; undefined for other text. */
export const companyAddress = (text: string): string | undefined =>
  decodePercent(/linkedin\.com\/(?:company|school|showcase)\/([^/?#\s]+)/i.exec(text)?.[1] ?? '') || undefined;

/** The number in a Page's URN. */
export const organizationId = (urn: string): string => urn.slice(urn.lastIndexOf(':') + 1);

/** The address of a Page, by its URN. */
export function pageUrl(urn: string): string {
  return `https://www.linkedin.com/company/${organizationId(urn)}/`;
}

/**
 * Extracts a post URN from a URN or any LinkedIn post URL, e.g.
 * `https://www.linkedin.com/feed/update/urn:li:share:123/` or
 * `https://www.linkedin.com/posts/jane_slug-activity-7123456789012345678-AbCd` (or `-ugcPost-…`).
 */
export function parsePostReference(input: string): string {
  // Text that isn't percent-encoded is matched as it is.
  const text = decodePercent(input.trim()) ?? input;
  // The path of an address comes before its query, which can name the post by another URN, or another post.
  for (const part of text.split(/[\s?#]/)) {
    // A slug starts with words of the post's text, which can look like an ID too: the last one is the post's.
    const match = POST_URN.exec(part) ?? [...part.matchAll(POST_SLUG)].at(-1);
    if (match) return `urn:li:${match[1]}:${match[2]}`;
  }
  if (SHORT_LINK.test(text.trim())) {
    throw new UserInputError(
      `"${input}" is a short link, which doesn't say which post it leads to. Open it in a browser and pass the address of the post it opens, ` +
        'or the embed code from "Embed this post" in the post\'s menu.',
    );
  }
  throw new UserInputError(
    `Could not find a LinkedIn post in "${input}". Pass a post URN (urn:li:share:…, urn:li:ugcPost:… or urn:li:activity:…) or the post's URL.`,
  );
}

/**
 * Like {@link parsePostReference}, for an action on the whole post: a link to a comment also names the post it is on, and
 * acting on that instead, such as deleting it, would be a nasty surprise. `comments` says what can be done about the comment.
 */
export function parseWholePost(input: string, comments: string): string {
  const urn = parsePostReference(input);
  if (COMMENT_LINK.test(decodePercent(input) ?? input)) {
    throw new UserInputError(
      `That is a link to a comment, not to the post it is on. ${comments} If the user means the post itself, pass its own address: ${postUrl(urn)}`,
    );
  }
  return urn;
}

/**
 * The number of a comment, from what creating it returned (the number or a URN such as
 * `urn:li:comment:(urn:li:activity:1,2)`) or a link to it, whose `commentUrn` parameter holds the URN. In a link to a
 * reply, that is the comment it answers, and `replyUrn` holds the reply's own: deleting must never take the former.
 * `dashCommentUrn` and `dashReplyUrn` hold the same in another form, `urn:li:fsd_comment:(2,urn:li:activity:1)`.
 */
export function parseCommentId(input: string): string {
  const text = decodePercent(input.trim()) ?? input.trim();
  const urn = (/\breplyUrn=([^&]*)/.exec(text) ?? /\bdashReplyUrn=([^&]*)/.exec(text))?.[1] ?? text;
  const id = /^\d+$/.exec(urn)?.[0] ?? (/urn:li:comment:\([^(),]+,(\d+)\)/.exec(urn) ?? /urn:li:fsd_comment:\((\d+),/.exec(urn))?.[1];
  if (id) return id;
  throw new UserInputError(
    `Could not find a LinkedIn comment in "${input}". Pass the commentId linkedin_comment_on_post returned, or the link from "Copy link to comment" in the comment's menu on linkedin.com.`,
  );
}

/** A comment, and the thread it is in: the activity of a post, whose number is another than the post's own, or the post itself. */
export interface CommentThread {
  /** `urn:li:comment:(urn:li:activity:1,2)`, as LinkedIn's API wants it. */
  urn: string;
  id: string;
  /** `urn:li:activity:1`, say. */
  thread: string;
  /** The number of the comment it answers, when it is a reply and that is known. */
  parentId?: string;
}

/** The value of the first of these parameters that `text`, a link, has. */
const parameter = (text: string, ...names: string[]): string | undefined =>
  names.map((name) => new RegExp(`\\b${name}=([^&]*)`).exec(text)?.[1]).find((value) => value !== undefined);

/** The comment that `text` has the URN of, in either of LinkedIn's two forms. */
function commentIn(text: string): CommentThread | undefined {
  const plain = /urn:li:comment:\((?:urn:li:)?(activity|share|ugcPost):(\d+),(\d+)\)/.exec(text);
  const dash = /urn:li:fsd_comment:\((\d+),(?:urn:li:)?(activity|share|ugcPost):(\d+)\)/.exec(text);
  const [kind, threadId, id] = plain ? plain.slice(1) : dash ? [dash[2], dash[3], dash[1]] : [];
  if (id === undefined) return undefined;
  const thread = `urn:li:${kind}:${threadId}`;
  return { urn: `urn:li:comment:(${thread},${id})`, id, thread };
}

/** The error for `input`, which should name a comment; `purpose` is what for. */
const unknownComment = (input: string, purpose: string) =>
  new UserInputError(
    `Could not tell which comment "${input}" is. To ${purpose} a comment, pass its whole commentId, urn:li:comment:(…), ` +
      'or the link from "Copy link to comment" in the comment\'s menu on linkedin.com.',
  );

/**
 * The comment a reply goes under, from what commenting returned or a link to the comment. LinkedIn has one level of replies, so
 * for a link to a reply it is the comment that one answers, which `commentUrn` holds. The number alone won't do: replying takes
 * the thread's URN too, which can't be told from the post's. `purpose` is what the comment is needed for.
 */
export function parseCommentThread(input: string, purpose: string): CommentThread {
  const text = decodePercent(input.trim()) ?? input.trim();
  const comment = commentIn(parameter(text, 'commentUrn', 'dashCommentUrn') ?? text);
  if (!comment) throw unknownComment(input, purpose);
  return comment;
}

/** The comment `input` names, which for a link to a reply is that reply, not the comment it answers; undefined when that can't be told, as from its number alone. */
export function findComment(input: string): CommentThread | undefined {
  const text = decodePercent(input.trim()) ?? input.trim();
  const answered = parameter(text, 'commentUrn', 'dashCommentUrn');
  const reply = parameter(text, 'replyUrn', 'dashReplyUrn');
  // Never the comment it answers instead, should the reply's own not be readable.
  const comment = commentIn(reply ?? answered ?? text);
  const parentId = reply && answered && commentIn(answered)?.id;
  return comment && parentId ? { ...comment, parentId } : comment;
}

/** Like {@link parseCommentThread}, for an action on the comment itself, as {@link findComment} finds it. */
export function parseComment(input: string, purpose: string): CommentThread {
  const comment = findComment(input);
  if (!comment) throw unknownComment(input, purpose);
  return comment;
}

/** The address of a comment, as LinkedIn's own "Copy link to comment" writes it. */
export function commentUrl({ thread, id, parentId }: CommentThread): string {
  const key = (comment: string) => encodeKey(`urn:li:comment:(${thread.replace('urn:li:', '')},${comment})`);
  return `${postUrl(thread)}?commentUrn=${parentId ? `${key(parentId)}&replyUrn=${key(id)}` : key(id)}`;
}

/** A URN as a key in a path or query of LinkedIn's API, where the parentheses of a comment's would have a meaning of their own. */
export const encodeKey = (urn: string): string => encodeURIComponent(urn).replaceAll('(', '%28').replaceAll(')', '%29');

export function postUrl(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}
