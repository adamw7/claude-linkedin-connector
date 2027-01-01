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

/** Whether an address has a name or password before the site's, which can pass for the site: https://linkedin.com@example.com leads to example.com. */
const namesUser = (url: string): boolean => {
  const { username, password } = URL.parse(url) ?? {};
  return Boolean(username || password);
};

/**
 * An address with its spaces and invisible characters written out (%20), which leads to the same place: the question to the user has it, where they could
 * pass for words of the question, or turn around how the rest of it reads.
 */
const writtenOut = (url: string): string => url.toWellFormed().replace(/[\s\p{C}]/gu, encodeURIComponent);

/** How Claude can tag a company in the text of a post. */
export const tagging = ({ findsCompanies }: Pick<Toolkit, 'findsCompanies'>) =>
  `To tag a company, write ${COMPANY_TAG_FORMAT}, with the name exactly as its LinkedIn Page has it, or it shows as plain text. ` +
  `Never guess the name or the ID: ${findsCompanies ? 'look with linkedin_find_company, then ask the user' : 'ask the user'}. People can't be tagged.`;

/**
 * What a post can be made of: the arguments of the tools that publish, preview and keep one. `brief` leaves out what each is for, which is a page
 * of text that Claude would otherwise read again for every one of these tools: linkedin_create_post has it, and the others refer to that.
 */
export const postInput = ({ sources, withOrganization, findsCompanies }: Pick<Toolkit, 'sources' | 'withOrganization' | 'findsCompanies'>, { brief = false } = {}) => {
  const about = <Schema extends z.ZodType>(schema: Schema, description: string): Schema => (brief ? schema : schema.describe(description));
  return withOrganization(
    {
      text: about(
        limitedText(MAX_POST_CHARACTERS, 'post text'),
        `The post text, max ${MAX_POST_CHARACTERS} characters. Plain text only (no Markdown); line breaks are kept and #hashtags become links. ${tagging({ findsCompanies })} Special characters are escaped automatically.`,
      ),
      visibility: about(
        z.enum(['PUBLIC', 'CONNECTIONS']).default('PUBLIC'),
        "PUBLIC: anyone on or off LinkedIn. CONNECTIONS: 1st-degree connections only (not for a Page's posts, which are public).",
      ),
      allowReposts: about(z.boolean().default(true), "Whether others can repost it, which can't be changed later."),
      article: about(
        z.strictObject({
          url: about(
            z.url({
              protocol: /^https?$/,
              error: (issue) => `"${String(issue.input)}" is not a web address. Pass the whole link, starting with https:// (or http://).`,
            })
              .refine((url) => !namesUser(url), { error: (issue) => `"${String(issue.input)}" has a name before the site's, up to the @, which can hide where it leads. Pass the link without that.` })
              .overwrite(writtenOut),
            'The link to share.',
          ),
          title: about(z.string().max(200).optional(), "Preview title. Defaults to the page's own title."),
          description: about(z.string().max(300).optional(), "Preview description. Defaults to the page's description."),
          thumbnail: about(z.string().optional(), "Preview image file. Defaults to the page's preview image."),
        }).optional(),
        'Share a link with a preview card. A link in the text alone gets no card.',
      ),
      images: about(
        z.array(z.strictObject({
          source: about(z.string(), 'A JPEG, PNG or GIF file.'),
          altText: about(z.string().max(4000).optional(), 'Alternative text describing the image for screen readers.'),
        })).min(1).max(20).optional(),
        'Attach 1 to 20 images.',
      ),
      document: about(
        z.strictObject({
          source: about(z.string(), 'A PDF, PPT, PPTX, DOC or DOCX file (max 100 MB, 300 pages).'),
          title: about(z.string().max(300).optional(), 'Title shown on the document. Defaults to the file name without its extension.'),
        }).optional(),
        'Attach a document, shown as a swipeable carousel.',
      ),
      video: about(
        z.strictObject({
          source: about(z.string(), `An MP4 file (max ${megabytes(maxMediaBytes('video', sources))} MB, 3 seconds to 30 minutes).`),
          title: about(z.string().max(300).optional(), 'Title of the video.'),
          captions: about(z.string().optional(), 'Captions in English, the only language LinkedIn takes them in: an SRT file.'),
          thumbnail: about(z.string().optional(), 'The picture shown before the video plays: a JPEG or PNG file. Defaults to a frame LinkedIn picks.'),
        }).optional(),
        'Attach a video.',
      ),
      poll: about(
        z.strictObject({
          question: about(limitedText(MAX_QUESTION_CHARACTERS, 'poll question'), `What to ask, max ${MAX_QUESTION_CHARACTERS} characters.`),
          options: about(z.array(limitedText(MAX_OPTION_CHARACTERS, 'poll option')).min(2).max(4), `2 to 4 answers to choose from, max ${MAX_OPTION_CHARACTERS} characters each.`),
          days: about(z.literal([1, 3, 7, 14]).default(7), 'How many days people can vote.'),
        }).optional(),
        "Add a poll. It can't be changed once published.",
      ),
      repost: about(
        z.string().optional(),
        "Repost this post, with `text` as the user's own comment above it: its URN (urn:li:share:… or urn:li:ugcPost:…), its URL, or its embed code.",
      ),
    },
    { brief },
  );
};

export type PostArguments = z.output<ReturnType<typeof postInput>>;
