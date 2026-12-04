/**
 * OpenAI strict structured output rules (`text.format = json_schema`, `strict: true`), checked
 * locally before a request is sent, so a bad schema fails here instead of costing a request
 * (OpenAI answers 400 "Invalid schema for response_format ..." and the fallback model fails the
 * same way):
 *
 * - the root is an object (not anyOf);
 * - every object has `additionalProperties: false` and `required` listing every key of
 *   `properties` (optional fields are nullable instead: `type: ["string", "null"]`);
 * - only the keywords strict mode supports (STRICT_KEYWORDS);
 * - at most MAX_DEPTH levels of nested objects.
 */
import { ProviderError, type JsonSchema } from '../types.ts';

/** Keywords OpenAI strict mode accepts in a schema. */
export const STRICT_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'description',
  'title',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'anyOf',
  '$ref',
  '$defs',
  'definitions',
  // strings
  'pattern',
  'format',
  // numbers
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  // arrays
  'minItems',
  'maxItems',
]);

/** Most nesting levels of objects strict mode allows. */
export const MAX_DEPTH = 10;

/** Problems of a schema under the strict rules, each as `<path>: <problem>`; empty when it passes. */
export function strictSchemaProblems(schema: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const types = (node: Record<string, unknown>) => (Array.isArray(node.type) ? node.type : node.type === undefined ? [] : [node.type]);
  if (!types(schema).includes('object') || schema.anyOf) problems.push('(root): must be an object schema, not anyOf');

  const walk = (node: unknown, path: string, depth: number) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      problems.push(`${path}: must be a schema object`);
      return;
    }
    const n = node as Record<string, unknown>;
    for (const key of Object.keys(n)) if (!STRICT_KEYWORDS.has(key)) problems.push(`${path}: keyword "${key}" is not supported in strict mode`);

    const isObject = types(n).includes('object') || n.properties !== undefined;
    if (isObject) {
      if (depth > MAX_DEPTH) problems.push(`${path}: objects nested deeper than ${MAX_DEPTH} levels`);
      if (n.additionalProperties !== false) problems.push(`${path}: additionalProperties must be false`);
      const props = n.properties && typeof n.properties === 'object' ? (n.properties as Record<string, unknown>) : {};
      const keys = Object.keys(props);
      const required = Array.isArray(n.required) ? (n.required as unknown[]) : undefined;
      if (!required) problems.push(`${path}: required must be an array of every property key`);
      else {
        const missing = keys.filter((k) => !required.includes(k));
        const extra = required.filter((k) => typeof k !== 'string' || !keys.includes(k));
        if (missing.length) problems.push(`${path}: required misses ${missing.map((k) => `'${k}'`).join(', ')}`);
        if (extra.length) problems.push(`${path}: required lists unknown ${extra.map((k) => `'${String(k)}'`).join(', ')}`);
      }
      for (const k of keys) walk(props[k], `${path}.properties.${k}`, depth + 1);
    }
    if (n.items !== undefined) walk(n.items, `${path}.items`, depth);
    if (n.anyOf !== undefined) {
      if (!Array.isArray(n.anyOf)) problems.push(`${path}: anyOf must be an array`);
      else n.anyOf.forEach((s, i) => walk(s, `${path}.anyOf[${i}]`, depth));
    }
    for (const defs of ['$defs', 'definitions'] as const) {
      if (n[defs] === undefined) continue;
      for (const [k, s] of Object.entries(n[defs] as Record<string, unknown>)) walk(s, `${path}.${defs}.${k}`, 1);
    }
  };
  walk(schema, '(root)', 1);
  return problems;
}

/**
 * Throws a permanent ProviderError (every problem, by path) when the schema breaks OpenAI's
 * strict rules: the runtime then skips a fallback on the same provider.
 */
export function assertStrictSchema(schema: JsonSchema, provider = 'openai'): void {
  const problems = strictSchemaProblems(schema.schema);
  if (problems.length) throw new ProviderError(provider, `schema "${schema.name}" is not valid for OpenAI strict mode: ${problems.join('; ')}`, { permanent: true });
}
