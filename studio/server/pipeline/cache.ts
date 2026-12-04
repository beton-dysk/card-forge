/**
 * Stage cache: a provider answer stored under sha256(stage, provider, model, params,
 * prompt, input file hashes) in $CF_STUDIO_DIR/.cache/<key>.json. A hit costs nothing and is
 * shown as cached; only answers that passed the stage's validation are stored.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const CACHE_DIR = '.cache';

export interface CacheKeyParts {
  stage: string;
  provider: string;
  model: string;
  /** Effort, schema and other settings that change the answer. */
  params: unknown;
  /** System prompt and messages. */
  prompt: unknown;
  /** sha256 of every input file, in order. */
  inputs: string[];
}

/** JSON with sorted object keys, so equal values give equal keys. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function cacheKey(parts: CacheKeyParts): string {
  return createHash('sha256').update(stableStringify(parts)).digest('hex');
}

export async function fileHash(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

export class StageCache {
  readonly dir: string;

  constructor(studioDir: string) {
    this.dir = join(studioDir, CACHE_DIR);
  }

  private file(key: string): string {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('bad cache key');
    return join(this.dir, `${key}.json`);
  }

  async get<T>(key: string): Promise<T | undefined> {
    try {
      return (JSON.parse(await readFile(this.file(key), 'utf8')) as { value: T }).value;
    } catch {
      return undefined;
    }
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = this.file(key);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify({ storedAt: new Date().toISOString(), value }));
    await rename(tmp, file);
  }
}
