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
  const { reports } = await grid(page, trimSpec(info, info.cards.map((c) => c.id), 100, 3));
  expect(reports).toHaveLength(info.cards.length);
  for (const { cell, report } of reports) {
    expect(report, cell).not.toBeNull();
    expect.soft(report!.overflows, cell).toEqual([]);
    expect.soft(report!.missingFields, cell).toEqual([]);
    expect.soft(report!.missingIcons, cell).toEqual([]);
  }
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
