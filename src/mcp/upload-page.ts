import type { MediaKind } from '../linkedin/formats.js';

/** What can be uploaded on the page, by what LinkedIn calls it in a URN. */
export type UploadKind = Exclude<MediaKind, 'captions'>;

/** `accept` is what the browser offers to choose from: as HEIC isn't in it, an iPhone turns its photos into JPEGs by itself. `most` is how many a post can have. */
export const UPLOADS: Record<UploadKind, { noun: string; accept: string; most: number }> = {
  image: { noun: 'image', accept: 'image/jpeg,image/png,image/gif,image/webp,image/avif', most: 20 },
  document: { noun: 'document', accept: '.pdf,.ppt,.pptx,.doc,.docx', most: 1 },
  video: { noun: 'video', accept: 'video/mp4', most: 1 },
};

/** A file that is on LinkedIn already, ready to be published by its `owner`, and what is known about it. */
export interface UploadedFile {
  urn: string;
  owner: string;
  /** In bytes. */
  size: number;
  mimeType: string;
  filename?: string;
}

/** Remote mode: a web page where the user uploads files, as those attached to the chat reach Claude only as pictures or text. */
export interface UploadPage {
  /** A link for whoever publishes the files, `owner`; the user can upload `count` of them or more. */
  link(kind: UploadKind, owner: string, count: number): { url: string; expiresInMinutes: number };
  /** The file a receipt from the page is for; undefined when it is none, or another account's. */
  open(receipt: string): UploadedFile | undefined;
}

/** Whether `source` is meant to be a receipt from the page, rather than a link or a file. */
export const isReceipt = (source: string): boolean => /^\s*urn:li:(image|document|video):/i.test(source);
