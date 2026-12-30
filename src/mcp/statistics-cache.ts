import { createHash } from 'node:crypto';
import type { LinkedInSession } from '../auth/types.js';

/** LinkedIn's own numbers lag behind by more than this, and it allows some apps only 100 requests a day. */
const KEPT_MS = 60 * 60 * 1000;
/** Far more than somebody looks at in an hour; the oldest are forgotten beyond this. */
const MAX_KEPT = 5_000;

/** When the numbers of one answer were asked of LinkedIn, as far as that wasn't just now. */
export class Freshness {
  private oldest: number | undefined;

  /** `refresh` asks LinkedIn anew for everything. */
  constructor(readonly refresh: boolean) {}

  reused(at: number): void {
    this.oldest = Math.min(this.oldest ?? at, at);
  }

  /** ISO 8601, of the oldest number; undefined when all are new. */
  get countedAt(): string | undefined {
    return this.oldest === undefined ? undefined : new Date(this.oldest).toISOString();
  }
}

/** The statistics LinkedIn gave in the past hour, so that asking about the same posts again doesn't use up the day's requests. In memory only. */
export class StatisticsCache {
  /** Oldest first. */
  private readonly answers = new Map<string, { at: number; answer: unknown }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** What `load` gives, or gave for the same `question` of the same account a while ago. A failure isn't kept. */
  async of<T>({ memberId, accessToken }: LinkedInSession, question: readonly unknown[], freshness: Freshness, load: () => Promise<T>): Promise<T> {
    // Never the token itself.
    const account = memberId ?? createHash('sha256').update(accessToken).digest('base64url');
    const key = JSON.stringify([account, ...question]);
    const kept = this.answers.get(key);
    if (kept && !freshness.refresh && this.now() - kept.at < KEPT_MS) {
      freshness.reused(kept.at);
      return kept.answer as T;
    }
    const at = this.now();
    const answer = await load();
    this.answers.delete(key);
    this.answers.set(key, { at, answer });
    if (this.answers.size > MAX_KEPT) this.answers.delete(this.answers.keys().next().value!);
    return answer;
  }
}
