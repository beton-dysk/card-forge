/**
 * Recolourable zones and growing boxes, rendered in Chromium: a neutral frame recoloured by
 * a card field (varsBy -> var -> zone colour) and a name plate that widens with the name.
 * The template is served as a published-format library on another origin (page.route).
 */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { pixelSize } from '../../src/export/layout.ts';
import type { DeckInfo, GridSpec } from '../../src/export/protocol.ts';

const BASE = 'http://zones.invalid/files/';

const TEMPLATE = `
fonts: [{ family: Oswald }]
vars: { kolor: "#888888" }
varsBy:
  kolor:
    czerwony: { kolor: "#c62828" }
    niebieski: { kolor: "#1e5bb8" }
styles:
  name: { font: Oswald, size: 10, color: "#000" }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], fit: fill, zones: [{ mask: band.svg, color: "var(--kolor)" }] }
  - { id: plate, type: image, src: plate.svg, box: [20, 5, 23, 10], fit: fill, follow: { layer: name, pad: 1 } }
  - { id: name, type: text, field: nazwa, style: name, align: center, valign: middle, box: [21, 6, 21, 8], grow: { max: 55 } }
`;

const FILES: Record<string, string> = {
  'templates/zg/template.yaml': TEMPLATE,
  // A neutral grey frame; the mask covers its top half.
  'templates/zg/frame.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" preserveAspectRatio="none"><rect width="10" height="10" fill="#bbbbbb"/></svg>',
  'templates/zg/band.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" preserveAspectRatio="none" width="100" height="100"><rect width="10" height="5" fill="#000"/></svg>',
  'templates/zg/plate.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" preserveAspectRatio="none"><rect width="10" height="10" fill="#ffffff"/></svg>',
  'decks/zg/deck.yaml': `template: zg
cards:
  - { id: red, nazwa: Kabel, kolor: czerwony }
  - { id: blue, nazwa: "Bardzo długa nazwa wyposażenia", kolor: niebieski }
  - { id: plain, nazwa: Kabel }
`,
};

async function open(page: Page): Promise<DeckInfo> {
  await page.route(`${BASE}**`, (route) => {
    const path = new URL(route.request().url()).pathname.slice('/files/'.length);
    const headers = { 'access-control-allow-origin': '*', 'content-type': path.endsWith('.svg') ? 'image/svg+xml' : 'text/plain' };
    if (path === 'index.json') {
      const files = Object.keys(FILES).map((p) => ({ path: p, mtime: 1 }));
      return route.fulfill({ body: JSON.stringify({ files }), headers: { ...headers, 'content-type': 'application/json' } });
    }
    const body = FILES[path];
    return body === undefined ? route.fulfill({ status: 404, headers }) : route.fulfill({ body, headers });
  });
  await page.goto(`/src/export/page.html?base=${encodeURIComponent(BASE)}`);
  await page.waitForFunction(() => document.body.dataset.cfExport === 'ready');
  const info = await page.evaluate(() => window.cfExport.open('zg'));
  expect(info.problems).toEqual([]);
  return info;
}

async function grid(page: Page, info: DeckInfo, cells: string[], mode: GridSpec['mode'] = 'trim') {
  const size = pixelSize({ ...info.size, bleed: info.bleed }, mode, 150);
  const spec: GridSpec = { cells, columns: cells.length, cellWidth: size.width, cellHeight: size.height, mode };
  return page.evaluate((s) => window.cfExport.grid(s), spec);
}

/** RGB of a card's pixel at (fx, fy), fractions of the card's rendered size. */
async function pixel(page: Page, card: string, fx: number, fy: number): Promise<[number, number, number]> {
  const png = await page.locator(`.cf-card[data-card="${card}"]`).screenshot();
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const x = Math.round(fx * (info.width - 1));
  const y = Math.round(fy * (info.height - 1));
  const i = (y * info.width + x) * info.channels;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}

