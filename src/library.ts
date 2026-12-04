/**
 * A library is the set of files the loader can see: templates/, decks/, icons/ and fonts/
 * from three sources:
 *
 * - origin "public": the repository, bundled into the build,
 * - origin "published": a runtime folder on the server, fetched by the browser from
 *   `/published/` at startup (see loadPublished), or CF_PUBLISHED_DIR on the dev server,
 * - origin "private": the private directory CF_PRIVATE_DIR (dev server only).
 *
 * Paths are logical, posix and relative to the library root, e.g.
 * `templates/demo-equipment/template.yaml`. On a path conflict private files win over public
 * files, and public files win over published files.
 */
import { CardForgeError } from './errors.ts';

export type Origin = 'public' | 'published' | 'private';

/** Precedence on path conflicts: the higher rank wins. */
const RANK: Record<Origin, number> = { published: 0, public: 1, private: 2 };

export interface LibraryFile {
  path: string;
  origin: Origin;
  /** File contents for text files (YAML, SVG), eager or lazy. */
  text?: string | (() => Promise<string>);
  /** URL the browser can load the file from (images, fonts, SVG). */
  url?: string;
}

/** A font face that can be registered with the FontFace API. */
export interface FontFaceSource {
  family: string;
  weight: number;
  style: 'normal' | 'italic';
  url: string;
  unicodeRange?: string;
  /** Subset name for registry fonts (latin, latin-ext, ...). */
  subset?: string;
  /** npm package or file path the face comes from. */
  source: string;
  license?: string;
}

export class Library {
  private readonly files = new Map<string, LibraryFile>();
  readonly fontFaces: FontFaceSource[];

  constructor(files: Iterable<LibraryFile>, fontFaces: FontFaceSource[] = []) {
    this.add(files);
    this.fontFaces = fontFaces;
  }

  /**
   * Adds files (e.g. the published library once it is fetched). A file replaces an existing
   * one with the same path unless the existing one has a higher precedence
   * (private > public > published).
   */
  add(files: Iterable<LibraryFile>): void {
    for (const f of files) {
      const path = normalizePath(f.path);
      const existing = this.files.get(path);
      if (existing && RANK[existing.origin] > RANK[f.origin]) continue;
      this.files.set(path, { ...f, path });
    }
  }

  has(path: string): boolean {
    return this.files.has(normalizePath(path));
  }

  file(path: string): LibraryFile | undefined {
    return this.files.get(normalizePath(path));
  }

  paths(prefix = ''): string[] {
    const p = normalizePath(prefix);
    return [...this.files.keys()].filter((k) => k.startsWith(p)).sort();
  }

  origin(path: string): Origin | undefined {
    return this.file(path)?.origin;
  }

  async text(path: string): Promise<string> {
    const f = this.file(path);
    if (!f || f.text === undefined) throw new CardForgeError(path, [{ path: '', message: 'file not found' }]);
    return typeof f.text === 'string' ? f.text : f.text();
  }

  url(path: string): string {
    const f = this.file(path);
    if (!f) throw new CardForgeError(path, [{ path: '', message: 'file not found' }]);
    return f.url ?? `/${f.path}`;
  }

  /** Ids of all templates (directories with a template.yaml). */
  templateIds(origin?: Origin): string[] {
    return this.ids('templates/', 'template.yaml', origin);
  }

  /** Ids of all decks (directories with a deck.yaml). */
  deckIds(origin?: Origin): string[] {
    return this.ids('decks/', 'deck.yaml', origin);
  }

  /** Ids of all games (directories with a game.yaml). */
  gameIds(origin?: Origin): string[] {
    return this.ids('games/', 'game.yaml', origin);
  }

  private ids(prefix: string, file: string, origin?: Origin): string[] {
    const out: string[] = [];
    for (const [path, f] of this.files) {
      const m = path.startsWith(prefix) ? /^[^/]+\/([^/]+)\/([^/]+)$/.exec(path) : null;
      if (m && m[2] === file && (!origin || f.origin === origin)) out.push(m[1]!);
    }
    return out.sort();
  }
}

