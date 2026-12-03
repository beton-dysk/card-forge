import { describe, expect, it } from 'vitest';
import { CROP_MARK, expandCounts, exportStyles, formatDir, pixelSize, printLayout, printPages, ttsSheets } from '../src/export/layout.ts';

const POKER = { width: 63, height: 88, bleed: 3 };

describe('pixelSize', () => {
  it('matches print sizes at 300 DPI', () => {
    expect(pixelSize(POKER, 'trim', 300)).toEqual({ width: 744, height: 1039 });
    expect(pixelSize(POKER, 'bleed', 300)).toEqual({ width: 815, height: 1110 });
    expect(pixelSize(POKER, 'trim', 150)).toEqual({ width: 372, height: 520 });
  });
});

describe('expandCounts', () => {
  it('repeats ids by count and drops count 0', () => {
    expect(expandCounts([{ id: 'a', count: 2 }, { id: 'b', count: 0 }, { id: 'c', count: 1 }])).toEqual(['a', 'a', 'c']);
  });
});

describe('ttsSheets', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

  it('reserves the last slot for the back and caps the sheet width', () => {
    const [sheet, ...rest] = ttsSheets(ids(7), { size: POKER, maxWidth: 4096, maxCardWidth: 744 });
    expect(rest).toEqual([]);
    expect(sheet).toMatchObject({ columns: 8, rows: 1, cardWidth: 512, cardHeight: 715 });
    expect(sheet!.cards).toHaveLength(7);
  });

  it('splits into sheets of at most 10 x 7 with 69 cards each', () => {
    const sheets = ttsSheets(ids(150), { size: POKER, maxWidth: 4096 });
    expect(sheets.map((s) => [s.columns, s.rows, s.cards.length])).toEqual([
      [10, 7, 69],
      [10, 7, 69],
      [10, 2, 12],
    ]);
    for (const s of sheets) {
      expect(s.columns * s.cardWidth).toBeLessThanOrEqual(4096);
      expect(s.cards.length).toBeLessThan(s.columns * s.rows);
    }
    expect(sheets[0]!.cardWidth).toBe(409);
  });

  it('does not upscale beyond maxCardWidth', () => {
    expect(ttsSheets(ids(1), { size: POKER, maxWidth: 4096, maxCardWidth: 744 })[0]).toMatchObject({ columns: 2, rows: 1, cardWidth: 744 });
  });
});

describe('print layout', () => {
  it('fits 3 x 3 poker cards on A4 and Letter, 2 x 3 with bleed on A4', () => {
    expect(printLayout(POKER, 'A4', 0)).toMatchObject({ columns: 3, rows: 3, perPage: 9, cell: { width: 63, height: 88 } });
    expect(printLayout(POKER, 'Letter', 0)).toMatchObject({ columns: 3, rows: 3 });
    expect(printLayout(POKER, 'A4', 3)).toMatchObject({ columns: 2, rows: 3, cell: { width: 69, height: 94 }, inset: 3 });
  });

  it('centres the grid and puts crop marks outside it at every trim line', () => {
    const layout = printLayout(POKER, 'A4', 0);
    const [page, ...more] = printPages(['a', 'b', 'c', 'd'], layout);
    expect(more).toEqual([]);
    expect(page!.cards.map((c) => [c.x, c.y])).toEqual([
      [10.5, 16.5],
      [73.5, 16.5],
      [136.5, 16.5],
      [10.5, 104.5],
    ]);
    const vertical = page!.marks.filter((m) => m.x1 === m.x2);
    expect([...new Set(vertical.map((m) => m.x1))]).toEqual([10.5, 73.5, 136.5, 199.5]);
    // Marks never touch the grid (2 rows used: 16.5 .. 192.5).
    for (const m of vertical) expect(m.y2 <= 16.5 - CROP_MARK.offset || m.y1 >= 192.5 + CROP_MARK.offset).toBe(true);
  });

  it('marks the trim, not the bleed edge, with --bleed', () => {
    const layout = printLayout(POKER, 'A4', 3);
    const [page] = printPages(['a', 'b'], layout);
    const xs = [...new Set(page!.marks.filter((m) => m.x1 === m.x2).map((m) => m.x1))];
    expect(xs).toEqual([39, 102, 108, 171]);
  });

  it('paginates', () => {
    expect(printPages(Array(10).fill('a'), printLayout(POKER, 'A4', 0)).map((p) => p.cards.length)).toEqual([9, 1]);
  });
});

describe('deck styles', () => {
  const styled = { id: 'kebab', style: 'basic', styles: [{ id: 'basic' }, { id: 'neotokyo' }, { id: 'anime' }] };
  const plain = { id: 'demo', style: null, styles: [] };

  it('picks the styles of a run from --style', () => {
    expect(exportStyles(undefined, styled)).toEqual(['basic']);
    expect(exportStyles(undefined, { ...styled, style: 'anime' })).toEqual(['anime']);
    expect(exportStyles('neotokyo', styled)).toEqual(['neotokyo']);
    expect(exportStyles('all', styled)).toEqual(['basic', 'neotokyo', 'anime']);
    expect(() => exportStyles('nope', styled)).toThrow('deck kebab has no style "nope" (styles: basic, neotokyo, anime, all)');
  });

  it('runs decks without styles once, and rejects a style id for them', () => {
    expect(exportStyles(undefined, plain)).toEqual([null]);
    expect(exportStyles('all', plain)).toEqual([null]);
    expect(() => exportStyles('basic', plain)).toThrow('deck demo has no styles');
  });

  it('puts styled output under out/<deck>/<style>/<format>', () => {
    expect(formatDir('out/kebab', 'neotokyo', 'png')).toBe('out/kebab/neotokyo/png');
    expect(formatDir('/tmp/x/', 'anime', 'snap')).toBe('/tmp/x/anime/snap');
    // Unchanged for decks without styles.
    expect(formatDir('out/demo', null, 'tts')).toBe('out/demo/tts');
    expect(exportStyles('all', styled).map((s) => formatDir('out/kebab', s, 'pdf'))).toEqual([
      'out/kebab/basic/pdf',
      'out/kebab/neotokyo/pdf',
      'out/kebab/anime/pdf',
    ]);
  });
});
