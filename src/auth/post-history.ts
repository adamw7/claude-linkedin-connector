import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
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

/** A post sent to LinkedIn that never came back as published or refused, so it may be on LinkedIn or not. */
export interface UnconfirmedPost extends Pick<PublishedPost, 'author' | 'text' | 'visibility' | 'attachment'> {
  id: string;
  /** ISO 8601. */
  attemptedAt: string;
}

/** Older posts are forgotten beyond this many. */
export const MAX_REMEMBERED_POSTS = 100;
/** Unconfirmed posts are forgotten beyond this many, or after this long: by then the user has looked, or never will. */
const MAX_UNCONFIRMED_POSTS = 20;
const UNCONFIRMED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

interface Remembered {
  posts: PublishedPost[];
  unconfirmed: UnconfirmedPost[];
}

function isPublishedPost(value: unknown): value is PublishedPost {
  const post = value as Partial<PublishedPost> | null | undefined;
  return typeof post?.postUrn === 'string' && typeof post.text === 'string' && typeof post.publishedAt === 'string';
}

function isUnconfirmedPost(value: unknown): value is UnconfirmedPost {
  const post = value as Partial<UnconfirmedPost> | null | undefined;
  return typeof post?.id === 'string' && typeof post.text === 'string' && typeof post.attemptedAt === 'string';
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
    return (await this.read())?.posts ?? [];
  }

  /** Posts that may or may not have been published, newest first. */
  async unconfirmed(): Promise<UnconfirmedPost[]> {
    const since = this.now() - UNCONFIRMED_FOR_MS;
    return ((await this.read())?.unconfirmed ?? []).filter(({ attemptedAt }) => Date.parse(attemptedAt) >= since);
  }

  /** Undefined when there is no file, or none this version can read. */
  private async read(): Promise<Remembered | undefined> {
    const data = (await readJsonFile(this.path)) as { version?: unknown; posts?: unknown; unconfirmed?: unknown } | undefined;
    if (data?.version !== 1 || !Array.isArray(data.posts)) return undefined;
    const unconfirmed = Array.isArray(data.unconfirmed) ? data.unconfirmed.filter(isUnconfirmedPost) : [];
    return { posts: data.posts.filter(isPublishedPost), unconfirmed };
  }

  /**
   * Notes a post that is about to be sent, and returns its ID: {@link add}, {@link refused} or {@link duplicate}
   * settle it once LinkedIn has answered. Should it never answer, or this process end first, the post stays unconfirmed.
   */
  async attempt(post: Omit<UnconfirmedPost, 'id' | 'attemptedAt'>): Promise<string> {
    const id = randomUUID();
    await this.update(({ posts, unconfirmed }) => ({
      posts,
      unconfirmed: [{ id, ...post, attemptedAt: this.timestamp() }, ...unconfirmed].slice(0, MAX_UNCONFIRMED_POSTS),
    }));
    return id;
  }

  /** Forgets an attempt that LinkedIn turned down. */
  refused(id: string): Promise<void> {
    return this.update(({ posts, unconfirmed }) => ({ posts, unconfirmed: unconfirmed.filter((attempt) => attempt.id !== id) }));
  }

  /**
   * Forgets an attempt that LinkedIn turned down because `published`, the same post, is there already. An earlier attempt
   * that was never confirmed is then what published it, so that one is remembered as published.
   */
  duplicate(id: string, published: Pick<PublishedPost, 'postUrn' | 'url'>): Promise<void> {
    return this.update(({ posts, unconfirmed }) => {
      const refused = unconfirmed.find((attempt) => attempt.id === id);
      const same = (attempt: UnconfirmedPost) => attempt.author === refused?.author && attempt.text === refused.text;
      const earlier = unconfirmed.find((attempt) => attempt.id !== id && same(attempt));
      const settled = { posts, unconfirmed: unconfirmed.filter((attempt) => !same(attempt)) };
      if (!earlier || posts.some(({ postUrn }) => postUrn === published.postUrn)) return settled;
      const { id: _id, attemptedAt, ...post } = earlier;
      // Newest first, and other posts may have been published since; the times are all in one format, so they sort as text.
      const index = posts.findIndex(({ publishedAt }) => publishedAt <= attemptedAt);
      const found = posts.toSpliced(index < 0 ? posts.length : index, 0, { ...published, ...post, publishedAt: attemptedAt });
      return { ...settled, posts: found.slice(0, MAX_REMEMBERED_POSTS) };
    });
  }

  /** Earlier attempts at the same post are settled too: LinkedIn refuses to publish the same text twice. */
  add(post: Omit<PublishedPost, 'publishedAt' | 'editedAt'>): Promise<void> {
    return this.update(({ posts, unconfirmed }) => ({
      posts: [{ ...post, publishedAt: this.timestamp() }, ...posts.filter((known) => known.postUrn !== post.postUrn)].slice(0, MAX_REMEMBERED_POSTS),
      unconfirmed: unconfirmed.filter(({ author, text }) => author !== post.author || text !== post.text),
    }));
  }

  edited(postUrn: string, text: string): Promise<void> {
    return this.update(({ posts, unconfirmed }) =>
      posts.some((post) => post.postUrn === postUrn)
        ? { posts: posts.map((post) => (post.postUrn === postUrn ? { ...post, text, editedAt: this.timestamp() } : post)), unconfirmed }
        : undefined,
    );
  }

  deleted(postUrn: string): Promise<void> {
    return this.update(({ posts, unconfirmed }) => {
      const remaining = posts.filter((post) => post.postUrn !== postUrn);
      return remaining.length < posts.length ? { posts: remaining, unconfirmed } : undefined;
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
  private update(change: (known: Remembered) => Remembered | undefined): Promise<void> {
    const run = async () => {
      const known = await this.read();
      const changed = change(known ?? { posts: [], unconfirmed: [] });
      if (!changed) return;
      // Keep a file that is damaged, or from a newer version, instead of overwriting the posts it holds.
      if (!known) await this.setAside();
      const { posts, unconfirmed } = changed;
      await writePrivateJsonFile(this.path, { version: 1, posts, ...(unconfirmed.length > 0 ? { unconfirmed } : {}) });
    };
    const result = this.updating.then(() => withFileLock(this.path, run));
    this.updating = result.catch(() => {});
    return result;
  }
}
