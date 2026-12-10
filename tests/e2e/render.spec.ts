import { expect, test, type Page } from '@playwright/test';
import { pixelSize } from '../../src/export/layout.ts';
import type { DeckInfo, GridSpec } from '../../src/export/protocol.ts';

async function openDemo(page: Page): Promise<DeckInfo> {
  await page.goto('/src/export/page.html');
  await page.waitForFunction(() => document.body.dataset.cfExport === 'ready');
  return page.evaluate(() => window.cfExport.open('demo'));
}

const grid = (page: Page, spec: GridSpec) => page.evaluate((s) => window.cfExport.grid(s), spec);

function trimSpec(info: DeckInfo, cells: string[], dpi: number, columns = cells.length): GridSpec {
  const size = pixelSize({ ...info.size, bleed: info.bleed }, 'trim', dpi);
  return { cells, columns, cellWidth: size.width, cellHeight: size.height, mode: 'trim' };
}

test('demo cards render without overflow, missing fields or missing icons', async ({ page }) => {
  const info = await openDemo(page);
  expect(info.problems).toEqual([]);
  const { reports } = await grid(page, trimSpec(info, info.cards.map((c) => c.id), 100, 4));
  expect(reports).toHaveLength(info.cards.length);
  for (const { cell, report } of reports) {
    expect(report, cell).not.toBeNull();
    expect.soft(report!.overflows, cell).toEqual([]);
    expect.soft(report!.missingFields, cell).toEqual([]);
    expect.soft(report!.missingIcons, cell).toEqual([]);
  }
});

test('mission sample renders cleanly and bullet paragraphs hang under their first word', async ({ page }) => {
  await page.goto('/src/export/page.html');
  await page.waitForFunction(() => document.body.dataset.cfExport === 'ready');
  const info = await page.evaluate(() => window.cfExport.open('wire-coop-mission-sample'));
  expect(info.problems).toEqual([]);
  const { reports } = await grid(page, trimSpec(info, info.cards.map((c) => c.id), 100, 4));
  expect(reports).toHaveLength(11);
  for (const { cell, report } of reports) {
    expect.soft(report, cell).toMatchObject({ overflows: [], missingFields: [], missingIcons: [] });
  }
  const indent = await page.evaluate(() => {
    const p = [...document.querySelectorAll<HTMLElement>('p.cf-bullet')].find((el) => el.getClientRects().length && el.textContent!.length > 60)!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const lines = [...range.getClientRects()].map((r) => Math.round(r.left));
    const mark = p.querySelector('.cf-bullet-mark')!.getBoundingClientRect();
    return { mark: Math.round(mark.left), first: Math.round(mark.right), lefts: [...new Set(lines)].sort((a, b) => a - b) };
  });
  // The mark starts the line; wrapped lines start where the text after the mark does.
  expect(indent.lefts[0]).toBe(indent.mark);
  expect(indent.lefts).toContain(indent.first);
});

test('fitted text breaks lines identically at 150 and 300 DPI', async ({ page }) => {
  const info = await openDemo(page);
  const ids = info.cards.map((c) => c.id);
  const linesAt = async (dpi: number) => {
    await grid(page, trimSpec(info, ids, dpi, 2));
    return page.evaluate(() => window.cfExport.slotLines());
  };
  const at150 = await linesAt(150);
  const at300 = await linesAt(300);
  expect(at150).toHaveLength(ids.length);
  // Sanity: the rules text of the long card really wraps.
  expect(at150[ids.indexOf('wzmacniacz')]!.rules!.length).toBeGreaterThan(3);
  expect(at300).toEqual(at150);
});

for (const id of ['kabel', 'wzmacniacz']) {
  test(`screenshot: ${id}`, async ({ page }) => {
    const info = await openDemo(page);
    const { reports } = await grid(page, trimSpec(info, [id], 150));
    expect(reports[0]?.report?.overflows).toEqual([]);
    await expect(page.locator('#stage > .cfx-grid')).toHaveScreenshot(`${id}.png`);
  });
}

test('?base= loads a published-format library from another origin', async ({ page }) => {
  const base = 'http://library.invalid/files/';
  const files: Record<string, string> = {
    'index.json': JSON.stringify({ files: [{ path: 'decks/remote/deck.yaml', mtime: 1 }] }),
    'decks/remote/deck.yaml': 'template: demo-equipment\ncards:\n  - { id: zdalna, name: Zdalna, type: Test, kind: gear, text: "Z serwera." }\n',
  };
  await page.route(`${base}**`, (route) => {
    const path = new URL(route.request().url()).pathname.slice('/files/'.length);
    const body = files[path];
    return body === undefined
      ? route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } })
      : route.fulfill({ body, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(`/src/export/page.html?base=${encodeURIComponent(base)}`);
  await page.waitForFunction(() => document.body.dataset.cfExport === 'ready');
  expect(await page.evaluate(() => window.cfExport.libraryBase())).toEqual({ base, files: 1 });
  const info = await page.evaluate(() => window.cfExport.open('remote'));
  expect(info).toMatchObject({ id: 'remote', origin: 'published', cards: [{ id: 'zdalna' }], problems: [] });
  const { reports } = await grid(page, trimSpec(info, ['zdalna'], 100));
  expect(reports[0]?.report?.missingFields).toEqual([]);
});

test('openInline renders a card from memory, with deck art and a replaced template.yaml', async ({ page }) => {
  const demo = await openDemo(page);
  const kabel = { name: 'W pamięci', type: 'Test', kind: 'bolt', text: 'Bez pliku.', art: 'art/coil.svg' };
  const info = await page.evaluate((card) => window.cfExport.openInline({ template: 'demo-equipment', deck: 'demo', card }), kabel);
  expect(info).toMatchObject({ template: 'demo-equipment', lang: demo.lang, cards: [{ id: 'card' }], problems: [] });
  const { reports } = await grid(page, trimSpec(info, ['card'], 100));
  expect(reports[0]?.report?.missingFields).toEqual([]);

  // A changed template.yaml (here: the same text) gets the template's other files (icons, images).
  const yaml = await page.evaluate(() => fetch('/templates/demo-equipment/template.yaml').then((r) => r.text()));
  const edited = await page.evaluate(
    ([templateYaml, card]) => window.cfExport.openInline({ template: 'demo-equipment', templateYaml, deck: 'demo', card: { id: 'x', ...card } }),
    [yaml, kabel] as const,
  );
  expect(edited.template).toMatch(/^inline-\d+$/);
  expect(edited.problems).toEqual([]);
  const again = await grid(page, trimSpec(edited, ['x'], 100));
  expect(again.reports[0]?.report).toMatchObject({ missingFields: [], missingIcons: [], overflows: [] });
});
