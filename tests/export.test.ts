import { describe, expect, it } from 'vitest';
import { parseCli, USAGE } from '../src/export/args.ts';
import { CROP_MARK, expandCounts, exportStyles, formatDir, pixelSize, printLayout, printPages, printSetup, ttsSheets } from '../src/export/layout.ts';
import { exportPageUrl, pageLibraryBase, type CellReport, type DeckInfo } from '../src/export/protocol.ts';
import { ExportFailed, openRenderSession, problemsOf, snapPlan, UsageError, warningsOf } from '../src/export/session.ts';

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

  it('uses the template bleed in bleed mode, or trims without it', () => {
    const template = { size: { width: 63, height: 88 }, bleed: 3 };
    expect(printSetup(template, 'A4', true)).toMatchObject({ mode: 'bleed', layout: { cell: { width: 69, height: 94 }, inset: 3 } });
    expect(printSetup(template, 'A4', false)).toMatchObject({ mode: 'trim', layout: { cell: { width: 63, height: 88 }, inset: 0 } });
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

describe('export CLI arguments', () => {
  it('parses snap options with the old defaults', () => {
    expect(parseCli(['snap', '--deck', 'demo'])).toEqual({
      command: 'snap',
      options: { deck: 'demo', style: undefined, out: undefined, card: undefined, mode: 'trim', width: undefined },
    });
    expect(parseCli(['snap', '--deck', 'kebab', '--style', 'all', '--card', 'back', '--mode', 'debug', '--width', '480', '--out', 'x'])).toEqual({
      command: 'snap',
      options: { deck: 'kebab', style: 'all', out: 'x', card: 'back', mode: 'debug', width: 480 },
    });
  });

  it('parses export options per format', () => {
    expect(parseCli(['export', '--deck', 'demo', '--format', 'png'])).toEqual({
      command: 'export',
      options: { deck: 'demo', style: undefined, out: undefined, format: 'png', dpi: 300, allowWarnings: false, mode: 'bleed' },
    });
    expect(parseCli(['export', '--deck', 'demo', '--format', 'tts', '--dpi', '150', '--max-width', '2048'])).toMatchObject({
      options: { format: 'tts', dpi: 150, maxWidth: 2048 },
    });
    expect(parseCli(['export', '--deck', 'demo', '--format', 'pdf', '--paper', 'Letter', '--bleed', '--backs', '--allow-warnings'])).toMatchObject({
      options: { format: 'pdf', paper: 'Letter', bleed: true, backs: true, allowWarnings: true },
    });
  });

  it('rejects bad input with a UsageError before anything starts', () => {
    expect(() => parseCli([])).toThrow(UsageError);
    expect(() => parseCli(['shoot', '--deck', 'demo'])).toThrow(USAGE);
    expect(() => parseCli(['snap'])).toThrow('--deck is required');
    expect(() => parseCli(['export', '--deck', 'demo'])).toThrow('--format is required');
    expect(() => parseCli(['export', '--deck', 'demo', '--format', 'svg'])).toThrow('--format must be one of png, tts, pdf');
    expect(() => parseCli(['export', '--deck', 'demo', '--format', 'png', '--mode', 'debug'])).toThrow('--mode must be one of trim, bleed');
    expect(() => parseCli(['export', '--deck', 'demo', '--format', 'png', '--dpi', '10'])).toThrow('--dpi must be a number between 50 and 1200');
    expect(() => parseCli(['snap', '--deck', 'demo', '--width', 'wide'])).toThrow('--width must be a number between 40 and 4000');
    expect(() => parseCli(['snap', '--deck', 'demo', '--nope'])).toThrow(TypeError);
    expect(parseCli(['snap', '-h'])).toEqual({ command: 'help' });
  });
});

describe('export page URL and library base', () => {
  it('builds the page URL with an optional ?base=', () => {
    expect(exportPageUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/src/export/page.html');
    expect(exportPageUrl('http://127.0.0.1:5173/', '')).toBe('http://127.0.0.1:5173/src/export/page.html');
    expect(exportPageUrl('http://127.0.0.1:5173/', 'http://127.0.0.1:8080/studio/files/')).toBe(
      'http://127.0.0.1:5173/src/export/page.html?base=http%3A%2F%2F127.0.0.1%3A8080%2Fstudio%2Ffiles%2F',
    );
  });

  it('resolves ?base= against the page, with a trailing slash and no query', () => {
    const page = 'http://127.0.0.1:5173/src/export/page.html';
    const search = (base: string) => new URL(exportPageUrl('http://127.0.0.1:5173/', base)).search;
    expect(pageLibraryBase('', page)).toBeNull();
    expect(pageLibraryBase('?base=', page)).toBeNull();
    expect(pageLibraryBase(search('http://studio:8080/studio/files/'), page)).toBe('http://studio:8080/studio/files/');
    expect(pageLibraryBase(search('/studio/files'), page)).toBe('http://127.0.0.1:5173/studio/files/');
    expect(pageLibraryBase(search('files/?t=1#x'), page)).toBe('http://127.0.0.1:5173/src/export/files/');
    expect(() => pageLibraryBase('?base=javascript:alert(1)', page)).toThrow('must be an http(s) URL');
    expect(() => pageLibraryBase('?base=http://%zz', page)).toThrow('is not a valid URL');
  });
});

describe('snapPlan', () => {
  const info: DeckInfo = {
    id: 'demo',
    name: 'Demo',
    template: 'demo-equipment',
    style: null,
    styles: [],
    origin: 'public',
    lang: 'pl',
    size: { width: 63, height: 88 },
    bleed: 3,
    cards: [
      { id: 'kabel', count: 2, back: 'a' },
      { id: 'lampa', count: 1, back: 'b' },
    ],
    backs: [
      { key: 'a', name: 'back-a', kind: 'image', spec: 'back.png' },
      { key: 'b', name: 'back-b', kind: 'placeholder', spec: null },
    ],
    problems: [],
  };

  it('snaps one card, a back by name, or the first back', () => {
    expect(snapPlan(info, 'kabel', 'debug', undefined)).toEqual({
      // debug mode shows the bleed area: 600 * 94 / 69
      spec: { cells: ['kabel'], columns: 1, cellWidth: 600, cellHeight: 817, mode: 'debug' },
      fileName: 'kabel-debug.png',
    });
    expect(snapPlan(info, 'back-b', 'trim', 300).spec.cells).toEqual(['@back:b']);
    expect(snapPlan(info, 'back', 'trim', 300)).toMatchObject({ spec: { cells: ['@back:a'] }, fileName: 'back-trim.png' });
    expect(() => snapPlan(info, 'nope', 'trim', undefined)).toThrow('deck demo has no card "nope" (cards: kabel, lampa, back-a, back-b)');
  });

  it('makes a contact sheet of the cards and defined backs', () => {
    const { spec, fileName } = snapPlan(info, undefined, 'trim', undefined);
    expect(fileName).toBe('contact-trim.png');
    expect(spec).toMatchObject({ cells: ['kabel', 'lampa', '@back:a'], columns: 3, cellWidth: 300, labels: true });
  });
});

describe('render session module', () => {
  it('imports without Playwright or Vite and reports problems', () => {
    expect(typeof openRenderSession).toBe('function');
    const reports = [
      { cell: 'kabel', report: { overflows: [{ layer: 'rules' }], missingFields: ['name'], missingIcons: [], warnings: ['font fallback'] } },
      { cell: '@back:a', report: null },
    ] as unknown as CellReport[];
    const info = { backs: [{ key: 'a', name: 'back' }], problems: ['decks/demo/deck.yaml: x: y'] } as unknown as DeckInfo;
    expect(problemsOf(info, reports)).toEqual(['kabel: text in "rules" does not fit', 'kabel: missing fields: name']);
    expect(warningsOf(info, reports)).toEqual(['decks/demo/deck.yaml: x: y', 'kabel: font fallback']);
    expect(new ExportFailed('x')).toBeInstanceOf(Error);
  });
});
