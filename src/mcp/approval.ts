import { createHash } from 'node:crypto';
import { type ClientCapabilities, inputRequired, type InputRequiredResult, inputResponse, type ServerContext } from '@modelcontextprotocol/server';
import { DeclinedError } from '../errors.js';

/**
 * Has the user approve what a call is about to do on LinkedIn, by asking them `question` in Claude's app: Claude is told
 * to get their approval first, but text it reads could talk it out of that. Does nothing when the app can't ask.
 */
export type Approve = (question: string) => Promise<void>;

/** Ends a call that needs the user's answer first: `result` has the question, and the client calls again with the answer. */
export class ApprovalNeeded extends Error {
  override readonly name = 'ApprovalNeeded';

  constructor(readonly result: InputRequiredResult) {
    super('The user has to approve this first.');
  }
}

/** The name of the question in what the client gets and sends back. */
const QUESTION = 'approval';

/** Whether the client can ask the user something with a form; one that doesn't say which ways it knows means this one. */
function canAsk(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** The `approve` for one call of `tool` with `args`. */
export function approver({ mcpReq }: ServerContext, capabilities: ClientCapabilities | undefined, tool: string, args: unknown): Approve {
  return async (question) => {
    if (!canAsk(capabilities)) return;
    // An answer counts only for exactly what was asked: a link's title, say, may have changed since.
    const asked = createHash('sha256').update(JSON.stringify([tool, args, question])).digest('base64url');
    const answer = inputResponse(mcpReq.inputResponses, QUESTION);
    if (answer.kind !== 'elicit' || mcpReq.requestState() !== asked) {
      const request = inputRequired.elicit({ message: question, requestedSchema: { type: 'object', properties: {} } });
      throw new ApprovalNeeded(inputRequired({ inputRequests: { [QUESTION]: request }, requestState: asked }));
    }
    if (answer.action !== 'accept') throw new DeclinedError();
  };
}