/** Normalises a logical path: forward slashes, no leading ./ or /, resolved `..` segments. */
export function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const seg of path.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/** Resolves `rel` against a directory; a leading `/` means the library root. */
export function joinPath(dir: string, rel: string): string {
  return normalizePath(rel.startsWith('/') ? rel : `${dir}/${rel}`);
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/* ------------------------------------------------------- published library */

/**
 * Top-level directories a library root may contribute. `games/` holds the studio's game
 * definitions (games/<id>/game.yaml); the loader itself does not read them.
 */
export const LIBRARY_DIRS = ['templates', 'decks', 'icons', 'fonts', 'games'] as const;

/** Files whose text the loader reads (the rest is only loaded by URL). */
export const TEXT_EXT = /\.(ya?ml|svg|txt|md)$/i;

/** One file of the published library index (`/published/index.json`). */
export interface PublishedIndexEntry {
  /** Logical path, e.g. decks/my-deck/deck.yaml. */
  path: string;
  size?: number;
  /** Modification time (seconds since the epoch); used to bust caches of changed files. */
  mtime?: number;
}

/**
 * Parses `/published/index.json`: `{ "files": [{ "path", "size", "mtime" }] }` (a bare array
 * of entries or path strings is accepted too). Entries outside the library directories,
 * hidden files and paths that escape the root are dropped; malformed input yields [].
 */
export function parsePublishedIndex(data: unknown): PublishedIndexEntry[] {
  const list = Array.isArray(data) ? data : data && typeof data === 'object' ? (data as { files?: unknown }).files : null;
  if (!Array.isArray(list)) return [];
  const out = new Map<string, PublishedIndexEntry>();
  for (const item of list) {
    const raw = typeof item === 'string' ? { path: item } : item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    if (!raw || typeof raw.path !== 'string') continue;
    if (raw.path.includes('\\')) continue;
    const segments = raw.path.split('/').filter((s) => s && s !== '.');
    if (segments.some((s) => s === '..' || s.startsWith('.'))) continue;
    if (!(LIBRARY_DIRS as readonly string[]).includes(segments[0]!) || segments.length < 2) continue;
    const path = segments.join('/');
    const entry: PublishedIndexEntry = { path };
    if (typeof raw.size === 'number' && Number.isFinite(raw.size)) entry.size = raw.size;
    if (typeof raw.mtime === 'number' && Number.isFinite(raw.mtime)) entry.mtime = raw.mtime;
    out.set(path, entry);
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'text'>>;

/** URL of a published file under `base` (e.g. `/published/`), with `?v=<mtime>` when known. */
export function publishedUrl(base: string, entry: PublishedIndexEntry): string {
  const url = `${base.replace(/\/?$/, '/')}${entry.path.split('/').map(encodeURIComponent).join('/')}`;
  return entry.mtime === undefined ? url : `${url}?v=${entry.mtime}`;
}

/**
 * Library files for the index entries: every file gets its URL; text files (YAML, SVG, ...)
 * get a lazy text loader that fetches the file once.
 */
export function publishedFiles(entries: readonly PublishedIndexEntry[], base: string, fetchFn: FetchLike = fetch): LibraryFile[] {
  return entries.map((entry) => {
    const url = publishedUrl(base, entry);
    const file: LibraryFile = { path: entry.path, origin: 'published', url };
    if (TEXT_EXT.test(entry.path)) {
      let cached: Promise<string> | null = null;
      file.text = () => {
        cached ??= fetchFn(url).then(async (res) => {
          if (!res.ok) throw new CardForgeError(entry.path, [{ path: '', message: `published file not available (HTTP ${res.status})` }]);
          return res.text();
        });
        cached.catch(() => (cached = null));
        return cached;
      };
    }
    return file;
  });
}

export interface PublishedLoadResult {
  /** Files added to the library (0 when there is no published library). */
  files: number;
  /** Why the index could not be used, if it exists but is broken; absent otherwise. */
  warning?: string;
}

/**
 * Fetches `<base>index.json` and adds the published files to `library`. A missing index
 * (404, network error, non-JSON answer such as an HTML fallback page) means there is no
 * published library: nothing is added and no error is raised.
 */
export async function loadPublished(library: Library, base = '/published/', fetchFn: FetchLike = fetch): Promise<PublishedLoadResult> {
  const root = base.replace(/\/?$/, '/');
  let text: string;
  try {
    const res = await fetchFn(`${root}index.json`, { cache: 'no-cache' });
    if (!res.ok) return { files: 0 };
    text = await res.text();
  } catch {
    return { files: 0 };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { files: 0 };
  }
  const list = Array.isArray(data) ? data : data && typeof data === 'object' ? (data as { files?: unknown }).files : null;
  if (!Array.isArray(list)) return { files: 0, warning: `${root}index.json: unexpected format` };
  const entries = parsePublishedIndex(list);
  library.add(publishedFiles(entries, root, fetchFn));
  return { files: entries.length };
}
