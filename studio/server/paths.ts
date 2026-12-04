/**
 * Path guard of the studio workspace: every path from a request goes through checkPath
 * (syntax, top-level directory, extension) and resolvePath (no symlinks on the way).
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

/** An HTTP error with a Polish message for the UI. */
export class StudioError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 500 | 503;
  readonly details: string[];
  constructor(status: StudioError['status'], message: string, details: string[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Top-level directories of the workspace. `games/` holds game definitions; `uploads/` holds reference pictures, never published. */
export const WORKSPACE_DIRS = ['templates', 'decks', 'icons', 'games', 'uploads'] as const;
export type WorkspaceDir = (typeof WORKSPACE_DIRS)[number];

/** Workspace directories that form a card library (listed in index.json). */
export const LIBRARY_WORKSPACE_DIRS = ['templates', 'decks', 'icons', 'games'] as const;

export type FileKind = 'text' | 'image' | 'font';

const EXTENSIONS: Record<string, FileKind> = {
  '.yaml': 'text',
  '.yml': 'text',
  '.svg': 'text',
  '.txt': 'text',
  '.md': 'text',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.avif': 'image',
  '.gif': 'image',
  '.woff2': 'font',
};

/** Extensions allowed in uploads/ (pictures only). */
const UPLOAD_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg']);

/** One path segment: letters (any script), digits, `_`, `-`, `.`, space and parentheses; not hidden. */
const SEGMENT = /^[\p{L}\p{N}_(][\p{L}\p{N}_ .()-]*$/u;

const MAX_PATH = 400;
const MAX_SEGMENT = 120;

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

export function fileKind(path: string): FileKind | undefined {
  return EXTENSIONS[extensionOf(path)];
}

export interface CheckedPath {
  /** Normalised relative path, e.g. decks/my-deck/deck.yaml. */
  path: string;
  segments: string[];
  /** Top-level directory (a WorkspaceDir unless other `tops` were allowed). */
  top: string;
  kind: FileKind;
}

/**
 * Validates a relative workspace file path: no absolute paths, no `..`, `.` or empty
 * segments, no hidden names, no backslashes or control characters, a known top-level
 * directory (`tops`, default the workspace directories) and an allowed extension. Throws
 * StudioError (400/415).
 */
export function checkPath(raw: string, tops: readonly string[] = WORKSPACE_DIRS): CheckedPath {
  if (typeof raw !== 'string' || !raw) throw new StudioError(400, 'Brak ścieżki pliku.');
  if (raw.length > MAX_PATH) throw new StudioError(400, 'Ścieżka jest za długa.');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new StudioError(400, 'Ścieżka musi być względna.');
  if (raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) throw new StudioError(400, 'Niedozwolone znaki w ścieżce.');
  const segments = raw.split('/');
  for (const s of segments) {
    if (s === '..' || s === '.') throw new StudioError(400, 'Ścieżka nie może wychodzić poza przestrzeń roboczą.');
    if (!s) throw new StudioError(400, 'Pusta część ścieżki.');
    if (s.startsWith('.')) throw new StudioError(400, 'Ukryte pliki są niedozwolone.');
    if (s.length > MAX_SEGMENT || !SEGMENT.test(s) || s.endsWith(' ') || s.endsWith('.')) {
      throw new StudioError(400, `Niedozwolona nazwa: „${s}”.`);
    }
  }
  const top = segments[0]!;
  if (!tops.includes(top) || segments.length < 2) {
    throw new StudioError(400, `Plik musi leżeć w jednym z katalogów: ${tops.join(', ')}.`);
  }
  const ext = extensionOf(raw);
  const kind = EXTENSIONS[ext];
  if (!kind) throw new StudioError(415, `Niedozwolone rozszerzenie pliku${ext ? ` „${ext}”` : ''}.`);
  if (top === 'uploads' && !UPLOAD_EXTENSIONS.has(ext)) throw new StudioError(415, 'W uploads/ wolno trzymać tylko obrazy.');
  return { path: segments.join('/'), segments, top, kind };
}

/** Validates a workspace directory path (for listings and uploads); same rules, no extension. */
export function checkDir(raw: string): string {
  const dir = typeof raw === 'string' ? raw.replace(/\/+$/, '') : '';
  if (!dir) throw new StudioError(400, 'Brak katalogu.');
  // Reuse the file rules with a dummy picture name.
  checkPath(`${dir}/x.png`);
  return dir;
}

/** Size limit of a file, bytes. */
export function sizeLimit(kind: FileKind, limits: { maxTextBytes: number; maxUploadBytes: number }): number {
  return kind === 'text' ? limits.maxTextBytes : limits.maxUploadBytes;
}

export interface ResolveOptions {
  /** The file may be missing (writes); its missing parent directories are created by the caller. */
  allowMissing?: boolean;
}

/**
 * The absolute path of a checked path below `root`. Walks every component with lstat:
 * a symlink anywhere on the way (or a file where a directory is expected) is refused, so a
 * link planted in the workspace cannot point outside it. Throws 404 for a missing file
 * unless `allowMissing`.
 */
export async function resolvePath(root: string, checked: CheckedPath, opts: ResolveOptions = {}): Promise<{ abs: string; exists: boolean }> {
  let current = root;
  for (let i = 0; i < checked.segments.length; i++) {
    current = join(current, checked.segments[i]!);
    const last = i === checked.segments.length - 1;
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (opts.allowMissing) return { abs: join(root, ...checked.segments), exists: false };
      throw new StudioError(404, 'Nie ma takiego pliku.');
    }
    if (info.isSymbolicLink()) throw new StudioError(403, 'Dowiązania symboliczne są niedozwolone.');
    if (!last && !info.isDirectory()) throw new StudioError(400, 'Ścieżka prowadzi przez plik, a nie katalog.');
    if (last && !info.isFile()) throw new StudioError(400, 'To nie jest zwykły plik.');
  }
  return { abs: current, exists: true };
}
