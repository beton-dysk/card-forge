/**
 * The library the studio UI sees: the bundled (repository) files, the published library
 * (`/studio/published/`) and the workspace (`/studio/files/`), both loaded like the gallery
 * loads `/published/` (loadPublished). Bundled files win on path conflicts, then the
 * workspace, then what is already published.
 *
 * Built fresh for every view, so saved files are always current.
 */
import { files, fontFaces } from 'virtual:cf-library';
import { Library, parsePublishedIndex, publishedFiles, type LibraryFile } from '../../src/library.ts';
import { BASE } from './api.ts';

export const STUDIO_BASE = `${BASE}/files/`;
export const PUBLISHED_BASE = `${BASE}/published/`;

export type Source = 'public' | 'published' | 'studio';

export interface StudioLibrary {
  library: Library;
  /** Paths that come from the workspace. */
  studio: Set<string>;
  /** Paths that exist in the published library. */
  published: Set<string>;
  /** Where a template or deck id comes from (the one the loader uses). */
  sourceOf(kind: 'templates' | 'decks', id: string): Source | undefined;
  /** Adds a workspace file uploaded after the library was built. */
  addStudioFile(path: string): void;
}

async function fetchIndex(base: string): Promise<LibraryFile[]> {
  try {
    const res = await fetch(`${base}index.json`, { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return [];
    // Cache-busting: every load gets fresh text, even for files changed within the same second.
    const bust = Date.now();
    return publishedFiles(parsePublishedIndex(await res.json()), base).map((f) => ({ ...f, url: `${f.url}${f.url!.includes('?') ? '&' : '?'}t=${bust}` }));
  } catch {
    return [];
  }
}

export async function loadStudioLibrary(): Promise<StudioLibrary> {
  const [published, studio] = await Promise.all([fetchIndex(PUBLISHED_BASE), fetchIndex(STUDIO_BASE)]);
  const library = new Library(files, fontFaces);
  library.add(published);
  library.add(studio);
  const studioPaths = new Set(studio.map((f) => f.path));
  const publishedPaths = new Set(published.map((f) => f.path));
  return {
    library,
    studio: studioPaths,
    published: publishedPaths,
    sourceOf(kind, id) {
      const path = `${kind}/${id}/${kind === 'templates' ? 'template' : 'deck'}.yaml`;
      const origin = library.origin(path);
      if (!origin) return undefined;
      if (origin === 'public' || origin === 'private') return 'public';
      return studioPaths.has(path) ? 'studio' : 'published';
    },
    addStudioFile(path) {
      studioPaths.add(path);
      library.add(publishedFiles([{ path, mtime: Date.now() }], STUDIO_BASE));
    },
  };
}
