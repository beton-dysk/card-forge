import { defineConfig } from 'vitest/config';
import { cardForge } from './src/vite/plugin.ts';

/** URL path of the embeddable bundle (docs/embed.md); stable, so other apps can import it. */
export const EMBED_FILE = 'embed/card-forge.js';

/** Output of the studio UI build (served by studio/server, never by the nginx of dist/). */
export const STUDIO_OUT_DIR = 'build/studio-ui';

// `vite build` (or `vite build --mode embed`) builds the embeddable ES module
// (src/embed/index.ts -> dist/embed/card-forge.js) with the fonts and art of the bundled
// library in dist/assets/; nginx serves dist/ next to the published library (docker/nginx.conf).
// There is no public gallery page any more: `/` redirects to the studio.
// `vite build --mode studio` builds the studio UI (studio/ui/index.html) for the /studio
// prefix into build/studio-ui/ (docs/studio.md); like the embed it bundles only the public library.
export default defineConfig(({ mode }) => ({
  plugins: [cardForge({ privateDir: process.env.CF_PRIVATE_DIR })],
  ...(mode === 'studio' ? { base: '/studio/' } : {}),
  build: {
    target: 'es2022',
    // Keep fonts and art as files (cacheable, and licenses stay attributable).
    assetsInlineLimit: 0,
    ...(mode === 'studio'
      ? {
          outDir: STUDIO_OUT_DIR,
          emptyOutDir: true,
          copyPublicDir: false,
          // No inline polyfill script: the studio page has a strict CSP (script-src 'self').
          modulePreload: { polyfill: false },
          rolldownOptions: { input: 'studio/ui/index.html' },
        }
      : {
          // Every other build (default, `--mode embed`) is the embeddable module.
          emptyOutDir: true,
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
        }),
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
}));
