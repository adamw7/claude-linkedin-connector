import type { ServerContext } from '@modelcontextprotocol/server';

/** How often the last step is reported again while it goes on. */
const REPEAT_MS = 10_000;

/** Tells the client what a tool call is doing. */
export type Report = (step: string) => void;

/**
 * Progress notifications for one tool call, if the client asked for them. Besides showing the user what goes on, they
 * keep clients that restart their timeout on progress from giving up on a long upload, so a step is reported again and
 * again until the next one or `stop`: on a slow connection, even one part of a video can take minutes.
 */
export function startProgress({ mcpReq }: ServerContext): { report: Report; stop: () => void } {
  const progressToken = mcpReq._meta?.progressToken;
  if (progressToken === undefined) return { report: () => {}, stop: () => {} };
  let progress = 0;
  let timer: NodeJS.Timeout | undefined;
  // Progress is a courtesy: a client that is gone must not fail the call.
  const send = (message: string) =>
    void mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message } }).catch(() => {});
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const report = (step: string) => {
    // Once one part of a video fails, the call is over while others are still going up.
    if (stopped) return;
    clearInterval(timer);
    send(step);
    timer = setInterval(send, REPEAT_MS, step);
  };
  return { report, stop };
}
