/**
 * Text fitting. A slot is measured offscreen at a canonical scale (10 px/mm) and the
 * largest fitting scale factor is stored as a unitless --fit on the slot, so the
 * result is the same at any render size.
 */
import { CANONICAL_PX_PER_MM } from './units.ts';

export interface FitResult {
  /** Scale factor applied to the style's font size (1 = as designed). */
  scale: number;
  /** The content does not fit even at the smallest allowed scale. */
  overflow: boolean;
}

/**
 * Largest scale in [minScale, 1] for which `fits` holds, found by binary search.
 * The result is rounded down to 4 decimals so it stays on the fitting side.
 */
export function fitSearch(fits: (scale: number) => boolean, minScale: number, steps = 8): FitResult {
  const min = Math.min(Math.max(minScale, 0.01), 1);
  if (fits(1)) return { scale: 1, overflow: false };
  if (min >= 1 || !fits(min)) return { scale: min, overflow: true };
  let lo = min;
  let hi = 1;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return { scale: Math.floor(lo * 10000) / 10000, overflow: false };
}

/** Groups client rects into lines: a rect starts a new line when its centre is below the current line. */
export function countLines(rects: readonly { top: number; bottom: number }[], linePx: number): number {
  const centres = rects
    .filter((r) => r.bottom - r.top > 0)
    .map((r) => (r.top + r.bottom) / 2)
    .sort((a, b) => a - b);
  let lines = 0;
  let current = -Infinity;
  for (const c of centres) {
    if (c > current + linePx * 0.5) {
      lines += 1;
      current = c;
    }
  }
  return lines;
}

const TOLERANCE_PX = 0.5;

/** Measures whether a slot's content fits at a given scale. The slot must be attached to a measuring host. */
export function slotFits(slot: HTMLElement, scale: number, maxLines?: number): boolean {
  slot.style.setProperty('--fit', String(scale));
  const inner = slot.firstElementChild as HTMLElement | null;
  if (!inner) return true;
  const box = slot.getBoundingClientRect();
  const range = slot.ownerDocument.createRange();
  range.selectNodeContents(inner);
  const content = range.getBoundingClientRect();
  // Vertically the line boxes count (glyph rects may be taller than a tight line-height);
  // horizontally the text itself, which can stick out of a nowrap run.
  const innerBox = inner.getBoundingClientRect();
  if (innerBox.top < box.top - TOLERANCE_PX || innerBox.bottom > box.bottom + TOLERANCE_PX) return false;
  if (content.width > 0 && (content.left < box.left - TOLERANCE_PX || content.right > box.right + TOLERANCE_PX)) return false;
  if (inner.scrollWidth > inner.clientWidth + 1) return false;
  if (maxLines !== undefined) {
    const linePx = parseFloat(getComputedStyle(inner).lineHeight) || parseFloat(getComputedStyle(inner).fontSize) * 1.2;
    if (countLines([...range.getClientRects()], linePx) > maxLines) return false;
  }
  return true;
}

let host: HTMLElement | null = null;

/** Offscreen element where slots are measured at 10 px/mm. */
export function measuringHost(doc: Document = document): HTMLElement {
  if (host && host.isConnected) return host;
  host = doc.createElement('div');
  host.className = 'cf-measure';
  host.setAttribute('aria-hidden', 'true');
  Object.assign(host.style, {
    position: 'fixed',
    left: '-100000px',
    top: '0',
    width: '0',
    height: '0',
    overflow: 'hidden',
    visibility: 'hidden',
    pointerEvents: 'none',
    contain: 'layout style',
  });
  host.style.setProperty('--mm', `${CANONICAL_PX_PER_MM}px`);
  doc.body.append(host);
  return host;
}

const cache = new Map<string, FitResult>();
const CACHE_LIMIT = 2000;

export interface FitContext {
  templateId: string;
  lang: string;
  /** Inline style of the card root (CSS vars), copied to the measuring wrapper. */
  rootStyle: string;
}

/**
 * Fits a text slot: measures a clone offscreen at the canonical scale and returns the
 * largest scale in [minScale, 1] at which it fits (cached by content).
 */
export function fitSlot(slot: HTMLElement, ctx: FitContext, minScale: number, maxLines?: number, shrink = true): FitResult {
  const key = [ctx.templateId, ctx.lang, ctx.rootStyle, slot.className, slot.getAttribute('style'), minScale, maxLines, shrink, slot.innerHTML].join('\u0000');
  const hit = cache.get(key);
  if (hit) return hit;

  const doc = slot.ownerDocument;
  const wrapper = doc.createElement('div');
  wrapper.setAttribute('data-cf-template', ctx.templateId);
  wrapper.setAttribute('lang', ctx.lang);
  wrapper.setAttribute('style', ctx.rootStyle);
  wrapper.style.position = 'absolute';
  wrapper.style.left = '0';
  wrapper.style.top = '0';
  const clone = slot.cloneNode(true) as HTMLElement;
  clone.style.left = '0px';
  clone.style.top = '0px';
  clone.style.transform = 'none';
  wrapper.append(clone);
  measuringHost(doc).append(wrapper);
  try {
    const result = shrink
      ? fitSearch((s) => slotFits(clone, s, maxLines), minScale)
      : { scale: 1, overflow: !slotFits(clone, 1, maxLines) };
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(key, result);
    return result;
  } finally {
    wrapper.remove();
  }
}

export function clearFitCache(): void {
  cache.clear();
}
