import type { z } from 'zod';

export interface Problem {
  /** Dotted path inside the file, e.g. `layers[3].box`; empty for the whole file. */
  path: string;
  message: string;
}

/** A validation or loading error that points at a file and a field inside it. */
export class CardForgeError extends Error {
  readonly file: string;
  readonly problems: Problem[];

  constructor(file: string, problems: Problem[]) {
    super(formatProblems(file, problems));
    this.name = 'CardForgeError';
    this.file = file;
    this.problems = problems;
  }
}

export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`;
    else {
      const s = String(key);
      out += /^[A-Za-z_][\w-]*$/.test(s) ? (out ? `.${s}` : s) : `[${JSON.stringify(s)}]`;
    }
  }
  return out;
}

export function formatProblems(file: string, problems: Problem[]): string {
  if (problems.length === 1) {
    const p = problems[0]!;
    return `${file}: ${p.path ? `${p.path}: ` : ''}${p.message}`;
  }
  const lines = problems.map((p) => `  - ${p.path ? `${p.path}: ` : ''}${p.message}`);
  return `${file}: ${problems.length} problems\n${lines.join('\n')}`;
}

export function zodProblems(error: z.ZodError): Problem[] {
  return error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message }));
}
