/**
 * The embeddable module end to end: the built dist/ (`vite build --mode embed`) served on a
 * card-forge origin with a published library, imported by a page on another origin (as
 * boardgame-studio does), renders a card of a published deck in Chromium.
 *
 * No server: page.route answers both origins (dist/ and the published fixture with the
 * CORS headers of docker/nginx.conf). Fixtures only; the published deck is original.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = join(ROOT, 'dist');
const CF = 'http://card-forge.e2e.test';
const HOST = 'http://host.e2e.test';

const PUBLISHED: Record<string, string> = {
  'decks/e2e-pub/deck.yaml': `name: Opublikowana talia e2e
template: demo-equipment
lang: pl
cards:
  - id: latarnia
    name: Latarnia sygnałowa
    type: Wyposażenie
    kind: gear
    text: Odkryj jedną kartę.
`,
};

const TYPES: Record<string, string> = { '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.yaml': 'text/plain', '.txt': 'text/plain' };
const CORS = { 'Access-Control-Allow-Origin': '*' };

const HOST_PAGE = `<!doctype html>
<html lang="pl"><meta charset="utf-8"><body>
<div id="card" style="width: 240px"></div>
<script type="module">
  const { loadLibrary } = await import('${CF}/embed/card-forge.js');
  const cf = await loadLibrary();
  const decks = await cf.decks();
  const { report } = await cf.render(document.querySelector('#card'), { deck: 'e2e-pub', card: 'latarnia' });
  window.result = { root: cf.root, published: cf.published, decks: decks.map((d) => [d.id, d.origin]), overflows: report?.overflows?.length ?? 0 };
</script>
</body></html>`;

test.beforeAll(() => {
  test.setTimeout(180_000);
  execFileSync('npx', ['vite', 'build', '--mode', 'embed', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
});

test('a page on another origin renders a published card through /embed/card-forge.js', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const hostRequests: string[] = [];
  const cfRequests: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(CF)) cfRequests.push(r.url());
    else if (r.url().startsWith(HOST) && new URL(r.url()).pathname !== '/') hostRequests.push(r.url());
  });
  await page.route(`${HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: HOST_PAGE }));
  await page.route(`${CF}/**`, (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/published/index.json') {
      return route.fulfill({ status: 200, headers: { ...CORS, 'Cache-Control': 'no-cache' }, contentType: 'application/json', body: JSON.stringify({ generated: 0, files: Object.keys(PUBLISHED).map((p) => ({ path: p, mtime: 1 })) }) });
    }
    if (path.startsWith('/published/')) {
      const text = PUBLISHED[path.slice('/published/'.length)];
      return text === undefined ? route.fulfill({ status: 404, headers: CORS }) : route.fulfill({ status: 200, headers: CORS, contentType: 'text/plain; charset=utf-8', body: text });
    }
    const file = join(DIST, path);
    if (!file.startsWith(DIST) || !existsSync(file)) return route.fulfill({ status: 404, headers: CORS });
    return route.fulfill({ status: 200, headers: CORS, contentType: TYPES[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) });
  });

  await page.goto(`${HOST}/`);
  await expect.poll(() => page.evaluate(() => (window as unknown as { result?: unknown }).result), { timeout: 30_000 }).toBeTruthy();
  const result = (await page.evaluate(() => (window as unknown as { result: Record<string, unknown> }).result)) as {
    root: string;
    published: { files: number };
    decks: [string, string][];
    overflows: number;
  };
  expect(result.root).toBe(`${CF}/`);
  expect(result.published.files).toBe(1);
  expect(result.decks).toContainEqual(['e2e-pub', 'published']);
  expect(result.decks).toContainEqual(['demo', 'public']);
  const card = page.locator('#card cf-card');
  await expect(card).toContainText('Latarnia sygnałowa');
  expect(Math.round((await card.boundingBox())!.width)).toBe(240);
  // Fonts and art came from the card-forge origin, never from the host page.
  expect(hostRequests).toEqual([]);
  expect(cfRequests.some((u) => u.includes('/assets/') && u.endsWith('.woff2'))).toBe(true);
  expect(errors).toEqual([]);
});
