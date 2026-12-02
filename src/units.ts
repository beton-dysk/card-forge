/** Geometry helpers. Templates are authored in millimetres (boxes) and points (font sizes). */

/** 1 pt = 1/72 in = 0.352778 mm. */
export const PT_TO_MM = 0.352778;

/** Pixels per millimetre used for deterministic text fitting (offscreen measurement). */
export const CANONICAL_PX_PER_MM = 10;

/** 1 in = 25.4 mm. */
export const MM_PER_INCH = 25.4;

export type RenderMode = 'trim' | 'bleed' | 'debug';

export interface CardGeometry {
  width: number;
  height: number;
  bleed: number;
}

/** Rounds to a fixed number of decimals and drops float noise (0.1 + 0.2 => 0.3). */
export function round(value: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

export function ptToMm(pt: number): number {
  return round(pt * PT_TO_MM, 6);
}

export function mmToPt(mm: number): number {
  return round(mm / PT_TO_MM, 6);
}

/** Pixels needed for `mm` millimetres at the given resolution (dots per inch). */
export function mmToPx(mm: number, dpi: number): number {
  return (mm / MM_PER_INCH) * dpi;
}

/**
 * Converts a pixel measurement taken on a picture of a card into millimetres.
 * `pictureWidthPx` and `cardWidthMm` describe the same physical width (usually the trim width).
 */
export function pxToMm(px: number, pictureWidthPx: number, cardWidthMm: number): number {
  if (pictureWidthPx <= 0) throw new RangeError('pictureWidthPx must be positive');
  return round((px * cardWidthMm) / pictureWidthPx, 3);
}

/** Size of the rendered area (mm) and the offset of the trim inside it for a render mode. */
export function modeGeometry(geo: CardGeometry, mode: RenderMode) {
  const offset = mode === 'trim' ? 0 : geo.bleed;
  return {
    totalWidth: round(geo.width + 2 * offset),
    totalHeight: round(geo.height + 2 * offset),
    offset,
  };
}

/** Pixel width of a card rendered at `dpi` in a mode (e.g. 300 DPI print output). */
export function pixelWidth(geo: CardGeometry, mode: RenderMode, dpi: number): number {
  return Math.round(mmToPx(modeGeometry(geo, mode).totalWidth, dpi));
}

/** CSS length for `n` millimetres; everything on a card scales with `--mm`. */
export function mm(n: number): string {
  return n === 0 ? '0px' : `calc(var(--mm) * ${round(n)})`;
}

/** CSS length for a font size in points. */
export function pt(n: number): string {
  return mm(ptToMm(n));
}
