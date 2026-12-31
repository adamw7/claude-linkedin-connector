import type { CallToolResult } from '@modelcontextprotocol/server';
import type { LinkedInSession } from '../auth/types.js';
import type { LinkedInClient } from '../linkedin/client.js';
import type { Download } from '../linkedin/downloads.js';
import type { Feature } from '../linkedin/scopes.js';
import type { Approve } from './approval.js';
import type { Reservation } from './media-budget.js';
import type { Report } from './progress.js';

/** The LinkedIn client for the signed-in member, and their session; `feature` is one the call needs. */
export type Connect = (feature?: Feature) => Promise<{ client: LinkedInClient; session: LinkedInSession }>;

/** What a tool's handler gets besides its arguments. */
export interface Call {
  /** Opens the LinkedIn client; in local mode, has the user sign in first if they have to. */
  connect: Connect;
  /** Aborted when the client cancels the call: the LinkedIn client then sends nothing more, and downloads given it stop. */
  signal: AbortSignal;
  /** Downloads a file or page; what was downloaded for a preview, or for the question to the user, isn't again to publish it. */
  download: Download;
  /** Tells the client what a call that can take long is doing. */
  report: Report;
  /** Has the user approve what is about to happen; needed before anything on LinkedIn changes, in a tool registered with `approval`. */
  approve: Approve;
  /** The code with which Claude can call `tool` with `args`, as whoever is signed in now, once the user approved it; undefined when none is needed. */
  confirmation: (tool: string, args: unknown, content: () => unknown) => Promise<string | undefined>;
  /** Adds pictures, or whatever else doesn't fit in the structured result, to the answer after that. */
  show: (content: CallToolResult['content']) => void;
  /**
   * Waits until media of up to `bytes` may be held in memory (at once in local mode, where nobody else's are), until
   * the call ends. Returns a function to hand them over to once they are loaded.
   */
  reserve: (bytes: number) => Promise<Reservation['hold']>;
}
