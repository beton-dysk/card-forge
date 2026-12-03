/**
 * URL resolution for the embeddable bundle. The bundle runs on another origin (the host
 * page), so every URL of the card-forge library (fonts, template images, deck art, the
 * published library) must be absolute and point at the card-forge site, never at the host.
 */
import type { FontFaceSource, LibraryFile } from '../library.ts';

/**
 * The card-forge site root (with a trailing slash) for a module served at
 * `<root>embed/card-forge.js`: `base` when given (resolved against the module URL, so
 * `"/"` or `"https://card-forge.example"` both work), else the parent of the module's folder.
 */
export function siteRoot(moduleUrl: string, base?: string | URL): string {
  const url = base === undefined || base === '' ? new URL('../', moduleUrl) : new URL(String(base), moduleUrl);
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

/** Root of the runtime published library under a site root. */
export function publishedRoot(root: string): string {
  return new URL('published/', root).href;
}

/** `url` made absolute against `root`; absolute URLs (https:, data:, blob:, ...) are kept. */
export function absoluteUrl(url: string, root: string): string {
  return new URL(url, root).href;
}

/** Library files with their URLs made absolute against `root` (the files are copied). */
export function absoluteFiles(files: readonly LibraryFile[], root: string): LibraryFile[] {
  return files.map((f) => (f.url === undefined ? { ...f } : { ...f, url: absoluteUrl(f.url, root) }));
}

/** Font faces with their URLs made absolute against `root` (the faces are copied). */
export function absoluteFaces(faces: readonly FontFaceSource[], root: string): FontFaceSource[] {
  return faces.map((f) => ({ ...f, url: absoluteUrl(f.url, root) }));
}
