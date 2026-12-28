import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { ApprovalNeeded, approver, askedBy, confirmationCode, withNotes } from '../src/mcp/approval.js';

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

it('puts notes after the question', () => {
  expect(withNotes('Publish it?', [])).toBe('Publish it?');
  expect(withNotes('Publish it?', ['One.', 'Two.'])).toBe('Publish it?\n\nNote: One.\n\nNote: Two.');
});

describe('the code Claude passes on', () => {
  const code = confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file');

  it('stands for one tool, its arguments and what they lead to', () => {
    expect(code).toMatch(/^[0-9a-f]{16}$/);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'a file')).toBe(code);
    expect(confirmationCode('key', 'linkedin_edit_post', { text: 'Hi' }, 'a file')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi!' }, 'a file')).not.toBe(code);
    expect(confirmationCode('key', 'linkedin_create_post', { text: 'Hi' }, 'another file')).not.toBe(code);
  });

  it('takes the key to make, so that a page cannot come with it', () => {
    expect(confirmationCode('another key', 'linkedin_create_post', { text: 'Hi' }, 'a file')).not.toBe(code);
  });
});

describe('approval in the app', () => {
  /** What a call that comes with `state`, but no answer, is told. */
  async function asked(state: string | undefined, question = 'Delete it?'): Promise<InputRequiredResult> {
    const ctx = { mcpReq: { inputResponses: undefined, requestState: () => state } } as unknown as ServerContext;
    const approve = approver('app', ctx, 'linkedin_delete_post', { post: 'urn:li:share:1' }, { key: 'key', confirmation: undefined });
    const error = await approve(question).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApprovalNeeded);
    return (error as ApprovalNeeded).result as InputRequiredResult;
  }
  /** What the app shows for `question`. */
  const shown = async (question: string, state?: string) => {
    const { inputRequests } = await asked(state, question);
    return (inputRequests!.approval as { params: { message: string } }).params.message;
  };

  it('is not given by a call that comes with what was asked, but no answer', async () => {
    const first = await asked(undefined);
    expect(first.inputRequests).toMatchObject({ approval: { params: { message: 'Delete it?' } } });
    // The same question again, as nothing has changed.
    expect(await asked(first.requestState)).toEqual(first);
  });

  it('is asked for in 4,000 characters, all that Claude shows, and says first how many more there are', async () => {
    const cutOff = (missing: string) => `This is too long to show in full: the last ${missing} characters are missing. To check them first, decline and ask Claude for them.\n\n`;
    expect(await shown('x'.repeat(4000))).toBe('x'.repeat(4000));
    // 128 characters say so when it is this long, and one shows where it is cut off.
    expect(await shown('x'.repeat(4001))).toBe(`${cutOff('130')}${'x'.repeat(3871)}…`);
    const long = await shown('x'.repeat(5000));
    expect(long).toBe(`${cutOff('1,129')}${'x'.repeat(3871)}…`);
    expect(long).toHaveLength(4000);
    // Never half an emoji, which would show as a broken character.
    expect(await shown(`x${'🎨'.repeat(2500)}`)).toBe(`${cutOff('1,130')}x${'🎨'.repeat(1935)}…`);
    expect(await shown('🎨'.repeat(2500))).toBe(`${cutOff('1,130')}${'🎨'.repeat(1935)}…`);
  });

  it('is asked for again in as many characters', async () => {
    const changed = 'This has changed since you were asked: please check it again. If it keeps changing, use a saved file, not a link.\n\n';
    const fits = 'x'.repeat(4000 - changed.length);
    expect(await shown(fits, 'another')).toBe(changed + fits);
    const long = await shown(`${fits}x`, 'another');
    expect(long).toHaveLength(3998);
    expect(long).toMatch(/^This is too long to show in full: the last 130 characters are missing\. .*\n\nThis has changed since you were asked: .*\n\nx+…$/);
  });
});
