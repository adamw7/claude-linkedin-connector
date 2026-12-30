import { z } from 'zod';
import type { PollDuration } from '../linkedin/client.js';
import { maxMediaBytes, megabytes } from '../linkedin/media.js';
import { COMPANY_TAG_FORMAT } from '../linkedin/text.js';
import { limitedText, MAX_POST_CHARACTERS } from './inputs.js';
import type { Toolkit } from './toolkit.js';

const MAX_QUESTION_CHARACTERS = 140;
const MAX_OPTION_CHARACTERS = 30;
/** How long a poll can stay open, in days, and LinkedIn's names for it. */
export const POLL_DURATIONS = { 1: 'ONE_DAY', 3: 'THREE_DAYS', 7: 'SEVEN_DAYS', 14: 'FOURTEEN_DAYS' } as const satisfies Record<number, PollDuration>;

/** How Claude can tag a company in the text of a post. */
export const tagging = ({ findsCompanies }: Pick<Toolkit, 'findsCompanies'>) =>
  `To tag a company, write ${COMPANY_TAG_FORMAT}: LinkedIn only makes it a tag if the name is exactly its LinkedIn Page's, upper and lower case included, ` +
  `and shows plain text otherwise, so never guess the name or the ID: ${findsCompanies ? 'look with linkedin_find_company, then ask the user' : 'ask the user'}. ` +
  'People can\'t be tagged: "@Name" shows as plain text.';

/** What a post can be made of: the arguments of the tools that publish and preview one. */
export const postInput = ({ mediaSources, sources, withOrganization, findsCompanies }: Pick<Toolkit, 'mediaSources' | 'sources' | 'withOrganization' | 'findsCompanies'>) =>
  withOrganization({
    text: limitedText(MAX_POST_CHARACTERS, 'post text').describe(
      `The post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown); line breaks are kept and #hashtags become links. ${tagging({ findsCompanies })} Special characters are escaped automatically.`,
    ),
    visibility: z.enum(['PUBLIC', 'CONNECTIONS']).default('PUBLIC').describe(
      "PUBLIC: anyone on or off LinkedIn. CONNECTIONS: 1st-degree connections only (not for a Page's posts, which are public).",
    ),
    allowReposts: z.boolean().default(true).describe("Whether others can repost it, which can't be changed later."),
    article: z.strictObject({
      url: z.url({
        protocol: /^https?$/,
        error: (issue) => `"${issue.input}" is not a web address. Pass the whole link, starting with https:// (or http://).`,
      }).describe('The link to share.'),
      title: z.string().max(200).optional().describe("Preview title. Defaults to the page's own title."),
      description: z.string().max(300).optional().describe("Preview description. Defaults to the page's description."),
      thumbnail: z.string().optional().describe(`Preview image as ${mediaSources}. Defaults to the page's preview image.`),
    }).optional().describe('Share a link with a preview card. A link in the text alone gets no card.'),
    images: z.array(z.strictObject({
      source: z.string().describe(`A JPEG, PNG or GIF as ${mediaSources}.`),
      altText: z.string().max(4000).optional().describe('Alternative text describing the image for screen readers.'),
    })).min(1).max(20).optional().describe('Attach 1 to 20 images.'),
    document: z.strictObject({
      source: z.string().describe(`A PDF, PPT, PPTX, DOC or DOCX (max 100 MB, 300 pages) as ${mediaSources}.`),
      title: z.string().max(300).optional().describe('Title shown on the document. Defaults to the file name without its extension.'),
    }).optional().describe('Attach a document, shown as a swipeable carousel.'),
    video: z.strictObject({
      source: z.string().describe(`An MP4 (max ${megabytes(maxMediaBytes('video', sources))} MB) as ${mediaSources}.`),
      title: z.string().max(300).optional().describe('Title of the video.'),
      captions: z.string().optional().describe(`Captions in English, the only language LinkedIn takes them in: an SRT file as ${mediaSources}.`),
      thumbnail: z.string().optional().describe(`The picture shown before the video plays: a JPEG or PNG as ${mediaSources}. Defaults to a frame LinkedIn picks.`),
    }).optional().describe('Attach a video.'),
    poll: z.strictObject({
      question: limitedText(MAX_QUESTION_CHARACTERS, 'poll question').describe(`What to ask, max ${MAX_QUESTION_CHARACTERS} characters.`),
      options: z.array(limitedText(MAX_OPTION_CHARACTERS, 'poll option')).min(2).max(4).describe(`2 to 4 answers to choose from, max ${MAX_OPTION_CHARACTERS} characters each.`),
      days: z.literal([1, 3, 7, 14]).default(7).describe('How many days people can vote.'),
    }).optional().describe("Add a poll. It can't be changed once published."),
    repost: z.string().optional().describe(
      "Repost this post, with `text` as the user's own comment above it: its URN (urn:li:share:… or urn:li:ugcPost:…), its URL, or its embed code.",
    ),
  });

export type PostArguments = z.output<ReturnType<typeof postInput>>;
