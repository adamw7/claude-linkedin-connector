import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { ApprovalNeeded, approver, askedBy, withNotes } from '../src/mcp/approval.js';

describe('who asks the user', () => {
  it.each([
    ['app', { elicitation: { form: {} } }],
    ['app', { elicitation: { form: {}, url: {} } }],
    // One that doesn't say how it can ask means a form.
    ['app', { elicitation: {} }],
    ['claude', { elicitation: { url: {} } }],
    ['claude', {}],
    ['claude', undefined],
  ])('is the %s for a client with %j', (by, capabilities) => {
    expect(askedBy(capabilities)).toBe(by);
  });
});

describe('notes in the question', () => {
  // What it starts with when the user is asked again, with the empty line after it.
  const again = 'This has changed since you were asked: please check it again. If it keeps changing, use a saved file, not a link.\n\n'.length;

  it('come after it', () => {
    expect(withNotes('Publish it?', [])).toBe('Publish it?');
    expect(withNotes('Publish it?', ['One.', 'Two.'])).toBe('Publish it?\n\nNote: One.\n\nNote: Two.');
  });

  it('are left out when the app would cut the question off for them, now or when it comes again', () => {
    const room = 4000 - again - '\n\nNote: One.'.length;
    const [fits, tooLong] = ['x'.repeat(room), 'x'.repeat(room + 1)];
    expect(withNotes(fits, ['One.', 'Two.'])).toBe(`${fits}\n\nNote: One.`);
    expect(withNotes(tooLong, ['One.'])).toBe(tooLong);
  });
});

describe('approval in the app', () => {
  /** What a call that comes with `state`, but no answer, is told. */
  async function asked(state: string | undefined): Promise<InputRequiredResult> {
    const ctx = { mcpReq: { inputResponses: undefined, requestState: () => state } } as unknown as ServerContext;
    const error = await approver('app', ctx, 'linkedin_delete_post', { post: 'urn:li:share:1' }, undefined)('Delete it?').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApprovalNeeded);
    return (error as ApprovalNeeded).result as InputRequiredResult;
  }

  it('is not given by a call that comes with what was asked, but no answer', async () => {
    const first = await asked(undefined);
    expect(first.inputRequests).toMatchObject({ approval: { params: { message: 'Delete it?' } } });
    // The same question again, as nothing has changed.
    expect(await asked(first.requestState)).toEqual(first);
  });
});
