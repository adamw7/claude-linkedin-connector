import { safeFetch, type SafeFetchResult } from '../net/safe-fetch.js';
import type { KeptMedia } from './kept-media.js';

/** Downloads a file or page like {@link safeFetch}. */
export type Download = typeof safeFetch;

/** The downloads of one tool call. */
export interface CallDownloads {
  fetch: Download;
  /** Forgets the files it used, as nobody needs them any more: should the user ask for the same again, they may have replaced one. */
  forget: () => void;
}

/**
 * The files behind links of the past minutes. Downloading one again to publish what was previewed or approved takes as long as the first time, of the
 * minute that many apps wait for an answer; and what the link leads to by then may be another file than the user has seen.
 */
export class Downloads {
  /** `account` is whose they are, where several share what is kept. */
  constructor(
    private readonly kept: KeptMedia,
    private readonly account = '',
  ) {}

  /** For one call. Without `reuse`, as for a preview, it downloads every file, which the user may have changed since, and keeps it for the calls after that. */
  forCall(reuse: boolean): CallDownloads {
    const used = new Set<string>();
    return {
      fetch: async (url, options) => {
        // A file that is too large for one use, or only its start, isn't what another wants.
        const key = `download ${JSON.stringify([this.account, options.maxBytes, url])}`;
        used.add(key);
        const kept = reuse ? this.kept.get<SafeFetchResult>(key) : undefined;
        if (kept) return kept;
        const file = await safeFetch(url, options);
        this.kept.keep(key, file);
        return file;
      },
      forget: () => used.forEach((key) => this.kept.forget(key)),
    };
  }
}
