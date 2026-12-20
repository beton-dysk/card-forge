/**
 * Export layout math: pixel sizes, Tabletop Simulator sheets and print pages.
 * Pure functions shared by the Node CLI and the browser export page.
 */
import { mmToPx, modeGeometry, round, type CardGeometry, type RenderMode } from '../units.ts';

/** Pixel size of a card rendered at `dpi` in a mode (63 mm at 300 DPI = 744 px trim, 815 px with 3 mm bleed). */
export function pixelSize(geo: CardGeometry, mode: RenderMode, dpi: number): { width: number; height: number } {
  const { totalWidth, totalHeight } = modeGeometry(geo, mode);
  return { width: Math.round(mmToPx(totalWidth, dpi)), height: Math.round(mmToPx(totalHeight, dpi)) };
}

/** A deck expanded by `count`: one entry per physical card, in deck order. */
export function expandCounts(cards: readonly { id: string; count: number }[]): string[] {
  return cards.flatMap((c) => Array<string>(c.count).fill(c.id));
}

/* ------------------------------------------------------------ deck styles */

/**
 * Styles one export run covers, from `--style`: `[null]` for a deck without styles (also
 * with `--style all`), every style for `all`, else the requested style or the deck's active
 * (default) style. Throws a RangeError for an unknown style or a style asked of a deck
 * without styles.
 */
export function exportStyles(
  requested: string | undefined,
  deck: { id: string; style: string | null; styles: readonly { id: string }[] },
): (string | null)[] {
  const ids = deck.styles.map((s) => s.id);
  if (!ids.length) {
    if (requested === undefined || requested === 'all') return [null];
    throw new RangeError(`deck ${deck.id} has no styles; drop --style ${requested}`);
  }
  if (requested === 'all') return ids;
  const style = requested ?? deck.style ?? ids[0]!;
  if (!ids.includes(style)) throw new RangeError(`deck ${deck.id} has no style "${style}" (styles: ${ids.join(', ')}, all)`);
  return [style];
}

/**
 * Output directory of one format (png, tts, pdf, snap): `<out>/<style>/<format>` for a deck
 * with styles, `<out>/<format>` without. `out` is the deck's directory (default `out/<deck>`).
 */
export function formatDir(out: string, style: string | null, format: string): string {
  return [out.replace(/\/+$/, ''), ...(style === null ? [] : [style]), format].join('/');
}

/* ------------------------------------------------------------ Tabletop Simulator */

/** Tabletop Simulator deck sheets hold at most 10 x 7 images. */
export const TTS_MAX_COLUMNS = 10;
export const TTS_MAX_ROWS = 7;

export interface TtsSheet {
  columns: number;
  rows: number;
  /** Card ids in slot order (row-major). The last slot (columns * rows - 1) holds the back. */
  cards: string[];
  /** Pixel size of one slot. */
  cardWidth: number;
  cardHeight: number;
}

export interface TtsOptions {
  /** Trim size of the card in mm. */
  size: { width: number; height: number };
  /** Sheet width cap in px (default 4096). */
  maxWidth?: number;
  /** Largest slot width in px, e.g. the trim width at the export DPI (default: no cap). */
  maxCardWidth?: number;
}

/**
 * Splits physical cards into sheets of up to 10 x 7 slots. The last slot of every sheet is
 * reserved for the hidden-card image (the back), so a full sheet holds 69 cards. Smaller
 * sheets use as few columns and rows as possible; slot width is the sheet width cap divided
 * by the columns, never above `maxCardWidth`.
 */
export function ttsSheets(cards: readonly string[], opts: TtsOptions): TtsSheet[] {
  const maxWidth = opts.maxWidth ?? 4096;
  const perSheet = TTS_MAX_COLUMNS * TTS_MAX_ROWS - 1;
  const sheets: TtsSheet[] = [];
  for (let i = 0; i < cards.length; i += perSheet) {
    const chunk = cards.slice(i, i + perSheet);
    const slots = chunk.length + 1;
    const columns = Math.min(TTS_MAX_COLUMNS, slots);
    const rows = Math.ceil(slots / columns);
    let cardWidth = Math.floor(maxWidth / columns);
    if (opts.maxCardWidth !== undefined) cardWidth = Math.min(cardWidth, Math.round(opts.maxCardWidth));
    if (cardWidth < 1) throw new RangeError(`--max-width ${maxWidth} is too small for ${columns} columns`);
    const cardHeight = Math.round((cardWidth * opts.size.height) / opts.size.width);
    sheets.push({ columns, rows, cards: chunk, cardWidth, cardHeight });
  }
  return sheets;
}

