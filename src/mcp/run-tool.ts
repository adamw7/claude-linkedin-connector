import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
  type ToolCallback,
} from '@modelcontextprotocol/server';
import type { z } from 'zod';
import { ACCESS_TOKEN_HINT } from '../auth/hints.js';
import type { LinkedInSession } from '../auth/types.js';
import { CancelledError, DeclinedError, LinkedInApiError, NotAuthenticatedError } from '../errors.js';
import type { Downloads } from '../linkedin/downloads.js';
import { noted, withAdvice } from './advice.js';
import { type Approval, type Approve, ApprovalNeeded, askedBy, confirmationCode, confirmationField, throughApp, throughClaude } from './approval.js';
import type { Call } from './call.js';
import { errorResult } from './errors.js';
import { given } from './inputs.js';
import type { Reservation } from './media-budget.js';
import type { ConnectorOptions } from './options.js';
import { startProgress } from './progress.js';
import type { Sessions } from './sessions.js';
import { brief } from './tool-schema.js';

/** Ends the description of a tool that has the user approve what it does: Claude asking them too would only have them say yes twice. */
const CONNECTOR_ASKS =
  "Only call this when the user has asked for it, but don't ask for their approval in the chat first: the connector does that.";

/** What registers the tools on `server`, and runs their calls. */
export function createToolRunner(server: McpServer, options: ConnectorOptions, { connecting, currentSession }: Sessions, downloads: Downloads) {
  const { mode, auth, askApproval = true, confirmationKey } = options;

  /**
   * Registers a tool whose handler returns its structured result. Failures become error results; every call is reported to `onToolCall`.
   * `approval` is for a tool that has the user approve what it does: it also takes the code Claude may need for that. It says what Claude
   * has to do first when the connector leaves asking to it, and ends the description then.
   */
  return <In extends z.ZodObject, Out extends z.ZodObject>(
    name: string,
    { approval, ...config }: { title: string; description: string; inputSchema: In; outputSchema: Out; annotations: ToolAnnotations; approval?: string },
    handler: (args: z.output<In>, call: Call) => Promise<z.input<Out>>,
  ): void => {
    const confirms = approval !== undefined && askApproval;
    const run = async (input: z.output<In> & { confirmation?: string }, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
      const start = performance.now();
      let approved: Approval | undefined;
      const finished = (error?: unknown) =>
        options.onToolCall?.({ tool: name, ok: error === undefined, durationMs: Math.round(performance.now() - start), error, approval: approved });
      const { confirmation: code, ...rest } = input;
      const confirmation = given(code);
      const args = rest as z.output<In>;
      // The SDK's signal may give any reason, such as the client's own words: this one names the failure.
      const cancellation = new AbortController();
      const cancel = () => cancellation.abort(new CancelledError());
      if (ctx.mcpReq.signal.aborted) cancel();
      else ctx.mcpReq.signal.addEventListener('abort', cancel, { once: true });
      const { signal } = cancellation;
      const progress = startProgress(ctx);
      const askedAlready = approval !== undefined && (!askApproval || confirmation !== undefined);
      const open = connecting({ name, signal, report: progress.report, askedAlready });
      /** Whom the call acts as, once it has connected. */
      let session: LinkedInSession | undefined;
      const connect: Call['connect'] = async (feature) => {
        const opened = await open(feature);
        ({ session } = opened);
        return opened;
      };
      // What the client can do comes with each request, or in older protocol versions once, when it connects.
      const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
      const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities();
      const by = askedBy(capabilities);
      const approve: Approve = async (words, question, content) => {
        if (!confirms) return;
        await (by === 'app' ? throughApp(ctx, name, args) : throughClaude(name, args, confirmationKey, confirmation, () => session?.memberId))(words, question, content);
        approved = by;
      };
      const confirmationFor: Call['confirmation'] = async (called, calledWith, content) => {
        if (!askApproval || by !== 'claude') return undefined;
        // A sign-in that can't be had now is no reason not to check a post.
        const account = (await currentSession().catch(() => undefined))?.memberId;
        return confirmationCode(confirmationKey, called, calledWith, content(), account);
      };
      const files = downloads.forCall(approval !== undefined);
      const reservations: Reservation[] = [];
      const reserve: Call['reserve'] = async (bytes) => {
        const reservation = await options.mediaBudget?.reserve(bytes, signal);
        if (reservation) reservations.push(reservation);
        return (media, copies) => reservation?.hold(media, copies);
      };
      const shown: CallToolResult['content'] = [];
      const show: Call['show'] = (content) => void shown.push(...content);
      try {
        const structured = noted(config.outputSchema, await handler(args, { connect, signal, download: files.fetch, report: progress.report, approve, confirmation: confirmationFor, show, reserve }));
        finished();
        if (approval !== undefined) files.forget();
        // Not indented: Claude pays for every space, a quarter of a long list of connections.
        return { content: [{ type: 'text', text: JSON.stringify(structured) }, ...shown], structuredContent: structured };
      } catch (error) {
        if (error instanceof ApprovalNeeded) return error.result;
        finished(error);
        if (error instanceof DeclinedError) files.forget();
        // Signing in again won't replace LINKEDIN_ACCESS_TOKEN, so don't suggest it.
        if (error instanceof LinkedInApiError && error.status === 401 && (await auth.status().catch(() => undefined))?.source === 'environment') {
          return errorResult(
            new NotAuthenticatedError('LinkedIn rejected the access token in LINKEDIN_ACCESS_TOKEN (it has expired or been revoked).', { hint: ACCESS_TOKEN_HINT }),
            mode,
          );
        }
        return errorResult(error, mode);
      } finally {
        progress.stop();
        // Whatever is still under way, such as other parts of a video of which one failed, has no use any more, nor its media.
        cancel();
        for (const { release } of reservations) release();
      }
    };
    const callback = (args: Parameters<typeof run>[0], ctx: ServerContext) => {
      const call = run(args, ctx);
      options.track?.(call);
      return call;
    };
    const taken = confirms ? config.inputSchema.extend({ confirmation: confirmationField }) : config.inputSchema;
    const inputSchema = brief(taken, `${name} arguments`, options.toolSchemas);
    const outputSchema = brief(withAdvice(config.outputSchema), `${name} result`, options.toolSchemas);
    const description = approval === undefined ? config.description : `${config.description} ${askApproval ? CONNECTOR_ASKS : approval}`;
    server.registerTool(name, { ...config, description, inputSchema, outputSchema }, callback as ToolCallback<typeof inputSchema>);
  };
}
