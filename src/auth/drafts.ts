import { randomBytes } from 'node:crypto';
import { UserInputError } from '../errors.js';
import { readJsonFile, setAside, withFileLock, writePrivateJsonFile } from './json-file.js';

/** A post the user wants to publish later. */
export interface Draft {
  id: string;
  /** The arguments of linkedin_create_post, the text among them. Files are only named: they are read when it is published. */
  post: { text: string } & Record<string, unknown>;
  /** YYYY-MM-DD, when the user means to publish it. */
  day?: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601, when it was last changed. */
  changedAt?: string;
}

/** More than anyone goes through; a forgotten one is better deleted than kept unseen. */
export const MAX_DRAFTS = 100;

function isDraft(value: unknown): value is Draft {
  const draft = value as Partial<Draft> | null | undefined;
  return typeof draft?.id === 'string' && typeof draft.post?.text === 'string' && typeof draft.createdAt === 'string' && (draft.day === undefined || typeof draft.day === 'string');
}

/**
 * Posts saved for later, in a JSON file readable only by the user, as LinkedIn's API has no drafts of its own. None is ever
 * published by itself: the user asks for it, and approves it then.
 */
export class Drafts {
  /** How many it keeps; the tools read it here, so that they needn't load this module, which remote mode mustn't. */
  readonly capacity = MAX_DRAFTS;

  constructor(readonly path: string, private readonly now: () => number = Date.now) {}

  /** By the day they are for, those without one last; of one day, the oldest first. */
  async list(): Promise<Draft[]> {
    const drafts = (await this.read()) ?? [];
    // After every day there is.
    const day = (draft: Draft) => draft.day ?? '9999-99-99';
    return drafts.sort((a, b) => day(a).localeCompare(day(b)) || a.createdAt.localeCompare(b.createdAt));
  }

  /** Saves a draft, in the place of the one with this `id` if one is given, which is then returned as well. */
  async save(draft: Pick<Draft, 'post' | 'day'>, id?: string): Promise<{ saved: Draft; replaced?: Draft }> {
    let saved: Draft;
    let replaced: Draft | undefined;
    await this.update((drafts) => {
      const at = new Date(this.now()).toISOString();
      if (id !== undefined) {
        replaced = this.find(drafts, id);
        saved = { id, ...draft, createdAt: replaced.createdAt, changedAt: at };
        return drafts.map((other) => (other.id === id ? saved : other));
      }
      if (drafts.length >= MAX_DRAFTS) throw new UserInputError(`There are ${MAX_DRAFTS} drafts already, which is the most the connector keeps. Delete one first: linkedin_list_drafts has them.`);
      saved = { id: randomBytes(3).toString('hex'), ...draft, createdAt: at };
      return [...drafts, saved];
    });
    return { saved: saved!, replaced };
  }

  /** Deletes a draft and returns it. */
  async delete(id: string): Promise<Draft> {
    let deleted: Draft;
    await this.update((drafts) => {
      deleted = this.find(drafts, id);
      return drafts.filter((draft) => draft.id !== id);
    });
    return deleted!;
  }

  private find(drafts: Draft[], id: string): Draft {
    const draft = drafts.find((known) => known.id === id);
    if (!draft) throw new UserInputError(`There is no draft "${id}": it may have been published or deleted. linkedin_list_drafts has those there are.`);
    return draft;
  }

  /** Undefined when there is no file, or none this version can read. */
  private async read(): Promise<Draft[] | undefined> {
    const data = (await readJsonFile(this.path)) as { version?: unknown; drafts?: unknown } | undefined;
    return data?.version === 1 && Array.isArray(data.drafts) ? data.drafts.filter(isDraft) : undefined;
  }

  private update(change: (drafts: Draft[]) => Draft[]): Promise<void> {
    return withFileLock(this.path, async () => {
      const known = await this.read();
      const drafts = change(known ?? []);
      if (!known) await setAside(this.path, this.now());
      await writePrivateJsonFile(this.path, { version: 1, drafts });
    });
  }
}
