import { readFileSync } from 'node:fs';
import { parseJson } from '../json.js';
import { safeFetch } from '../net/safe-fetch.js';
import { HOMEPAGE, NAME, VERSION } from '../version.js';
import { writePrivateJsonFile } from './json-file.js';

const LATEST = `https://registry.npmjs.org/${NAME}/latest`;
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/** The numbers of a version, such as 0.8.0; undefined for a pre-release or anything else, which nobody should be offered. */
const parts = (version: unknown): number[] | undefined =>
  typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : undefined;

/** Whether the version `candidate` came out after `current`. */
function isNewer(candidate: number[], current: number[]): boolean {
  const at = candidate.findIndex((part, index) => part !== current[index]);
  return at >= 0 && candidate[at]! > current[at]!;
}

/** How the user gets a new version, by where the one that runs was installed: `entry` is its script. */
export function howToUpdate(entry: string): string {
  const path = entry.replaceAll('\\', '/');
  if (path.includes('/plugins/cache/')) return `run "claude plugin update linkedin@${NAME}" in a terminal`;
  if (path.endsWith('.cjs')) return `download ${HOMEPAGE}/releases/latest/download/${NAME}.mcpb and double-click it`;
  if (path.includes('/_npx/')) return `run "npx ${NAME}@latest setup --yes" in a terminal`;
  if (path.includes('/node_modules/')) return `run "npm install -g ${NAME}@latest" in a terminal`;
  return `run "git pull && npm ci" in ${path.replace(/\/dist\/[^/]*$/, '')}`;
}

export interface UpdateCheckOptions {
  /** Where the last answer is kept: Claude starts the connector for every conversation, which mustn't ask each time. */
  file: string;
  /** The script of the connector that runs, which tells how it was installed. */
  entry: string;
  version?: string;
  /** What the npm registry says about the newest version. */
  fetchLatest?: () => Promise<string>;
  now?: () => number;
}

/** Tells the user when a newer version of the connector is out, since nothing else does: only npm's registry is asked, once a day, and told nothing about them. */
export class UpdateCheck {
  private readonly current: number[] | undefined;
  private readonly fetchLatest: () => Promise<string>;
  private readonly now: () => number;

  constructor(private readonly options: UpdateCheckOptions) {
    this.current = parts(options.version ?? VERSION);
    this.fetchLatest = options.fetchLatest ?? (async () => (await safeFetch(LATEST, { maxBytes: 1024 * 1024, timeoutMs: 5_000, accept: 'application/json' })).data.toString('utf8'));
    this.now = options.now ?? Date.now;
  }

  /** What to tell the user, as far as is known by now; undefined when they have the newest version. */
  get notice(): string | undefined {
    const { version = VERSION, entry } = this.options;
    const { latest } = this.known();
    const newest = parts(latest);
    if (!newest || !this.current || !isNewer(newest, this.current)) return undefined;
    return `Version ${newest.join('.')} of the LinkedIn connector is out; this is ${version}. To update, ${howToUpdate(entry)}, then restart Claude. What is new: ${HOMEPAGE}/blob/main/CHANGELOG.md`;
  }

  /** Asks what the newest version is, unless that was asked in the past day. Only a courtesy, so a failure goes unnoticed. */
  async refresh(): Promise<void> {
    const { checkedAt } = this.known();
    const age = this.now() - (checkedAt ?? Number.NEGATIVE_INFINITY);
    // One from the future says that the clock was changed.
    if (age >= 0 && age < CHECK_EVERY_MS) return;
    try {
      const { version } = (parseJson(await this.fetchLatest()) ?? {}) as { version?: unknown };
      if (parts(version)) await writePrivateJsonFile(this.options.file, { checkedAt: this.now(), latest: version });
    } catch {
      // Offline, or behind a proxy that doesn't let it through.
    }
  }

  private known(): { checkedAt?: number; latest?: unknown } {
    let text = '';
    try {
      text = readFileSync(this.options.file, 'utf8');
    } catch {
      // Never asked before.
    }
    const { checkedAt, latest } = (parseJson(text) ?? {}) as { checkedAt?: unknown; latest?: unknown };
    return { latest, ...(typeof checkedAt === 'number' && { checkedAt }) };
  }
}