test('a zone recolours its part of the image from a varsBy colour', async ({ page }) => {
  const info = await open(page);
  const { reports } = await grid(page, info, ['red', 'blue', 'plain']);
  for (const { report } of reports) expect(report?.warnings).toEqual([]);

  const [rTop, rBottom, bTop, pTop] = [
    await pixel(page, 'red', 0.5, 0.35),
    await pixel(page, 'red', 0.5, 0.8),
    await pixel(page, 'blue', 0.5, 0.35),
    await pixel(page, 'plain', 0.5, 0.35),
  ];
  // Inside the mask the grey frame takes the card's colour, keeping its lightness.
  expect(rTop[0] - rTop[2], `red top ${rTop}`).toBeGreaterThan(40);
  expect(bTop[2] - bTop[0], `blue top ${bTop}`).toBeGreaterThan(40);
  // Outside the mask the frame stays grey; without a preset the template var (grey) applies.
  for (const [name, c] of [['red bottom', rBottom], ['plain top', pTop]] as const) {
    expect(Math.max(...c) - Math.min(...c), `${name} ${c}`).toBeLessThan(8);
    expect(c[0], `${name} ${c}`).toBeGreaterThan(150);
  }
});

test('a name box grows with its text and the plate follows it', async ({ page }) => {
  const info = await open(page);
  const { reports } = await grid(page, info, ['red', 'blue']);
  for (const { report } of reports) expect(report?.overflows).toEqual([]);

  const boxes = await page.evaluate(() => {
    const mmBox = (card: string, layer: string) => {
      const root = document.querySelector<HTMLElement>(`.cf-card[data-card="${card}"]`)!;
      const trim = root.querySelector('.cf-trim')!.getBoundingClientRect();
      const r = root.querySelector(`.cf-trim > [data-layer="${layer}"]`)!.getBoundingClientRect();
      const mm = trim.width / 63;
      return [(r.left - trim.left) / mm, (r.top - trim.top) / mm, r.width / mm, r.height / mm];
    };
    return { redName: mmBox('red', 'name'), redPlate: mmBox('red', 'plate'), blueName: mmBox('blue', 'name'), bluePlate: mmBox('blue', 'plate') };
  });
  const near = (got: number[], want: number[]) => got.forEach((v, i) => expect(v, `${got} vs ${want}`).toBeCloseTo(want[i]!, 0));
  // A short name keeps the designed box; the plate wraps it with pad 1 mm.
  near(boxes.redName, [21, 6, 21, 8]);
  near(boxes.redPlate, [20, 5, 23, 10]);
  // A long name widens the box around its centre (align: center), up to max 55 mm.
  const [x, , w] = boxes.blueName as [number, number, number, number];
  expect(w).toBeGreaterThan(30);
  expect(w).toBeLessThanOrEqual(55.01);
  expect(x + w / 2).toBeCloseTo(31.5, 0);
  near(boxes.bluePlate, [x - 1, 5, w + 2, 10]);
});

test('debug mode shows zones, grown boxes and followers', async ({ page }) => {
  const info = await open(page);
  await grid(page, info, ['blue'], 'debug');
  const debug = await page.evaluate(() => {
    const root = document.querySelector('.cf-card[data-card="blue"]')!;
    const label = (sel: string) => root.querySelector(sel)?.textContent ?? null;
    return {
      zones: label('.cf-slot-zones[data-layer="frame"]'),
      grown: label('.cf-slot-grown[data-layer="name"]'),
      follower: label('.cf-slot-follow[data-layer="plate"]'),
      moved: [...root.querySelectorAll('.cf-slot-box[data-moved]')].map((e) => (e as HTMLElement).dataset.layer).sort(),
    };
  });
  expect(debug.zones).toContain('band.svg → var(--kolor)');
  expect(debug.grown).toBe('name ↔');
  expect(debug.follower).toBe('plate ↳ name');
  expect(debug.moved).toEqual(['name', 'plate']);
});
