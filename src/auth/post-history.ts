import { randomUUID } from 'node:crypto';
import { companyTags } from '../linkedin/text.js';
import { readJsonFile, setAside, withFileLock, writePrivateJsonFile } from './json-file.js';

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

/**
 * What was done from here to a post that isn't remembered: one published elsewhere, or long ago. LinkedIn's data export, where
 * it can still be found, has it as it was when the export was made.
 */
export interface PostChange {
  postUrn: string;
  /** What the post says since; none when it was deleted. */
  text?: string;
  /** ISO 8601. */
  changedAt: string;
}

/** A comment or reply by the user, or their Page, that was made, changed or deleted from here. */
export interface RememberedComment {
  /** Its number, the one thing that every way to name a comment has. */
  id: string;
  /** The post it is on, as it was named then. */
  postUrn: string;
  /** Its own address or, when that isn't known, the post's. */
  url: string;
  actor: string;
  /** What it says, as the user wrote it, before escaping; none once it was deleted. */
  text?: string;
  /** ISO 8601; none when it was made elsewhere. */
  commentedAt?: string;
  /** ISO 8601, when its text was last changed from here. */
  editedAt?: string;
}

/** A company that was tagged in a post from here. */
export interface TaggedCompany {
  /** As the tag has it, which LinkedIn takes only if it is exactly the Page's. */
  name: string;
  /** The URN of its Page. */
  organization: string;
  /** ISO 8601, the last time. */
  taggedAt: string;
}

/** A post whose comments were turned off from here, which deleted those it had. */
interface ClearedPost {
  postUrn: string;
  /** ISO 8601, the last time. */
  clearedAt: string;
}

type NamedComment = Pick<RememberedComment, 'id' | 'postUrn' | 'url' | 'actor'>;

/** Older posts are forgotten beyond this many, and so are changes to others, and comments: every tool that needs one reads them all. */
export const MAX_REMEMBERED_POSTS = 1_000;
/** So are companies beyond this many, which are sorted anew for every post. */
export const MAX_REMEMBERED_COMPANIES = 100;
/** Unconfirmed posts are forgotten beyond this many, or after this long: by then the user has looked, or never will. */
const MAX_UNCONFIRMED_POSTS = 20;
const UNCONFIRMED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

interface Remembered {
  posts: PublishedPost[];
  unconfirmed: UnconfirmedPost[];
  changes: PostChange[];
  comments: RememberedComment[];
  companies: TaggedCompany[];
  cleared: ClearedPost[];
}

/** The posts there is room for. What the edited ones among the others say is kept as a change. */
function trimmed(posts: PublishedPost[], changes: PostChange[]): Pick<Remembered, 'posts' | 'changes'> {
  const forgotten = posts.slice(MAX_REMEMBERED_POSTS).flatMap(({ postUrn, text, editedAt }) => (editedAt === undefined ? [] : [{ postUrn, text, changedAt: editedAt }]));
  return { posts: posts.slice(0, MAX_REMEMBERED_POSTS), changes: withChanges(changes, forgotten) };
}

/** `changes` with `latest`, which take the place of earlier ones to the same posts. */
const withChanges = (changes: PostChange[], latest: PostChange[]): PostChange[] =>
  [...latest, ...changes.filter(({ postUrn }) => !latest.some((change) => change.postUrn === postUrn))].slice(0, MAX_REMEMBERED_POSTS);

/** `comments` as they are once all on a post are gone. */
const withoutThoseOn = (comments: RememberedComment[], postUrn: string): RememberedComment[] =>
  comments.map((comment) => (comment.postUrn === postUrn ? { ...comment, text: undefined } : comment));

/** `companies` with those `text` tags, the last tagged first. One tagged by another name before gets the new one. */
function withCompanies(companies: TaggedCompany[], text: string, taggedAt: string): TaggedCompany[] {
  const latestFirst = [...companyTags(text).map((tag) => ({ ...tag, taggedAt })), ...companies].toSorted((a, b) => b.taggedAt.localeCompare(a.taggedAt));
  const organizations = latestFirst.map(({ organization }) => organization);
  return latestFirst.filter(({ organization }, index) => organizations.indexOf(organization) === index).slice(0, MAX_REMEMBERED_COMPANIES);
}

/** Recognizes a `T` in what the file holds by the text it has in each of `keys`. */
const having = <T>(...keys: Array<keyof T>) => (value: unknown): value is T => keys.every((key) => typeof (value as T | null | undefined)?.[key] === 'string');
const isPublishedPost = having<PublishedPost>('postUrn', 'text', 'publishedAt');
const isUnconfirmedPost = having<UnconfirmedPost>('id', 'text', 'attemptedAt');
const isTaggedCompany = having<TaggedCompany>('name', 'organization', 'taggedAt');
const isClearedPost = having<ClearedPost>('postUrn', 'clearedAt');
const isPostChange = (value: unknown): value is PostChange =>
  having<PostChange>('postUrn', 'changedAt')(value) && (value.text === undefined || typeof value.text === 'string');
