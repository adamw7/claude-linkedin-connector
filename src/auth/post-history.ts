import { rename } from 'node:fs/promises';
import { postUrl } from '../linkedin/urn.js';
import { readJsonFile, withFileLock, writePrivateJsonFile } from './json-file.js';

/** A post published through the connector. */
export interface PublishedPost {
  postUrn: string;
  url: string;
  author: string;
  /** The text as the user wrote it, before escaping; updated by edits. */
  text: string;
  visibility: string;
  attachment: string;
  /** ISO 8601. */
  publishedAt: string;
  /** ISO 8601, when the text was last edited through the connector. */
  editedAt?: string;
}

/** Older posts are forgotten beyond this many. */
export const MAX_REMEMBERED_POSTS = 100;

/**
 * A post as the file has it; undefined without the text, date and URN that make it one. Whatever else it lacks, as
 * after someone edited the file, is filled in, so that it can still be found, edited and deleted.
 */
function storedPost(value: unknown): PublishedPost | undefined {
  const { postUrn, text, publishedAt, editedAt, ...rest } = (value ?? {}) as { [key in keyof PublishedPost]?: unknown };
  if (typeof postUrn !== 'string' || typeof text !== 'string' || typeof publishedAt !== 'string') return undefined;
  const known = (field: unknown, otherwise = 'unknown') => (typeof field === 'string' ? field : otherwise);
  return {
    postUrn,
    url: known(rest.url, postUrl(postUrn)),
    author: known(rest.author),
    text,
    visibility: known(rest.visibility),
    attachment: known(rest.attachment),
    publishedAt,
    ...(typeof editedAt === 'string' ? { editedAt } : {}),
  };
}

/**
 * The posts published from this computer, newest first, kept in a JSON file readable only by the user.
 * LinkedIn doesn't let ordinary apps read a member's posts, so without it a post from an earlier
 * conversation could only be edited or deleted with a link the user kept.
 */
export class PostHistory {
  /** The update in progress; updates run one at a time so posts published at once are all remembered. */
  private updating: Promise<void> = Promise.resolve();

  constructor(readonly path: string, private readonly now: () => number = Date.now) {}

  async list(): Promise<PublishedPost[]> {
    return (await this.read()) ?? [];
  }

  /** Undefined when there is no file, or none this version can read. */
  private async read(): Promise<PublishedPost[] | undefined> {
    const data = (await readJsonFile(this.path)) as { version?: unknown; posts?: unknown } | undefined;
    return data?.version === 1 && Array.isArray(data.posts) ? data.posts.flatMap((post) => storedPost(post) ?? []) : undefined;
  }

  add(post: Omit<PublishedPost, 'publishedAt' | 'editedAt'>): Promise<void> {
    return this.update((posts) =>
      [{ ...post, publishedAt: this.timestamp() }, ...posts.filter((known) => known.postUrn !== post.postUrn)].slice(0, MAX_REMEMBERED_POSTS),
    );
  }

  edited(postUrn: string, text: string): Promise<void> {
    return this.update((posts) =>
      posts.some((post) => post.postUrn === postUrn)
        ? posts.map((post) => (post.postUrn === postUrn ? { ...post, text, editedAt: this.timestamp() } : post))
        : undefined,
    );
  }

  deleted(postUrn: string): Promise<void> {
    return this.update((posts) => {
      const remaining = posts.filter((post) => post.postUrn !== postUrn);
      return remaining.length < posts.length ? remaining : undefined;
    });
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async setAside(): Promise<void> {
    await rename(this.path, `${this.path}.unreadable-${this.now()}`).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  /** Applies `change` to the stored posts; it returns undefined when there is nothing to write. */
  private update(change: (posts: PublishedPost[]) => PublishedPost[] | undefined): Promise<void> {
    const run = async () => {
      const known = await this.read();
      const posts = change(known ?? []);
      if (!posts) return;
      // Keep a file that is damaged, or from a newer version, instead of overwriting the posts it holds.
      if (!known) await this.setAside();
      await writePrivateJsonFile(this.path, { version: 1, posts });
    };
    const result = this.updating.then(() => withFileLock(this.path, run));
    this.updating = result.catch(() => {});
    return result;
  }
}
