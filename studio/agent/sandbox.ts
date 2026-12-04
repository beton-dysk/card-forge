/**
 * The template agent's sandbox: a directory of one job with the files the agent may see, and
 * the file tools it gets (read_file, write_file, list_files). Every path is checked here, not
 * by the model:
 *
 * - relative, `/`-separated, no `.`/`..`, no hidden or empty segments, no backslashes or
 *   control characters, and never through a symbolic link;
 * - reads: anywhere in the sandbox (text up to MAX_READ bytes; pictures come back as images);
 * - writes: only under the `writable` prefixes (e.g. `templates/<id>/`, `decks/<id>-sample/`),
 *   only text formats (YAML, SVG, TXT), at most MAX_WRITE bytes each and MAX_FILES files.
 *
 * Text in the files or pictures is data for the model; nothing it says widens these rules.
 */
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentTool, AgentToolOutput } from '../server/pipeline/types.ts';

export const MAX_READ = 200 * 1024;
export const MAX_WRITE = 256 * 1024;
export const MAX_FILES = 40;
const MAX_LIST = 400;
const WRITE_EXTENSIONS = new Set(['.yaml', '.yml', '.svg', '.txt']);
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export class SandboxError extends Error {}

const extOf = (path: string) => {
  const i = path.lastIndexOf('.');
  return i > path.lastIndexOf('/') ? path.slice(i).toLowerCase() : '';
};

/** Normalises and checks a sandbox path; throws SandboxError. */
export function checkSandboxPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new SandboxError('path is required');
  const path = raw.trim().replace(/^\.\//, '');
  if (path.length > 300) throw new SandboxError('path is too long');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw new SandboxError(`${path}: paths are relative to the sandbox`);
  if (path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) throw new SandboxError(`${path}: invalid characters`);
  for (const s of path.split('/')) {
    if (s === '..' || s === '.') throw new SandboxError(`${path}: must stay inside the sandbox`);
    if (!s) throw new SandboxError(`${path}: empty path segment`);
    if (s.startsWith('.')) throw new SandboxError(`${path}: hidden files are not allowed`);
    if (!SEGMENT.test(s)) throw new SandboxError(`${path}: invalid name "${s}" (letters, digits, . _ -)`);
  }
  return path;
}

export interface SandboxOptions {
  root: string;
  /** Path prefixes (ending with /) the agent may write under. */
  writable: string[];
}

export class Sandbox {
  readonly root: string;
  readonly writable: string[];
  /** Paths the agent wrote. */
  readonly written = new Set<string>();

  constructor(opts: SandboxOptions) {
    this.root = opts.root;
    this.writable = opts.writable;
  }

  /** Absolute path of a checked sandbox path; refuses symbolic links on the way. */
  private async resolve(path: string, forWrite: boolean): Promise<string> {
    const segments = path.split('/');
    let current = this.root;
    for (const [i, s] of segments.entries()) {
      current = join(current, s);
      let info;
      try {
        info = await lstat(current);
      } catch {
        if (forWrite) return join(this.root, path);
        throw new SandboxError(`${path}: no such file`);
      }
      if (info.isSymbolicLink()) throw new SandboxError(`${path}: links are not allowed`);
      if (i < segments.length - 1 && !info.isDirectory()) throw new SandboxError(`${path}: not a directory`);
    }
    return current;
  }

  canWrite(path: string): boolean {
    return this.writable.some((p) => path.startsWith(p));
  }

  async read(raw: unknown): Promise<AgentToolOutput> {
    const path = checkSandboxPath(raw);
    const file = await this.resolve(path, false);
    const info = await lstat(file);
    if (info.isDirectory()) throw new SandboxError(`${path} is a directory; use list_files`);
    const image = IMAGE_TYPES[extOf(path)];
    if (image) {
      if (info.size > 8 * 1024 * 1024) throw new SandboxError(`${path}: picture too large`);
      return { text: `${path} (picture)`, images: [{ data: await readFile(file), mediaType: image }] };
    }
    if (info.size > MAX_READ) throw new SandboxError(`${path}: file too large (${info.size} bytes)`);
    return { text: await readFile(file, 'utf8') };
  }

  async write(raw: unknown, content: unknown): Promise<AgentToolOutput> {
    const path = checkSandboxPath(raw);
    if (typeof content !== 'string') throw new SandboxError('content must be a string');
    if (!this.canWrite(path)) throw new SandboxError(`${path}: you may only write under ${this.writable.join(', ')}`);
    if (!WRITE_EXTENSIONS.has(extOf(path))) throw new SandboxError(`${path}: only ${[...WRITE_EXTENSIONS].join(', ')} files may be written`);
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_WRITE) throw new SandboxError(`${path}: too large (${bytes} bytes, limit ${MAX_WRITE})`);
    if (!this.written.has(path) && this.written.size >= MAX_FILES) throw new SandboxError(`at most ${MAX_FILES} files may be written`);
    const file = await this.resolve(path, true);
    // Only this class writes into the sandbox, so the checked path stays free of links.
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    this.written.add(path);
    return { text: `wrote ${path} (${bytes} bytes)` };
  }

  async list(raw: unknown): Promise<AgentToolOutput> {
    const dir = raw === undefined || raw === '' || raw === '.' ? '' : checkSandboxPath(raw);
    const start = dir ? await this.resolve(dir, false) : this.root;
    const out: string[] = [];
    const walk = async (abs: string, rel: string): Promise<void> => {
      let names: string[];
      try {
        names = (await readdir(abs)).sort();
      } catch {
        throw new SandboxError(`${rel || '.'}: not a directory`);
      }
      for (const name of names) {
        if (name.startsWith('.') || out.length >= MAX_LIST) continue;
        const childRel = rel ? `${rel}/${name}` : name;
        const info = await lstat(join(abs, name));
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) await walk(join(abs, name), childRel);
        else if (info.isFile()) out.push(`${childRel} (${info.size} bytes)${this.canWrite(childRel) ? '' : ' [read-only]'}`);
      }
    };
    await walk(start, dir);
    return { text: out.length ? out.join('\n') : '(no files)' };
  }

  /** The file tools for an agent. */
  tools(): AgentTool[] {
    return [
      {
        name: 'list_files',
        description: 'List the files of the sandbox (or of one directory in it), with sizes. Read-only files are marked.',
        parameters: { type: 'object', properties: { dir: { type: 'string', description: 'directory relative to the sandbox; empty for all' } }, additionalProperties: false },
        run: (args) => this.list(args.dir),
      },
      {
        name: 'read_file',
        description: 'Read a file of the sandbox. Text files return their content; pictures (PNG, JPG, WebP) are returned as an image you can look at.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        run: (args) => this.read(args.path),
      },
      {
        name: 'write_file',
        description: `Create or replace a text file (YAML, SVG, TXT) with the full content. Allowed only under: ${this.writable.join(', ')}.`,
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string', description: 'the complete new file content' } },
          required: ['path', 'content'],
          additionalProperties: false,
        },
        run: (args) => this.write(args.path, args.content),
      },
    ];
  }
}
