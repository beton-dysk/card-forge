import { defineConfig } from 'vitest/config';
import { cardForge } from './src/vite/plugin.ts';

export default defineConfig({
  plugins: [cardForge({ privateDir: process.env.CF_PRIVATE_DIR })],
  build: {
    target: 'es2022',
    // Keep fonts and art as files (cacheable, and licenses stay attributable).
    assetsInlineLimit: 0,
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