const isRememberedComment = (value: unknown): value is RememberedComment =>
  having<RememberedComment>('id', 'postUrn', 'url', 'actor')(value) && (value.text === undefined || typeof value.text === 'string');

/**
 * The posts and comments published from this computer, newest first, kept in a JSON file readable only by the user.
 * LinkedIn doesn't let ordinary apps read a member's posts and comments, so without it one from an earlier
 * conversation could only be edited or deleted with a link the user kept, and no edit could be undone.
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

  /** What was done from here to posts that {@link list} doesn't have, latest first. */
  async changes(): Promise<PostChange[]> {
    return (await this.read())?.changes ?? [];
  }

  /** What a post says, as last published or edited from here; undefined when that isn't known, or it was deleted. */
  async textOf(postUrn: string): Promise<string | undefined> {
    const known = await this.read();
    return (known?.posts.find((post) => post.postUrn === postUrn) ?? known?.changes.find((change) => change.postUrn === postUrn))?.text;
  }

  /** The user's comments that were made, changed or, without a text, deleted from here, the last of these first. */
  async comments(): Promise<RememberedComment[]> {
    return (await this.read())?.comments ?? [];
  }

  /**
   * Until when the comments on posts are gone, by the posts' URNs: of those that were deleted from here, or had comments turned off. An
   * export may still have them.
   */
  async commentsGone(): Promise<Map<string, string>> {
    const { changes = [], cleared = [] } = (await this.read()) ?? {};
    const deleted = changes.filter(({ text }) => text === undefined);
    // A post that is deleted has none any more, whatever was done to it before.
    return new Map([...cleared.map(({ postUrn, clearedAt }) => [postUrn, clearedAt] as const), ...deleted.map(({ postUrn, changedAt }) => [postUrn, changedAt] as const)]);
  }

  /** The companies tagged in posts from here, the last tagged first. */
  async companies(): Promise<TaggedCompany[]> {
    const { posts = [], companies = [] } = (await this.read()) ?? {};
    // Posts from before the companies were remembered have them too.
    return posts.reduce((known, { text, publishedAt, editedAt = publishedAt }) => withCompanies(known, text, editedAt), companies);
  }

  /** Undefined when there is no file, or none this version can read. */
  private async read(): Promise<Remembered | undefined> {
    const data = (await readJsonFile(this.path)) as { version?: unknown; posts?: unknown; unconfirmed?: unknown; changes?: unknown; comments?: unknown; companies?: unknown; cleared?: unknown } | undefined;
    if (data?.version !== 1 || !Array.isArray(data.posts)) return undefined;
    const readable = <T>(items: unknown, isItem: (item: unknown) => item is T): T[] => (Array.isArray(items) ? items.filter(isItem) : []);
    return {
      posts: data.posts.filter(isPublishedPost),
      unconfirmed: readable(data.unconfirmed, isUnconfirmedPost),
      changes: readable(data.changes, isPostChange),
      comments: readable(data.comments, isRememberedComment),
      companies: readable(data.companies, isTaggedCompany),
      cleared: readable(data.cleared, isClearedPost),
    };
  }

  /**
   * Notes a post that is about to be sent, and returns its ID: {@link add}, {@link refused} or {@link duplicate}
   * settle it once LinkedIn has answered. Should it never answer, or this process end first, the post stays unconfirmed.
   */
  async attempt(post: Omit<UnconfirmedPost, 'id' | 'attemptedAt'>): Promise<string> {
    const id = randomUUID();
    await this.update(({ unconfirmed }) => ({
      unconfirmed: [{ id, ...post, attemptedAt: this.timestamp() }, ...unconfirmed].slice(0, MAX_UNCONFIRMED_POSTS),
    }));
    return id;
  }

  /** Forgets an attempt that LinkedIn turned down. */
  refused(id: string): Promise<void> {
    return this.update(({ unconfirmed }) => ({ unconfirmed: unconfirmed.filter((attempt) => attempt.id !== id) }));
  }

  /**
   * Forgets an attempt that LinkedIn turned down because `published`, the same post, is there already. An earlier attempt
   * that was never confirmed is then what published it, so that one is remembered as published.
   */
  duplicate(id: string, published: Pick<PublishedPost, 'postUrn' | 'url'>): Promise<void> {
    return this.update(({ posts, unconfirmed, changes }) => {
      const refused = unconfirmed.find((attempt) => attempt.id === id);
      const same = (attempt: UnconfirmedPost) => attempt.author === refused?.author && attempt.text === refused.text;
      const earlier = unconfirmed.find((attempt) => attempt.id !== id && same(attempt));
      const settled = { unconfirmed: unconfirmed.filter((attempt) => !same(attempt)) };
      if (!earlier || posts.some(({ postUrn }) => postUrn === published.postUrn)) return settled;
      const { id: _id, attemptedAt, ...post } = earlier;
      // Newest first, and other posts may have been published since; the times are all in one format, so they sort as text.
      const index = posts.findIndex(({ publishedAt }) => publishedAt <= attemptedAt);
      const found = posts.toSpliced(index < 0 ? posts.length : index, 0, { ...published, ...post, publishedAt: attemptedAt });
      return { ...settled, ...trimmed(found, changes) };
    });
  }

  /** Earlier attempts at the same post are settled too: LinkedIn refuses to publish the same text twice. */
  add(post: Omit<PublishedPost, 'publishedAt' | 'editedAt'>): Promise<void> {
    return this.update(({ posts, unconfirmed, changes, companies }) => ({
      companies: withCompanies(companies, post.text, this.timestamp()),
      ...trimmed([{ ...post, publishedAt: this.timestamp() }, ...posts.filter((known) => known.postUrn !== post.postUrn)], changes),
      unconfirmed: unconfirmed.filter(({ author, text }) => author !== post.author || text !== post.text),
    }));
  }

  edited(postUrn: string, text: string): Promise<void> {
    return this.update(({ posts, changes, companies }) => ({
      companies: withCompanies(companies, text, this.timestamp()),
      ...(posts.some((post) => post.postUrn === postUrn)
        ? { posts: posts.map((post) => (post.postUrn === postUrn ? { ...post, text, editedAt: this.timestamp() } : post)) }
        : { changes: withChanges(changes, [{ postUrn, text, changedAt: this.timestamp() }]) }),
    }));
  }

  /** Its comments are gone with it. */
  deleted(postUrn: string): Promise<void> {
    return this.update(({ posts, changes, comments }) => ({
      posts: posts.filter((post) => post.postUrn !== postUrn),
      // Also of one that was published here: an export may have it.
      changes: withChanges(changes, [{ postUrn, changedAt: this.timestamp() }]),
      comments: withoutThoseOn(comments, postUrn),
    }));
  }

  commented(comment: NamedComment & { text: string }): Promise<void> {
    return this.withComment(comment.id, () => ({ ...comment, commentedAt: this.timestamp() }));
  }

  /** Also remembers a comment that was made elsewhere, so that the edit can be undone. */
  commentEdited(comment: NamedComment & { text: string }): Promise<void> {
    return this.withComment(comment.id, (known) => ({ ...comment, ...known, text: comment.text, editedAt: this.timestamp() }));
  }

  /** Remembers that it is gone, as an export may still have it. */
  commentDeleted(comment: NamedComment): Promise<void> {
    return this.withComment(comment.id, () => comment);
  }

  /** Remembers that all comments on a post are gone, as LinkedIn deletes them when they are turned off. */
  commentsDeleted(postUrn: string): Promise<void> {
    return this.update(({ comments, cleared }) => ({
      comments: withoutThoseOn(comments, postUrn),
      cleared: [{ postUrn, clearedAt: this.timestamp() }, ...cleared.filter((post) => post.postUrn !== postUrn)].slice(0, MAX_REMEMBERED_POSTS),
    }));
  }

  private withComment(id: string, change: (known: RememberedComment | undefined) => RememberedComment): Promise<void> {
    return this.update(({ comments }) => ({
      comments: [change(comments.find((comment) => comment.id === id)), ...comments.filter((comment) => comment.id !== id)].slice(0, MAX_REMEMBERED_POSTS),
    }));
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  /** Applies `change` to what is stored; it returns what is new. */
  private update(change: (known: Remembered) => Partial<Remembered>): Promise<void> {
    const run = async () => {
      const known = await this.read();
      const before = known ?? { posts: [], unconfirmed: [], changes: [], comments: [], companies: [], cleared: [] };
      if (!known) await setAside(this.path, this.now());
      const { posts, unconfirmed, changes, comments, companies, cleared } = { ...before, ...change(before) };
      await writePrivateJsonFile(this.path, {
        version: 1,
        posts,
        ...(unconfirmed.length > 0 && { unconfirmed }),
        ...(changes.length > 0 && { changes }),
        ...(comments.length > 0 && { comments }),
        ...(companies.length > 0 && { companies }),
        ...(cleared.length > 0 && { cleared }),
      });
    };
    const result = this.updating.then(() => withFileLock(this.path, run));
    this.updating = result.catch(() => {});
    return result;
  }
}
