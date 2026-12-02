declare module 'virtual:cf-library' {
  import type { FontFaceSource, LibraryFile } from '../library.ts';
  /** Library files (templates/, decks/, icons/, fonts/); private ones only on the dev server. */
  export const files: LibraryFile[];
  /** Font faces needed by the templates (fonts/fonts.yaml). */
  export const fontFaces: FontFaceSource[];
  /** True when the dev server included files from CF_PRIVATE_DIR. */
  export const includesPrivate: boolean;
}
