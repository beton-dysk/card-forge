/**
 * The library bundled by the Vite plugin (see src/vite/plugin.ts), plus the runtime
 * published library: production builds fetch `/published/index.json` at startup and add
 * the published files (bundled public files win on path conflicts). The dev server does
 * not fetch it; it reads a local copy from CF_PUBLISHED_DIR instead, if set.
 */
import { files, fontFaces, includesPrivate } from 'virtual:cf-library';
import { Library, loadPublished } from './library.ts';

export const library = new Library(files, fontFaces);
export { includesPrivate };

/** Merges the published library into `library` in the background (never rejects). */
if (!import.meta.env.DEV) {
  void loadPublished(library, `${import.meta.env.BASE_URL}published/`).then(
    (r) => {
      if (r.warning) console.warn(r.warning);
    },
    (err: unknown) => {
      console.warn('published library unavailable', err);
    },
  );
}
