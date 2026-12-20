/**
 * `npm run tracks-capture -- LINK --out DIR`: captures every track of a generator link for review,
 * as `<n>-<kind>-<code>.svg` plus a PNG of it at 300 DPI. The output is private (third-party art):
 * write it outside the repository.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Browser } from '@playwright/test';
import { parseGeneratorLink } from '../src/tracks/link.ts';
import { splitLink } from '../src/tracks/model.ts';
import { loadConfig } from '../studio/server/config.ts';
import { TRACK_WIDTH_MM, captureTrack, launchBrowser } from '../studio/server/track-capture.ts';

const USAGE = `Usage: npm run tracks-capture -- LINK --out DIR [--cache DIR]
  LINK     generator link (full URL, its hash or plain JSON)
  --cache  finished captures (default: <CF_STUDIO_DIR>/.track-cache)
TRACK_GENERATOR_URL selects the generator.`;

const PNG_DPI = 300;

async function writePng(browser: Browser, svg: string, file: string): Promise<void> {
  const page = await browser.newPage();
  try {
    const width = Math.round((TRACK_WIDTH_MM / 25.4) * PNG_DPI);
    const source = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    await page.setContent(`<body style="margin:0"><img style="display:block;width:${width}px" src="${source}"></body>`);
    await page.locator('img').screenshot({ path: file });
  } finally {
    await page.close();
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, cache: { type: 'string' } },
  });
  const [link] = positionals;
  if (!link || positionals.length !== 1 || !values.out) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const parts = splitLink(parseGeneratorLink(link));
  const out = resolve(values.out);
  const cacheDir = resolve(values.cache ?? join(loadConfig().studioDir, '.track-cache'));
  mkdirSync(out, { recursive: true });

  await launchBrowser(async (browser) => {
    for (const [i, part] of parts.entries()) {
      const kind = part.approach.length ? 'approach' : 'altitude';
      const code = (part.approach[0] ?? part.altitude[0]!).code.replace(/[^\p{L}\p{N}-]+/gu, '_');
      const stem = join(out, `${i + 1}-${kind}-${code || 'track'}`);
      const { svg, cached } = await captureTrack(part, { cacheDir, browser: (fn) => fn(browser) });
      writeFileSync(`${stem}.svg`, svg);
      await writePng(browser, svg, `${stem}.png`);
      console.log(`${stem}.svg, .png${cached ? ' (cached)' : ''}`);
    }
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
