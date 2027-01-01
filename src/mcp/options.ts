import type { Drafts } from '../auth/drafts.js';
import type { PostHistory } from '../auth/post-history.js';
import type { LinkedInAuth } from '../auth/types.js';
import type { KeptMedia } from '../linkedin/kept-media.js';
import type { Feature } from '../linkedin/scopes.js';
import type { ApiVersion } from '../linkedin/versions.js';
import type { Approval } from './approval.js';
import type { Mode } from './errors.js';
import type { MediaBudget } from './media-budget.js';
import type { StatisticsCache } from './statistics-cache.js';
import type { ToolSchemas } from './tool-schema.js';
import type { UploadPage } from './upload-page.js';

export interface ConnectorOptions {
  mode: Mode;
  auth: LinkedInAuth;
  version: ApiVersion;
  /** Scopes the LinkedIn app is configured with; optional tools appear only when their scope is present. */
  scopes: string[];
  apiBaseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Permit fetching media from private networks (tests only). */
  allowPrivateNetwork?: boolean;
  /** Local mode: folders local file paths may point into. */
  localFileDirs?: string[];
  /** Local mode: remembers published posts, so later conversations can find them to edit or delete. */
  history?: PostHistory;
  /** Local mode: posts the user saved for later. */
  drafts?: Drafts;
  /** Local mode: what to tell the user about a newer version of the connector, if there is one. */
  updateNotice?: () => string | undefined;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Whether the connector sees to it that the user approves what is published, changed or deleted: it asks them in Claude's
   * app, or has Claude do so where the app can't show its question. On by default; otherwise only Claude's instructions say to ask.
   */
  askApproval?: boolean;
  /** The language to ask the user in, instead of the one of their LinkedIn profile. */
  language?: string;
  /**
   * Makes the codes that show, where the app can't ask, that Claude was given the question for exactly this. Keep it the same from
   * one call to the next, and known to nobody. On a server for several accounts, each needs its own: else one of them could
   * have it make a code and hide that in a page for the others.
   */
  confirmationKey: string;
  /** Remote mode: shared by all calls, limits how much media they hold in memory together. */
  mediaBudget?: MediaBudget;
  /** Remote mode: where the user uploads files of their own. */
  uploadPage?: UploadPage;
  /** Remote mode: shared by all calls, as each has a server of its own; keeps the files from links and the images that were converted for a while. */
  keptMedia?: KeptMedia;
  /** Remote mode: stands for the account the calls are from, whose files nobody else gets. */
  account?: string;
  /** Keeps the statistics LinkedIn gave for a while. Remote mode: shared by all calls too. Local mode: also in a file, for other conversations. */
  statisticsCache?: StatisticsCache;
  /** Remote mode: shared by all calls too, which must all get the same tools; keeps what clients are told of their schemas. */
  toolSchemas?: ToolSchemas;
  /** Called after every tool call, e.g. for an audit log; not for one that ended in a question to the user, as it comes again with the answer. */
  onToolCall?: (event: ToolCallEvent) => void;
  /** Is given every tool call under way, so that the process can let them finish before it exits. */
  track?: (call: Promise<unknown>) => void;
}

export interface ToolCallEvent {
  tool: string;
  ok: boolean;
  durationMs: number;
  /** The failure, when `ok` is false. */
  error?: unknown;
  /** How the user approved it, when it is something they have to. */
  approval?: Approval;
}

/** Names a feature's setting for whoever can change it: the user (in the Claude Desktop extension or as a variable), or the server's operator. */
export const settingName = (mode: Mode, feature: Feature): string => (mode === 'local' ? `"${feature.setting}" (${feature.variable})` : feature.variable);

/** Where local files may come from; undefined on a remote server, which must never read its own disk. */
export const localFolderPaths = ({ mode, localFileDirs }: ConnectorOptions) => (mode === 'local' ? (localFileDirs ?? []) : undefined);

/** The same folders in words, for Claude. */
export const localFolders = (options: ConnectorOptions): string | undefined => {
  const paths = localFolderPaths(options);
  return paths && (paths.join(', ') || 'no folder: local files are disabled');
};
