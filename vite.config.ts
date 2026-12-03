import { defineConfig } from 'vitest/config';
import { cardForge } from './src/vite/plugin.ts';

/** URL path of the embeddable bundle (docs/embed.md); stable, so other apps can import it. */
export const EMBED_FILE = 'embed/card-forge.js';

// `vite build` builds the gallery (index.html); `vite build --mode embed` adds the
// embeddable ES module to the same dist/ (src/embed/index.ts -> dist/embed/card-forge.js).
// The embed build shares assets/ with the gallery (same content hashes) and never empties dist/.
export default defineConfig(({ mode }) => ({
  plugins: [cardForge({ privateDir: process.env.CF_PRIVATE_DIR })],
  build: {
    target: 'es2022',
    // Keep fonts and art as files (cacheable, and licenses stay attributable).
    assetsInlineLimit: 0,
    ...(mode === 'embed'
      ? {
          emptyOutDir: false,
          copyPublicDir: false,
          modulePreload: false,
          rolldownOptions: {
            input: { 'card-forge': 'src/embed/index.ts' },
            // Keep the exports of the entry: it is a module other apps import.
            preserveEntrySignatures: 'strict' as const,
            output: {
              entryFileNames: EMBED_FILE,
              chunkFileNames: 'embed/[name]-[hash].js',
              // One file: the host page imports a single URL.
              codeSplitting: false,
            },
          },
        }
      : {}),
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
}));
