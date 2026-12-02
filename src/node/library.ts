/** Builds a Library from the file system (tests, scripts, exporters). Node only. */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Library, type LibraryFile, type Origin, type FontFaceSource } from '../library.ts';
import { registryFaces } from './fonts.ts';

/** Top-level directories a library root may contribute. */
export const LIBRARY_DIRS = ['templates', 'decks', 'icons', 'fonts'] as const;

const TEXT_EXT = /\.(ya?ml|svg|txt|md)$/i;

export interface ScannedFile {
  /** Logical path, e.g. templates/demo-equipment/template.yaml. */
  path: string;
  /** Absolute path on disk. */
  file: string;
  origin: Origin;
  text: boolean;
}

/** The private library directory: $CF_PRIVATE_DIR or ./private. */
export function privateDir(root: string, env: Record<string, string | undefined> = process.env): string {
  return resolve(root, env.CF_PRIVATE_DIR || 'private');
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
}

/** Lists library files under `base` (templates/, decks/, icons/, fonts/). */
export function scanLibrary(base: string, origin: Origin): ScannedFile[] {
  const files: ScannedFile[] = [];
  for (const top of LIBRARY_DIRS) {
    const dir = join(base, top);
    if (!existsSync(dir)) continue;
    const found: string[] = [];
    walk(dir, found);
    for (const file of found) {
      files.push({ path: relative(base, file).split(sep).join('/'), file, origin, text: TEXT_EXT.test(file) });
    }
  }
  return files;
}

export interface NodeLibraryOptions {
  root: string;
  /** Include the private library (default: false). */
  includePrivate?: boolean;
  privateDir?: string;
}

export function createNodeLibrary(opts: NodeLibraryOptions): Library {
  const root = resolve(opts.root);
  const scanned = scanLibrary(root, 'public');
  if (opts.includePrivate) {
    const priv = opts.privateDir ? resolve(root, opts.privateDir) : privateDir(root);
    if (existsSync(priv)) scanned.push(...scanLibrary(priv, 'private'));
  }
  const files: LibraryFile[] = scanned.map((f) => ({
    path: f.path,
    origin: f.origin,
    url: pathToFileURL(f.file).href,
    text: f.text ? () => readFile(f.file, 'utf8') : undefined,
  }));
  const faces: FontFaceSource[] = registryFaces(root).map((f) => ({
    family: f.family,
    weight: f.weight,
    style: f.style,
    unicodeRange: f.unicodeRange,
    subset: f.subset,
    url: pathToFileURL(f.file).href,
    source: f.package,
    license: f.license,
  }));
  return new Library(files, faces);
}
