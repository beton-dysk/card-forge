/**
 * End-to-end tests (npm run test:e2e): render the demo deck in Chromium through the export
 * page. Not part of `npm test`. Screenshot baselines are made in the Playwright Docker image
 * (scripts/export-docker.sh test:e2e), so run them there for stable pixels.
 */
import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.CF_E2E_PORT ?? 5199);
const BASE = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'out/e2e/test-results',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}-{platform}{ext}',
  timeout: 90_000,
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' },
  },
  use: {
    baseURL: BASE,
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `${BASE}/src/export/page.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
