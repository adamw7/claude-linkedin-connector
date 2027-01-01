import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';

type JsonSchema = Record<string, unknown>;

/** What a part of a schema says that nobody goes by: Claude reads those of all tools' arguments in every conversation, and in some apps those of results. */
function isIdle(key: string, value: unknown, part: JsonSchema, io: 'input' | 'output'): boolean {
  // The version of JSON Schema: MCP names the same one for schemas that don't say.
  if (key === '$schema') return true;
  // How to write a date, in 200 characters. `format` says so too, and a date that is wrong is refused in words.
  if (key === 'pattern') return part.format === 'date';
  // That a whole number can't be larger than JavaScript's largest.
  if (key === 'maximum') return value === Number.MAX_SAFE_INTEGER;
  // That names are text, as all are in JSON, and that there may be anything, as wherever a schema says nothing.
  if (key === 'propertyNames') return isDeepStrictEqual(value, { type: 'string' });
  if (key === 'additionalProperties' && isDeepStrictEqual(value, {})) return true;
  // That there is nothing else in a result. In the arguments, it keeps Claude from making some up.
  return key === 'additionalProperties' && value === false && io === 'output';
}

function shortened(schema: unknown, io: 'input' | 'output'): unknown {
  if (Array.isArray(schema)) return schema.map((part) => shortened(part, io));
  if (typeof schema !== 'object' || schema === null) return schema;
  const part = schema as JsonSchema;
  return Object.fromEntries(Object.entries(part).flatMap(([key, value]) => (isIdle(key, value, part, io) ? [] : [[key, shortened(value, io)]])));
}

/**
 * What clients are told of the tools' schemas, by the tool and which of its schemas it is. A remote server makes the tools anew for
 * each request, and working this out takes as long as all the rest of that. To share only between servers that have the same tools.
 */
export type ToolSchemas = Map<string, JsonSchema>;

/** `schema` as it is, but shorter when a client is told of it; that is only worked out if `known` doesn't have it under `name`. */
export function brief<Schema extends z.ZodType>(schema: Schema, name: string, known: ToolSchemas = new Map()): Schema {
  const standard = schema['~standard'];
  const shorter = (io: 'input' | 'output'): (typeof standard.jsonSchema)[typeof io] => (options) => {
    const key = `${name} ${io} ${options.target}`;
    const json = known.get(key) ?? (shortened(standard.jsonSchema[io](options), io) as JsonSchema);
    known.set(key, json);
    return json;
  };
  const jsonSchema: typeof standard.jsonSchema = { input: shorter('input'), output: shorter('output') };
  return Object.create(schema, { '~standard': { value: { ...standard, jsonSchema } } }) as Schema;
}
