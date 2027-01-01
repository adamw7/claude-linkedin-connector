import { z } from 'zod';

interface Advice {
  text: string;
  applies: (value: never) => boolean;
}

const ADVICE = new WeakMap<z.ZodType, Advice>();

/** Whether a field of a result says anything: one that is left out, false or an empty list doesn't. */
const saysAnything = (value: unknown): boolean => value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0);

/**
 * Has Claude told what to do about a field of a result, when the result has it, or when `applies` says so. A description wouldn't do: some
 * apps, such as Claude Code, give Claude only the result itself, neither its schema nor the text that comes with it. Goes around the
 * finished schema, as describing that or making it optional makes another one.
 */
export function advise<Schema extends z.ZodType>(schema: Schema, text: string, applies: (value: z.output<Schema>) => boolean = saysAnything): Schema {
  ADVICE.set(schema, { text, applies });
  return schema;
}

/** The parts of a schema that advice can be in, by the name of the field each belongs to, which is `name` for those without one of their own. */
function partsOf(schema: z.ZodType, name: string): Array<[name: string, part: z.ZodType]> {
  if (schema instanceof z.ZodOptional) return [[name, schema.unwrap() as z.ZodType]];
  if (schema instanceof z.ZodArray) return [[name, schema.element as z.ZodType]];
  return schema instanceof z.ZodObject ? Object.entries(schema.shape as z.ZodRawShape) as Array<[string, z.ZodType]> : [];
}

const hasAdvice = (schema: z.ZodType): boolean => ADVICE.has(schema) || partsOf(schema, '').some(([, part]) => hasAdvice(part));

/** What to do about some of the fields, by their names. Not described, as each tool that has it would repeat that in every conversation. */
const notes = z.record(z.string(), z.string()).optional();

/** The schema of a result, with `notes` if there is advice on any of it. */
export const withAdvice = <Out extends z.ZodObject>(schema: Out): z.ZodObject => (hasAdvice(schema) ? z.object({ notes, ...schema.shape }) : schema);

function collect(schema: z.ZodType, value: unknown, name: string, found: Record<string, string>): void {
  const advice = ADVICE.get(schema);
  if (advice?.applies(value as never)) found[name] = advice.text;
  if (value === undefined) return;
  for (const [key, part] of partsOf(schema, name)) {
    if (schema instanceof z.ZodArray) for (const item of value as unknown[]) collect(part, item, key, found);
    else collect(part, schema instanceof z.ZodObject ? (value as Record<string, unknown>)[key] : value, key, found);
  }
}

/** A result with the advice on what is in it, by field. First, as an app may cut off the end of a long one. */
export function noted(schema: z.ZodObject, result: Record<string, unknown>): Record<string, unknown> {
  const found: Record<string, string> = {};
  collect(schema, result, '', found);
  return Object.keys(found).length > 0 ? { notes: found, ...result } : result;
}
