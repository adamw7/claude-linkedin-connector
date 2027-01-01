import type { TextIssue } from '../../linkedin/text.js';

export type Reaction = 'like' | 'celebrate' | 'support' | 'love' | 'insightful' | 'funny';

/** The reactions as pictures, which LinkedIn shows the same in every language, unlike their names. */
export const REACTION_ICONS: Record<Reaction, string> = { like: '👍', celebrate: '👏', support: '🫶', love: '❤️', insightful: '💡', funny: '😄' };

/** What an app may do once it is connected, by what the consent page has to say of it. */
export type Capability = 'profile' | 'basicProfile' | 'publish' | 'engage' | 'commentsOff' | 'pages' | 'statistics' | 'followers' | 'listPages' | 'readPages';

/** What the pages say that a remote server shows in the browser. What goes into them, such as the name of an app, is HTML already. */
export interface PageWording {
  /** Asks whether to connect `app`, which may have no name. */
  connect: (app: string) => string;
  anApplication: string;
  wants: (app: string) => string;
  capabilities: Record<Capability, string>;
  signInNext: (host: string) => string;
  onThisComputer: string;
  cancel: string;
  toLinkedIn: string;

  /** Why connecting can't go on: a heading, and what to do. */
  problems: Record<'incomplete' | 'unknownApp' | 'expired' | 'notAllowed' | 'signInExpired', readonly [heading: string, detail: string]>;

  upload: {
    title: string;
    heading: Record<'image' | 'images' | 'document' | 'video', string>;
    /** What becomes of one file, and of several. */
    goesTo: readonly [one: string, several: string];
    notPublished: string;
    noScript: string;
    choose: Record<'image' | 'images' | 'document' | 'video', string>;
    copyThis: string;
    toPaste: string;
    copy: string;
    copied: string;
    /** What is said of a file, after its name; `status` and `megabytes` are filled in by the page. */
    waiting: string;
    passingOn: string;
    uploaded: string;
    connectionLost: string;
    refused: (status: string) => string;
    /** Before what is wrong with a file, which is said in English; empty in that. */
    cantUse: string;
    empty: string;
    tooLarge: (megabytes: string) => string;
    tooManyPixels: string;
    noSize: string;
    /** Of the link to the page. */
    incomplete: string;
    ended: string;
  };
}

/**
 * What the connector asks the user in one language, before anything on LinkedIn changes, and what they read on the pages of a remote server. All else it
 * says goes to Claude, which passes it on in the user's.
 */
export interface Wording {
  /** Its BCP 47 tag, for how numbers are written. */
  language: string;
  /** What the user turns on to say yes, and what is said about that. */
  approve: string;
  approveHint: string;
  /** Why they are asked twice; kept short, as the apps limit the length of a question. */
  changed: string;
  /** Says first that the end of a question is missing, which could hold anything. */
  cutOff: (characters: string) => string;
  note: (text: string) => string;

  /** Who acts: the user, when their name isn't known, or a Page, by its name, if that is, and address. */
  you: string;
  page: (name: string | undefined, url: string) => string;

  publish: (as: string) => string;
  anyoneSees: string;
  connectionsSee: string;
  noReposts: string;
  editPost: string;
  deletePost: string;
  comment: (as: string) => string;
  reply: (as: string) => string;
  editComment: (id: string, as: string) => string;
  deleteComment: (id: string, as: string) => string;
  /** Turning comments on a post off deletes those it has, which nobody expects of a switch. */
  commentsOff: (as: string) => string;
  commentsOn: (as: string) => string;
  react: (to: 'post' | 'comment', reaction: Reaction, as: string) => string;
  takeBackReaction: (to: 'post' | 'comment', as: string) => string;

  /** What an edit changes: a list of what was `added` or `removed`, one of the other two, or nothing much. */
  changes: (what: string) => string;
  added: (words: string) => string;
  removed: (words: string) => string;
  noChanges: string;
  onlySpacing: string;

  /** Between the last two of a list. */
  and: string;
  converted: (from: string, to: string) => string;
  /** Where files are from; starts with a space. */
  from: (places: string) => string;
  uploadPage: string;
  otherPlaces: (count: number) => string;
  /** What the post calls a file or a link, after that; starts with a comma. */
  titled: (title: string) => string;
  withImage: (file: string) => string;
  withImages: (count: number, from: string, files: string) => string;
  withDocument: (file: string) => string;
  /** `extras` are captions, a thumbnail or both. */
  withVideo: (file: string, extras: string) => string;
  captions: (file: string) => string;
  thumbnail: (file: string) => string;
  withPoll: (days: number, question: string, options: string) => string;
  repost: (url: string) => string;
  withLink: (link: string, image: string | undefined) => string;

  noCard: string;
  /** What images, `number` of several, and links are described as: published too. */
  imageDescribed: (number: number | undefined, text: string) => string;
  linkDescribed: (text: string) => string;
  issues: Record<TextIssue, string>;

  pages: PageWording;
}
