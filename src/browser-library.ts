/** The library bundled by the Vite plugin (see src/vite/plugin.ts). */
import { files, fontFaces, includesPrivate } from 'virtual:cf-library';
import { Library } from './library.ts';

export const library = new Library(files, fontFaces);
export { includesPrivate };