/* ------------------------------------------------------------ print pages */

export const PAPER = {
  A4: { width: 210, height: 297 },
  Letter: { width: 215.9, height: 279.4 },
} as const;

export type Paper = keyof typeof PAPER;

/** Crop mark geometry, mm: gap between the grid and a mark, and mark length. */
export const CROP_MARK = { offset: 1.5, length: 4, stroke: 0.15 } as const;

/** Smallest page margin, mm (printer margin plus room for crop marks). */
export const MIN_MARGIN = 7;

export interface PrintLayout {
  paper: { width: number; height: number };
  /** Cell (one card as placed on the page) size, mm: trim size, or trim + 2 x bleed. */
  cell: { width: number; height: number };
  /** Offset of the trim inside a cell, mm (the bleed, or 0). */
  inset: number;
  columns: number;
  rows: number;
  perPage: number;
}

export function printLayout(size: { width: number; height: number }, paper: Paper, bleed: number): PrintLayout {
  const page = PAPER[paper];
  const cell = { width: round(size.width + 2 * bleed), height: round(size.height + 2 * bleed) };
  const columns = Math.floor((page.width - 2 * MIN_MARGIN + 1e-9) / cell.width);
  const rows = Math.floor((page.height - 2 * MIN_MARGIN + 1e-9) / cell.height);
  if (columns < 1 || rows < 1) throw new RangeError(`a ${cell.width} x ${cell.height} mm card does not fit on ${paper}`);
  return { paper: { ...page }, cell, inset: bleed, columns, rows, perPage: columns * rows };
}

/** Page layout and card render mode of a print run: with the template's bleed, or trimmed. */
export function printSetup(
  template: { size: { width: number; height: number }; bleed: number },
  paper: Paper,
  withBleed: boolean,
): { mode: 'trim' | 'bleed'; layout: PrintLayout } {
  return { mode: withBleed ? 'bleed' : 'trim', layout: printLayout(template.size, paper, withBleed ? template.bleed : 0) };
}

export interface PlacedCard {
  id: string;
  /** Top-left of the cell on the page, mm. */
  x: number;
  y: number;
}

