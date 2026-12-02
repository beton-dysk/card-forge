/**
 * A library is the set of files the loader can see: templates/, decks/, icons/ and fonts/
 * from the repository (origin "public") and from the private directory CF_PRIVATE_DIR
 * (origin "private", development only). Paths are logical, posix and relative to the
 * library root, e.g. `templates/demo-equipment/template.yaml`. Private files win over
 * public files with the same path.
 */
import { CardForgeError } from './errors.ts';

export type Origin = 'public' | 'private';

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
    for (const f of files) {
      const path = normalizePath(f.path);
      const existing = this.files.get(path);
      if (existing && existing.origin === 'private' && f.origin === 'public') continue;
      this.files.set(path, { ...f, path });
    }
    this.fontFaces = fontFaces;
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
