import { VERSION } from '../version.js';
import { readJsonFile, withFileLock, writePrivateJsonFile } from './json-file.js';

/** What LinkedIn answered, if it had anything, and when, in epoch milliseconds. */
export interface KeptAnswer {
  at: number;
  answer?: unknown;
}

/** More than LinkedIn answers in an hour; of more, the oldest are forgotten. */
export const MAX_KEPT_ANSWERS = 1_000;

const isKept = (value: unknown): value is KeptAnswer => typeof (value as KeptAnswer | null)?.at === 'number';

/**
 * The statistics LinkedIn gave a while ago, in a JSON file readable only by the user: each conversation has a connector of its own, and
 * LinkedIn allows some apps only 100 requests a day. Nothing is lost without it, so a file that can't be read or written goes unnoticed.
 */
export class StatisticsFile {
  private waiting = new Map<string, KeptAnswer>();
  private last: Promise<void> = Promise.resolve();
  private next: Promise<void> | undefined;

  constructor(readonly path: string) {}

  async recall(key: string): Promise<KeptAnswer | undefined> {
    return (await this.read().catch(() => undefined))?.get(key);
  }

  /** Adds an answer, and forgets those from before `oldest`. Those that come while others are being written are written together after that. */
  keep(key: string, kept: KeptAnswer, oldest: number): Promise<void> {
    this.waiting.set(key, kept);
    this.next ??= this.last = this.last.then(() => this.write(oldest)).catch(() => {});
    return this.next;
  }

  private async write(oldest: number): Promise<void> {
    const added = this.waiting;
    this.waiting = new Map();
    this.next = undefined;
    await withFileLock(this.path, async () => {
      const answers = new Map([...(await this.read()), ...added].filter(([, { at }]) => at >= oldest).sort(([, a], [, b]) => a.at - b.at));
      await writePrivateJsonFile(this.path, { version: VERSION, answers: Object.fromEntries([...answers].slice(-MAX_KEPT_ANSWERS)) });
    });
  }

  /** None when there is no file, or one from another version, which may have kept them in another form. */
  private async read(): Promise<Map<string, KeptAnswer>> {
    const data = (await readJsonFile(this.path)) as { version?: unknown; answers?: object } | undefined;
    return new Map(data?.version === VERSION ? Object.entries(data.answers ?? {}).filter((entry): entry is [string, KeptAnswer] => isKept(entry[1])) : []);
  }
}
