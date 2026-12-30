import { TEXT_ISSUES } from '../../linkedin/text.js';
import type { Wording } from './types.js';

const target = { post: 'LinkedIn post', comment: 'comment on LinkedIn' };

export const en: Wording = {
  language: 'en-US',
  approve: 'Yes, go ahead',
  approveHint: 'Nothing happens on LinkedIn unless you turn this on.',
  changed: 'This has changed since you were asked: please check it again. If it keeps changing, use a saved file, not a link.',
  cutOff: (characters) => `This is too long to show in full: the last ${characters} characters are missing. To check them first, decline and ask Claude for them.`,
  note: (text) => `Note: ${text}`,

  you: 'you',
  page: (name, url) => `the Page ${name ? `"${name}" (${url})` : url}`,

  publish: (as) => `Publish this on LinkedIn now, as ${as}?`,
  anyoneSees: 'Anyone can see it.',
  connectionsSee: 'Only your connections can see it.',
  noReposts: 'Nobody can repost it.',
  editPost: 'Replace the text of this LinkedIn post now?',
  deletePost: 'Delete this LinkedIn post for good, with its comments and reactions?',
  comment: (as) => `Comment on this LinkedIn post now, as ${as}?`,
  reply: (as) => `Reply to this comment on LinkedIn now, as ${as}?`,
  editComment: (id, as) => `Replace the text of comment ${id} by ${as} on this LinkedIn post now?`,
  deleteComment: (id, as) => `Delete comment ${id} by ${as} on this LinkedIn post for good?`,
  commentsOff: (as) => `Turn off comments on this LinkedIn post now, as ${as}? This also deletes all comments it has, for good.`,
  commentsOn: (as) => `Turn comments on this LinkedIn post on again now, as ${as}? Those that were deleted don't come back.`,
  react: (to, reaction, as) => `React to this ${target[to]} with "${reaction}" now, as ${as}?`,
  takeBackReaction: (to, as) => `Take back the reaction by ${as} to this ${target[to]}?`,

  changes: (what) => `Changes to the text last published here: ${what}.`,
  added: (words) => `added ${words}`,
  removed: (words) => `removed ${words}`,
  noChanges: 'none',
  onlySpacing: 'only spaces or line breaks',

  and: 'and',
  converted: (from, to) => `${from} converted to ${to}`,
  from: (places) => ` from ${places}`,
  uploadPage: "the connector's upload page",
  otherPlaces: (count) => `${count} other place${count === 1 ? '' : 's'}`,
  titled: (title) => `, titled "${title}"`,
  withImage: (file) => `With the image ${file}.`,
  withImages: (count, from, files) => `With ${count} images${from}: ${files}.`,
  withDocument: (file) => `With the document ${file}.`,
  withVideo: (file, extras) => `With the video ${file}${extras && `, with ${extras}`}.`,
  captions: (file) => `the captions ${file}`,
  thumbnail: (file) => `the thumbnail ${file}`,
  withPoll: (days, question, options) => `With a poll for ${days} day${days === 1 ? '' : 's'}: ${question} (${options})`,
  repost: (url) => `Reposting ${url}`,
  withLink: (link, image) => `With a link to ${link}, and ${image === undefined ? 'no preview image' : `the preview image ${image}`}.`,

  noCard: 'The text has a link, but LinkedIn shows no preview card for links in the text.',
  imageDescribed: (number, text) => `${number === undefined ? 'The image' : `Image ${number}`} is described to screen readers as "${text}".`,
  linkDescribed: (text) => `The link preview is described as "${text}".`,
  issues: TEXT_ISSUES,
};
