import { parseDocument } from 'yaml';
import type { z } from 'zod';
import { CardForgeError, zodProblems } from './errors.ts';

/** Parses YAML text; syntax errors become a CardForgeError with line and column. */
export function parseYaml(file: string, text: string): unknown {
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (doc.errors.length) {
    throw new CardForgeError(
      file,
      doc.errors.map((e) => {
        const pos = e.linePos?.[0];
        return { path: pos ? `line ${pos.line}:${pos.col}` : '', message: e.message.split('\n')[0]! };
      }),
    );
  }
  return doc.toJS() ?? {};
}

/** Parses and validates a YAML file with a zod schema; errors name the file and the field path. */
export function parseYamlWith<S extends z.ZodType>(file: string, text: string, schema: S): z.output<S> {
  const data = parseYaml(file, text);
  const result = schema.safeParse(data);
  if (!result.success) throw new CardForgeError(file, zodProblems(result.error));
  return result.data;
}
