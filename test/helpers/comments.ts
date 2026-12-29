/** The link to a comment, as "Copy link to comment" on linkedin.com gives it. */
export const commentLink = (post: string, id: string) => `https://www.linkedin.com/feed/update/urn:li:${post}?commentUrn=${encodeURIComponent(`urn:li:comment:(${post},${id})`)}`;

/**
 * A Comments.csv as LinkedIn's data export may write it. LinkedIn says only that it has the date and the address, so the links are of
 * both kinds there could be: to the comment, and to what it is on.
 */
export const COMMENTS_CSV = [
  'Date,Link,Message',
  `2026-03-02 08:30:15,${commentLink('activity:7123', '42')},"Congrats, Łukasz!""\n""Well ""deserved"""`,
  '2025-10-20 14:00:00,https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A7300000000000000002,See you there',
  '2024-01-05 10:00:00,https://www.linkedin.com/pulse/on-engines-ada-lovelace,Good read',
].join('\r\n');