export interface Line {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PrintPage {
  cards: PlacedCard[];
  /** Crop marks outside the grid, mm. */
  marks: Line[];
}

/** Lays cards out page by page in a tight grid centred on the page, with crop marks at every trim line. */
export function printPages(cards: readonly string[], layout: PrintLayout): PrintPage[] {
  const { cell, inset, paper } = layout;
  const pages: PrintPage[] = [];
  for (let i = 0; i < cards.length; i += layout.perPage) {
    const chunk = cards.slice(i, i + layout.perPage);
    // Centre the full grid so every page shares the same positions (duplex-friendly).
    const gridX = round((paper.width - layout.columns * cell.width) / 2, 3);
    const gridY = round((paper.height - layout.rows * cell.height) / 2, 3);
    const placed = chunk.map((id, j) => ({
      id,
      x: round(gridX + (j % layout.columns) * cell.width, 3),
      y: round(gridY + Math.floor(j / layout.columns) * cell.height, 3),
    }));
    const usedColumns = Math.min(layout.columns, chunk.length);
    const usedRows = Math.ceil(chunk.length / layout.columns);
    const cuts = (start: number, n: number, step: number, trim: number) => {
      const out = new Set<number>();
      for (let k = 0; k < n; k++) {
        out.add(round(start + k * step + inset, 3));
        out.add(round(start + k * step + inset + trim, 3));
      }
      return [...out].sort((a, b) => a - b);
    };
    const xs = cuts(gridX, usedColumns, cell.width, cell.width - 2 * inset);
    const ys = cuts(gridY, usedRows, cell.height, cell.height - 2 * inset);
    const left = gridX;
    const right = round(gridX + usedColumns * cell.width, 3);
    const top = gridY;
    const bottom = round(gridY + usedRows * cell.height, 3);
    const { offset, length } = CROP_MARK;
    const marks: Line[] = [];
    for (const x of xs) {
      marks.push({ x1: x, y1: round(top - offset - length, 3), x2: x, y2: round(top - offset, 3) });
      marks.push({ x1: x, y1: round(bottom + offset, 3), x2: x, y2: round(bottom + offset + length, 3) });
    }
    for (const y of ys) {
      marks.push({ x1: round(left - offset - length, 3), y1: y, x2: round(left - offset, 3), y2: y });
      marks.push({ x1: round(right + offset, 3), y1: y, x2: round(right + offset + length, 3), y2: y });
    }
    pages.push({ cards: placed, marks });
  }
  return pages;
}

/* ------------------------------------------------------------ actual-size pages */

/** The calibration bar of an actual-size page (`print.ruler` of a template), mm. */
export const RULER = { length: 50, tick: 1.5, fontSize: 3, label: 'Zmierz: 50 mm — drukuj w skali 100%' } as const;

/** Bottom strip of an actual-size page: crop marks, the ruler and the printer's margin, mm. */
export const RULER_SPACE = 18.5;

export interface PackItem {
  id: string;
  /** Cell size (trim + 2 x inset), mm. */
  width: number;
  height: number;
  /** Offset of the trim inside the cell, mm (the bleed, or 0). */
  inset?: number;
}

export interface PackedPage extends PrintPage {
  cards: (PlacedCard & { width: number; height: number })[];
  /** Left end of the calibration bar, mm. */
  ruler: { x: number; y: number };
}

/** The largest cell an actual-size page holds, mm. */
export function packArea(paper: Paper): { width: number; height: number } {
  const page = PAPER[paper];
  return { width: round(page.width - 2 * MIN_MARGIN, 3), height: round(page.height - MIN_MARGIN - RULER_SPACE, 3) };
}

/** Lines and label of the calibration bar, in page mm. */
export function rulerShapes(at: { x: number; y: number }): { lines: Line[]; label: { x: number; y: number; text: string; size: number } } {
  const { length, tick, fontSize, label } = RULER;
  const end = (x: number): Line => ({ x1: x, y1: round(at.y - tick, 3), x2: x, y2: round(at.y + tick, 3) });
  return {
    lines: [{ x1: at.x, y1: at.y, x2: round(at.x + length, 3), y2: at.y }, end(at.x), end(round(at.x + length, 3))],
    label: { x: round(at.x + length / 2, 3), y: round(at.y - tick - 0.8, 3), text: label, size: fontSize },
  };
}

/**
 * Packs cells of different sizes into rows (tallest first, equal heights keep their order, so
 * equal copies sit together) and rows into pages, each block centred above the ruler. Crop marks
 * run outside the block at every trim line; a cell shorter than its row also gets a line along
 * its bottom trim edge, as the outer marks would not say where to cut it. Throws a RangeError
 * naming a cell that does not fit on the paper at all.
 */
export function packPages(items: readonly PackItem[], paper: Paper): PackedPage[] {
  const page = PAPER[paper];
  const area = packArea(paper);
  const fits = (a: number, b: number) => a <= b + 1e-6;
  interface Row {
    items: PackItem[];
    width: number;
    height: number;
  }
  const pages: Row[][] = [];
  const heightOf = (rows: Row[]) => rows.reduce((n, r) => n + r.height, 0);
  for (const item of [...items].sort((a, b) => b.height - a.height)) {
    if (!fits(item.width, area.width) || !fits(item.height, area.height)) {
      throw new RangeError(`a ${item.width} x ${item.height} mm card (${item.id}) does not fit on ${paper}`);
    }
    let row = pages.flat().find((r) => fits(r.width + item.width, area.width));
    if (!row) {
      let rows = pages.find((r) => fits(heightOf(r) + item.height, area.height));
      if (!rows) pages.push((rows = []));
      rows.push((row = { items: [], width: 0, height: item.height }));
    }
    row.items.push(item);
    row.width = round(row.width + item.width, 3);
  }

  const { offset, length } = CROP_MARK;
  return pages.map((rows) => {
    const width = Math.max(...rows.map((r) => r.width));
    const height = round(heightOf(rows), 3);
    const left = round((page.width - width) / 2, 3);
    const top = round(MIN_MARGIN + (area.height - height) / 2, 3);
    const xs = new Set<number>();
    const ys = new Set<number>();
    const cards: PackedPage['cards'] = [];
    const marks: Line[] = [];
    let y = top;
    for (const row of rows) {
      let x = left;
      for (const item of row.items) {
        const inset = item.inset ?? 0;
        cards.push({ id: item.id, x, y, width: item.width, height: item.height });
        const trim = [round(x + inset, 3), round(x + item.width - inset, 3)] as const;
        const bottom = round(y + item.height - inset, 3);
        trim.forEach((at) => xs.add(at));
        ys.add(round(y + inset, 3));
        ys.add(bottom);
        if (item.height < row.height - 1e-6) marks.push({ x1: trim[0], y1: bottom, x2: trim[1], y2: bottom });
        x = round(x + item.width, 3);
      }
      y = round(y + row.height, 3);
    }
    const right = round(left + width, 3);
    const bottom = round(top + height, 3);
    for (const x of [...xs].sort((a, b) => a - b)) {
      marks.push({ x1: x, y1: round(top - offset - length, 3), x2: x, y2: round(top - offset, 3) });
      marks.push({ x1: x, y1: round(bottom + offset, 3), x2: x, y2: round(bottom + offset + length, 3) });
    }
    for (const at of [...ys].sort((a, b) => a - b)) {
      marks.push({ x1: round(left - offset - length, 3), y1: at, x2: round(left - offset, 3), y2: at });
      marks.push({ x1: round(right + offset, 3), y1: at, x2: round(right + offset + length, 3), y2: at });
    }
    return { cards, marks, ruler: { x: round((page.width - RULER.length) / 2, 3), y: round(page.height - 7, 3) } };
  });
}

/* ------------------------------------------------------------ card backs */

/** One card's back as the exporter sees it. */
export interface BackUse {
  /** The back as written (`{style}` replaced); null for the placeholder back. */
  spec: string | null;
  /** Identity of the rendered back: equal signatures render identically. */
  signature: string;
}

/**
 * Keys of distinct backs, one per entry: the template id or image file name (without
 * extension) of the back, `placeholder` without one, with `-1`, `-2`, ... appended (in order
 * of first appearance) when one base name covers several distinct backs (e.g. one back
 * template showing each card's `age`).
 */
export function backKeys(uses: readonly BackUse[]): string[] {
  const base = (spec: string | null) => {
    if (spec === null) return 'placeholder';
    const name = (spec.split(/[?#]/)[0]!.split('/').pop() ?? spec).replace(/\.[A-Za-z0-9]+$/, '');
    return name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'back';
  };
  const signatures = new Map<string, string[]>();
  for (const u of uses) {
    const b = base(u.spec);
    const list = signatures.get(b) ?? [];
    if (!list.includes(u.signature)) list.push(u.signature);
    signatures.set(b, list);
  }
  // Distinct backs get distinct keys, even when a numbered key equals another back's name (`x-1`).
  const keyOf = new Map<string, string>();
  const taken = new Set<string>();
  return uses.map((u) => {
    const b = base(u.spec);
    const id = `${b}\n${u.signature}`;
    let key = keyOf.get(id);
    if (key === undefined) {
      const list = signatures.get(b)!;
      key = list.length === 1 ? b : `${b}-${list.indexOf(u.signature) + 1}`;
      for (let n = 2; taken.has(key); n++) key = `${list.length === 1 ? b : `${b}-${list.indexOf(u.signature) + 1}`}-${n}`;
      taken.add(key);
      keyOf.set(id, key);
    }
    return key;
  });
}

/** File stem of a back: `back` when the export has a single back, else `back-<key>`. */
export function backFileStem(key: string, distinctBacks: number): string {
  return distinctBacks === 1 ? 'back' : `back-${key}`;
}

/**
 * Back pages for duplex printing, one per front page: every card's back sits where the
 * card's front lands after a long-edge flip (mirrored left to right), with mirrored crop
 * marks. `backOf` maps a card id to the cell id of its back.
 */
export function duplexBackPages(pages: readonly PrintPage[], layout: PrintLayout, backOf: (id: string) => string): PrintPage[] {
  const { paper, cell } = layout;
  const mirror = (x: number) => round(paper.width - x, 3);
  return pages.map((page) => ({
    cards: page.cards.map((c) => ({ id: backOf(c.id), x: round(paper.width - c.x - cell.width, 3), y: c.y })),
    marks: page.marks.map((m) => ({ x1: mirror(m.x1), y1: m.y1, x2: mirror(m.x2), y2: m.y2 })),
  }));
}
