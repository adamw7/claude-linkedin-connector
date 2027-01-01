import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { brief, type ToolSchemas } from '../src/mcp/tool-schema.js';

const OPTIONS = { target: 'draft-2020-12' } as const;
const told = (schema: z.ZodType) => schema['~standard'].jsonSchema;

describe('brief', () => {
  const schema = () => z.strictObject({ day: z.iso.date() });
  const day = { type: 'string', format: 'date' };

  it('tells clients less of a schema, which still checks as much', () => {
    const shorter = brief(schema(), 'a tool');
    expect(told(shorter).input(OPTIONS)).toEqual({ type: 'object', properties: { day }, required: ['day'], additionalProperties: false });
    expect(told(shorter).output(OPTIONS)).toEqual({ type: 'object', properties: { day }, required: ['day'] });
    expect(shorter.safeParse({ day: '2026-12-31' }).success).toBe(true);
    expect(shorter.safeParse({ day: 'tomorrow' }).success).toBe(false);
  });

  it('works out what to tell of a tool once for all servers that share what is known', () => {
    const known: ToolSchemas = new Map();
    const first = told(brief(schema(), 'a tool', known));
    const [input, output] = [first.input(OPTIONS), first.output(OPTIONS)];
    const second = told(brief(schema(), 'a tool', known));
    expect(second.input(OPTIONS)).toBe(input);
    expect(second.output(OPTIONS)).toBe(output);
    expect(told(brief(schema(), 'a tool')).input(OPTIONS)).not.toBe(input);
  });

  it('keeps tools and versions of JSON Schema apart', () => {
    const known: ToolSchemas = new Map();
    const input = told(brief(schema(), 'a tool', known)).input(OPTIONS);
    expect(told(brief(z.object({ name: z.string() }), 'another', known)).input(OPTIONS)).toMatchObject({ properties: { name: { type: 'string' } } });
    expect(told(brief(schema(), 'a tool', known)).input({ target: 'draft-07' })).not.toBe(input);
  });
});
