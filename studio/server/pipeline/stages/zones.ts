/**
 * Stage `zones` (design pipeline, provider `local`: no model, free): cuts a recolourable zone
 * out of the frame for every accent colour card-read reported, so a card type can paint it
 * from a game variable (colorBy) instead of having the colour baked into the frame.
 *
 * For each zone:
 *
 * 1. the original picture (the upload cropped to the card, scaled onto the frame) is keyed
 *    against the zone's colour in Lab space (lightness counts half, so shading stays in);
 *    every pixel goes to its nearest zone colour only;
 * 2. the mask is aligned to the frame: within a few millimetres of the photo's mask, the
 *    frame's neutral grey areas (what image-edit was asked to paint) or its areas still in the
 *    zone colour, whichever covers more; the photo's mask alone when neither covers half of it
 *    (the redraw moved too much). For a frame drawn from a description the frame is the picture;
 * 3. it is cleaned (opening removes specks, closing fills the holes text left in a band) and
 *    feathered, and saved as templates/<id>/zones/<zone>.png (white, the zone in alpha);
 * 4. the frame under the zone is turned into neutral grey normalised so the zone's median is
 *    white: with `blend: multiply` the zone then shows its colour exactly, keeping the shading.
 *    So the frame works whether or not the image model painted the zones grey.
 *
 * That colour keying is used only when the frame was redrawn from the photo (one card cropped
 * to its edges, same look). For a fresh frame (and a described frame whose read gave region
 * boxes) the masks come from GEOMETRY instead: the boxes of the regions card-read assigned to
 * the zone, refined to the frame's neutral grey (or the zone's own colour) inside them.
 *
 * Every mask then passes sanity checks: coverage within a plausible range (maxCoverage), few
 * separate pieces (maxPieces), inside its region (minInside); a failing mask is dropped with a
 * Polish warning (a colour key over a photo of many cards gives exactly such blobs).
 *
 * template-build wires the zones as `zones:` of the frame layer with `color: var(--<zone>)` and
 * the original colour as the var's default. A zones overview (the frame with every zone tinted)
 * goes to the result view.
 *
 * Step params: tolerance (Lab distance, default 28), workSize (long side of the masks in px,
 * default 768), close (hole filling radius as a share of the width, default 0.012), align
 * (how far the frame may be off the photo, share of the width, default 0.02), minCoverage
 * (a smaller zone is dropped, default 0.002), maxCoverage (default 0.6), maxPieces (default 6),
 * minInside (share of a mask inside its region, default 0.8).
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { requestMode } from '../config.ts';
import { StageError, type Stage, type StageContext, type StageEstimate, type StageOutput } from '../types.ts';
import { imageState, type ZoneMask } from './image-common.ts';
import { zoneBoxes, type Box } from './layout.ts';

export interface RawRgb {
  /** RGB, 3 bytes per pixel, row-major. */
  data: Uint8Array;
  width: number;
  height: number;
}

export interface ZoneOptions {
  tolerance: number;
  /** Closing radius, px. */
  closeRadius: number;
  /** Alignment search radius, px. */
  alignRadius: number;
  minCoverage: number;
}

export interface ZoneResult {
  name: string;
  /** Feathered alpha, 0..255 per pixel. */
  alpha: Uint8Array;
  /** Share of the picture inside the (binary) mask. */
  coverage: number;
  source: ZoneMask['source'];
}

/* ------------------------------------------------------------------ colour */

const LINEAR = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

const labF = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);

/** sRGB (0..255) -> CIE Lab (D65). */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const R = LINEAR[r]!;
  const G = LINEAR[g]!;
  const B = LINEAR[b]!;
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const fx = labF(x);
  const fy = labF(y);
  const fz = labF(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const hexRgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** Lab of every pixel (3 floats per pixel). */
function labImage(img: RawRgb): Float32Array {
  const n = img.width * img.height;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const [L, a, b] = rgbToLab(img.data[i * 3]!, img.data[i * 3 + 1]!, img.data[i * 3 + 2]!);
    out[i * 3] = L;
    out[i * 3 + 1] = a;
    out[i * 3 + 2] = b;
  }
  return out;
}

/** Colour distance with lightness at half weight (shading of one colour stays close). */
const distance = (lab: Float32Array, i: number, t: readonly number[]) => {
  const dL = (lab[i * 3]! - t[0]!) * 0.5;
  const da = lab[i * 3 + 1]! - t[1]!;
  const db = lab[i * 3 + 2]! - t[2]!;
  return Math.sqrt(dL * dL + da * da + db * db);
};

/* ------------------------------------------------------------------ binary morphology */

/** Square dilation (`grow`) or erosion of a 0/1 mask with radius r, separable, O(n). */
function morph(mask: Uint8Array, w: number, h: number, r: number, grow: boolean): Uint8Array {
  if (r <= 0) return mask.slice();
  const pass = (src: Uint8Array, len: number, lines: number, at: (line: number, k: number) => number) => {
    const out = new Uint8Array(src.length);
    for (let line = 0; line < lines; line++) {
      // Ones in the window [k - r, k + r]; outside the picture counts as `grow ? 0 : 1`, so
      // erosion does not eat the zone at the card edge.
      let ones = 0;
      const get = (k: number) => (k < 0 || k >= len ? (grow ? 0 : 1) : src[at(line, k)]!);
      for (let k = -r; k <= r; k++) ones += get(k);
      for (let k = 0; k < len; k++) {
        out[at(line, k)] = grow ? (ones > 0 ? 1 : 0) : ones === 2 * r + 1 ? 1 : 0;
        ones += get(k + r + 1) - get(k - r);
      }
    }
    return out;
  };
  const rows = pass(mask, w, h, (y, x) => y * w + x);
  return pass(rows, h, w, (x, y) => y * w + x);
}

export const dilate = (m: Uint8Array, w: number, h: number, r: number) => morph(m, w, h, r, true);
export const erode = (m: Uint8Array, w: number, h: number, r: number) => morph(m, w, h, r, false);
const open = (m: Uint8Array, w: number, h: number, r: number) => dilate(erode(m, w, h, r), w, h, r);
const close = (m: Uint8Array, w: number, h: number, r: number) => erode(dilate(m, w, h, r), w, h, r);

const count = (m: Uint8Array) => m.reduce((n, v) => n + v, 0);
const and = (a: Uint8Array, b: Uint8Array) => a.map((v, i) => v & b[i]!);

/** 0/1 mask -> soft alpha 0..255 (two box blurs of radius 1). */
function feather(mask: Uint8Array, w: number, h: number): Uint8Array {
  let cur = Float32Array.from(mask, (v) => v * 255);
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(cur.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            sum += cur[yy * w + xx]!;
            n++;
          }
        }
        next[y * w + x] = sum / n;
      }
    }
    cur = next;
  }
  return Uint8Array.from(cur, (v) => Math.round(v));
}

/* ------------------------------------------------------------------ masks */

/**
 * Zone masks of a frame. `photo` and `frame` have the same size; pass the same image twice
 * when the frame is the picture that was read (frame-from-description).
 */
export function zoneMasks(photo: RawRgb, frame: RawRgb, zones: readonly { name: string; color: string }[], o: ZoneOptions): ZoneResult[] {
  const { width: w, height: h } = photo;
  if (frame.width !== w || frame.height !== h) throw new Error('photo and frame differ in size');
  const n = w * h;
  const same = photo === frame;
  const photoLab = labImage(photo);
  const frameLab = same ? photoLab : labImage(frame);
  const targets = zones.map((z) => rgbToLab(...hexRgb(z.color)));

  // Nearest zone colour of each pixel, within tolerance (photo and frame separately).
  const nearest = (lab: Float32Array) => {
    const out = new Int8Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      let best = o.tolerance;
      for (let z = 0; z < targets.length; z++) {
        const d = distance(lab, i, targets[z]!);
        if (d < best) {
          best = d;
          out[i] = z;
        }
      }
    }
    return out;
  };
  const photoZone = nearest(photoLab);
  const frameZone = same ? photoZone : nearest(frameLab);

  // Neutral grey of the frame: low chroma, neither black outline nor white paper.
  const grey = new Uint8Array(n);
  if (!same) {
    for (let i = 0; i < n; i++) {
      const L = frameLab[i * 3]!;
      const C = Math.hypot(frameLab[i * 3 + 1]!, frameLab[i * 3 + 2]!);
      grey[i] = C < 10 && L > 45 && L < 95 ? 1 : 0;
    }
  }

  const clean = (m: Uint8Array) => open(close(open(m, w, h, 1), w, h, o.closeRadius), w, h, 2);
  const out: ZoneResult[] = [];
  zones.forEach((zone, z) => {
    const fromPhoto = clean(Uint8Array.from(photoZone, (v) => (v === z ? 1 : 0)));
    const photoArea = count(fromPhoto);
    let mask = fromPhoto;
    let source: ZoneMask['source'] = same ? 'frame-color' : 'photo';
    if (!same && photoArea > 0) {
      const near = dilate(fromPhoto, w, h, o.alignRadius);
      const g = clean(and(grey, near));
      const c = clean(and(Uint8Array.from(frameZone, (v) => (v === z ? 1 : 0)), near));
      const [best, kind] = count(g) >= count(c) ? [g, 'frame-grey' as const] : [c, 'frame-color' as const];
      if (count(best) >= photoArea * 0.5) {
        mask = best;
        source = kind;
      }
    }
    const coverage = count(mask) / n;
    if (coverage < o.minCoverage) return;
    out.push({ name: zone.name, alpha: feather(mask, w, h), coverage, source });
  });
  return out;
}

/* ------------------------------------------------------------------ geometry */

/** A 0/1 mask of boxes given as fractions [x, y, w, h] of the picture. */
export function boxMask(boxes: readonly Box[], w: number, h: number): Uint8Array {
  const m = new Uint8Array(w * h);
  for (const [bx, by, bw, bh] of boxes) {
    const x0 = Math.max(0, Math.round(bx * w));
    const y0 = Math.max(0, Math.round(by * h));
    const x1 = Math.min(w, Math.round((bx + bw) * w));
    const y1 = Math.min(h, Math.round((by + bh) * h));
    for (let y = y0; y < y1; y++) m.fill(1, y * w + x0, y * w + Math.max(x0, x1));
  }
  return m;
}

/**
 * Zone masks from the read layout's region boxes (a fresh frame, or any frame with regions):
 * the boxes of each zone, refined to the frame's neutral grey (what the image model was asked
 * to paint there) or the zone's own colour inside them, when that covers at least `refineMin`
 * of the boxes (so a white title ribbon inside a band stays white); else the boxes as they are.
 */
export function geometryMasks(frame: RawRgb, zones: readonly { name: string; color: string; boxes: readonly Box[] }[], o: ZoneOptions & { refineMin?: number }): ZoneResult[] {
  const { width: w, height: h } = frame;
  const n = w * h;
  const lab = labImage(frame);
  const out: ZoneResult[] = [];
  for (const zone of zones) {
    const boxes = boxMask(zone.boxes, w, h);
    const target = rgbToLab(...hexRgb(zone.color));
    const fit = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!boxes[i]) continue;
      const L = lab[i * 3]!;
      const C = Math.hypot(lab[i * 3 + 1]!, lab[i * 3 + 2]!);
      fit[i] = (C < 10 && L > 45 && L < 95) || distance(lab, i, target) < o.tolerance ? 1 : 0;
    }
    const refined = open(close(open(fit, w, h, 1), w, h, o.closeRadius), w, h, 2);
    const area = count(boxes);
    const useRefined = area > 0 && count(refined) >= area * (o.refineMin ?? 0.35);
    const mask = useRefined ? refined : boxes;
    const coverage = count(mask) / n;
    if (coverage < o.minCoverage) continue;
    out.push({ name: zone.name, alpha: feather(mask, w, h), coverage, source: useRefined ? 'geometry-frame' : 'geometry' });
  }
  return out;
}

/* ------------------------------------------------------------------ sanity checks */

/** Limits a zone mask must keep (see checkMask). */
export interface MaskLimits {
  /** Share of the card, at least. */
  minCoverage: number;
  /** Share of the card, at most: more is background, not an accent. */
  maxCoverage: number;
  /** Separate pieces, at most (pieces under `minPiece` of the card are not counted). */
  maxPieces: number;
  minPiece: number;
  /** Share of the mask that must lie inside its region (when the read gave one). */
  minInside: number;
}

export const DEFAULT_MASK_LIMITS: MaskLimits = { minCoverage: 0.002, maxCoverage: 0.6, maxPieces: 6, minPiece: 0.001, minInside: 0.8 };

/** Connected pieces (4-neighbour) of a 0/1 mask with at least `minArea` pixels. */
export function pieces(mask: Uint8Array, w: number, h: number, minArea: number): number {
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  let found = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let top = 0;
    let size = 0;
    stack[top++] = start;
    seen[start] = 1;
    while (top) {
      const i = stack[--top]!;
      size++;
      const x = i % w;
      const y = (i - x) / w;
      const visit = (j: number) => {
        if (mask[j] && !seen[j]) {
          seen[j] = 1;
          stack[top++] = j;
        }
      };
      if (x > 0) visit(i - 1);
      if (x < w - 1) visit(i + 1);
      if (y > 0) visit(i - w);
      if (y < h - 1) visit(i + w);
    }
    if (size >= minArea) found++;
  }
  return found;
}

/**
 * Checks a zone mask (alpha, 0..255): coverage within the limits, few pieces, inside its region
 * (when given, a 0/1 mask). Returns why it fails, in Polish, or undefined when it passes. A
 * colour key run over a photo of many cards (the failure this guards against) gives a huge or
 * scattered mask.
 */
export function checkMask(alpha: Uint8Array, w: number, h: number, limits: MaskLimits = DEFAULT_MASK_LIMITS, region?: Uint8Array): string | undefined {
  const n = w * h;
  const bin = Uint8Array.from(alpha, (v) => (v >= 128 ? 1 : 0));
  const area = count(bin);
  const coverage = area / n;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  if (coverage < limits.minCoverage) return `jest za mała (${pct(coverage)} karty)`;
  if (coverage > limits.maxCoverage) return `obejmuje ${pct(coverage)} karty, a strefa koloru to akcent, nie tło`;
  const parts = pieces(bin, w, h, Math.max(4, Math.round(limits.minPiece * n)));
  if (parts > limits.maxPieces) return `rozpada się na ${parts} oddzielnych plam`;
  if (region) {
    const inside = count(and(bin, region)) / Math.max(1, area);
    if (inside < limits.minInside) return `w ${pct(1 - inside)} wychodzi poza swój obszar w układzie`;
  }
  return undefined;
}

/**
 * The frame with every zone turned neutral: grey from the pixel's lightness, normalised so the
 * zone's median is white (a `multiply` zone then shows its colour exactly), mixed in by the
 * zone's alpha. `alphas` are at the frame's size.
 */
export function neutralise(frame: RawRgb, alphas: readonly Uint8Array[]): Uint8Array {
  const out = frame.data.slice();
  const n = frame.width * frame.height;
  const lum = (i: number) => 0.2126 * frame.data[i * 3]! + 0.7152 * frame.data[i * 3 + 1]! + 0.0722 * frame.data[i * 3 + 2]!;
  for (const alpha of alphas) {
    const inside: number[] = [];
    for (let i = 0; i < n; i++) if (alpha[i]! >= 128) inside.push(lum(i));
    if (!inside.length) continue;
    inside.sort((a, b) => a - b);
    const median = Math.max(1, inside[Math.floor(inside.length / 2)]!);
    for (let i = 0; i < n; i++) {
      const a = alpha[i]! / 255;
      if (a <= 0) continue;
      const v = Math.min(255, (lum(i) / median) * 255);
      for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.round(out[i * 3 + c]! * (1 - a) + v * a);
    }
  }
  return out;
}

/** Tints of the zones overview (magenta, cyan, lime). */
const OVERVIEW_TINTS: [number, number, number][] = [
  [230, 0, 200],
  [0, 190, 230],
  [120, 220, 0],
];

/** The frame dimmed, with every zone filled in its overview tint. */
export function overview(frame: RawRgb, alphas: readonly Uint8Array[]): Uint8Array {
  const out = Uint8Array.from(frame.data, (v) => Math.round(v * 0.45 + 255 * 0.55));
  const n = frame.width * frame.height;
  alphas.forEach((alpha, z) => {
    const tint = OVERVIEW_TINTS[z % OVERVIEW_TINTS.length]!;
    for (let i = 0; i < n; i++) {
      const a = (alpha[i]! / 255) * 0.8;
      for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.round(out[i * 3 + c]! * (1 - a) + tint[c]! * a);
    }
  });
  return out;
}

export const OVERVIEW_TINT_NAMES = ['purpurowa', 'błękitna', 'zielona'];

/* ------------------------------------------------------------------ files */

type Sharp = (typeof import('sharp'))['default'];

async function rawOf(sharp: Sharp, file: string | Buffer, width: number, height: number): Promise<RawRgb> {
  const { data, info } = await sharp(file).resize(width, height, { fit: 'fill' }).flatten({ background: '#ffffff' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

/** A white PNG with `alpha` as its alpha channel. */
async function maskPng(sharp: Sharp, alpha: Uint8Array, width: number, height: number): Promise<Buffer> {
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < width * height; i++) rgba[i * 4 + 3] = alpha[i]!;
  return sharp(rgba, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
}

const num = (v: unknown, fallback: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);

export interface ZoneFiles {
  zones: ZoneMask[];
  /** The frame with the zones neutral (PNG, the frame's size). */
  frame: Buffer;
  /** Masks (PNG) by zone name. */
  masks: Map<string, Buffer>;
  /** The zones overview (PNG, mask size). */
  overview: Buffer;
  warnings: string[];
}

/** A zone to cut: its colour, and the region boxes the read layout gives it (fractions of the card). */
export interface ZoneSpec {
  name: string;
  color: string;
  description: string;
  boxes?: readonly Box[];
}

/**
 * Builds the zone files from the frame picture and the original (`photo`, omitted when the
 * frame is the picture that was read).
 *
 * - `geometry: true`: masks from the zones' region boxes (geometryMasks); a zone without boxes
 *   is dropped with a warning. The photo is not used.
 * - otherwise: colour keying (zoneMasks), with the region boxes, when given, as the area each
 *   mask must stay in.
 *
 * Every mask then passes the sanity checks (checkMask; step params maxCoverage, maxPieces,
 * minInside); a failing mask is dropped with a Polish warning and the frame keeps its colour there.
 */
export async function buildZones(
  frameFile: string | Buffer,
  photoFile: string | Buffer | undefined,
  zones: readonly ZoneSpec[],
  params: Record<string, unknown> = {},
  options: { geometry?: boolean } = {},
): Promise<ZoneFiles> {
  const { default: sharp } = await import('sharp');
  const meta = await sharp(frameFile).metadata();
  const fw = meta.width ?? 1024;
  const fh = meta.height ?? 1536;
  const long = Math.round(num(params.workSize, 768, 128, 2048));
  const scale = Math.min(1, long / Math.max(fw, fh));
  const w = Math.max(1, Math.round(fw * scale));
  const h = Math.max(1, Math.round(fh * scale));
  const frame = await rawOf(sharp, frameFile, w, h);
  const opts: ZoneOptions = {
    tolerance: num(params.tolerance, 28, 5, 80),
    closeRadius: Math.max(1, Math.round(num(params.close, 0.012, 0, 0.1) * w)),
    alignRadius: Math.max(1, Math.round(num(params.align, 0.02, 0, 0.1) * w)),
    minCoverage: num(params.minCoverage, 0.002, 0, 0.5),
  };
  const limits: MaskLimits = {
    ...DEFAULT_MASK_LIMITS,
    minCoverage: opts.minCoverage,
    maxCoverage: num(params.maxCoverage, DEFAULT_MASK_LIMITS.maxCoverage, 0.05, 1),
    maxPieces: Math.round(num(params.maxPieces, DEFAULT_MASK_LIMITS.maxPieces, 1, 100)),
    minInside: num(params.minInside, DEFAULT_MASK_LIMITS.minInside, 0, 1),
  };

  const warnings: string[] = [];
  let candidates: ZoneResult[];
  if (options.geometry) {
    const placed = zones.filter((z) => z.boxes?.length);
    for (const z of zones) if (!z.boxes?.length) warnings.push(`Strefa koloru „${z.name}” nie ma obszaru w układzie karty; pominięto ją.`);
    candidates = geometryMasks(frame, placed.map((z) => ({ name: z.name, color: z.color, boxes: z.boxes! })), opts);
  } else {
    const photo = photoFile === undefined ? frame : await rawOf(sharp, photoFile, w, h);
    candidates = zoneMasks(photo, frame, zones, opts);
  }
  const found = new Set(candidates.map((r) => r.name));
  for (const z of zones) if ((!options.geometry || z.boxes?.length) && !found.has(z.name)) warnings.push(`Strefy koloru „${z.name}” (${z.color}) nie znaleziono na karcie; pominięto ją.`);

  // Sanity checks: a mask that is too big, scattered or outside its region is dropped.
  const byName = new Map(zones.map((z) => [z.name, z]));
  const results: ZoneResult[] = [];
  for (const r of candidates) {
    const boxes = byName.get(r.name)?.boxes;
    // Colour keying may drift a little off its region (alignment, feathering): the region grows by the alignment radius.
    const region = boxes?.length ? dilate(boxMask(boxes, w, h), w, h, opts.alignRadius) : undefined;
    const problem = checkMask(r.alpha, w, h, limits, region);
    if (problem) {
      warnings.push(`Strefa koloru „${r.name}” odrzucona: maska ${problem}. Ramka zostaje w tym miejscu w swoim kolorze.`);
      continue;
    }
    if (r.source === 'photo') warnings.push(`Strefa „${r.name}”: przerysowana ramka nie pokrywa się ze zdjęciem, maska pochodzi z samego zdjęcia; sprawdź ją w podglądzie stref.`);
    if (r.source === 'geometry') warnings.push(`Strefa „${r.name}”: maska z prostokątów układu (ramka nie ma tam szarego pola); sprawdź ją w podglądzie stref.`);
    results.push(r);
  }

  // Full-size alphas for the frame, then the frame with the zones neutral.
  const full = await rawOf(sharp, frameFile, fw, fh);
  const fullAlphas: Uint8Array[] = [];
  for (const r of results) {
    const png = await maskPng(sharp, r.alpha, w, h);
    const { data } = await sharp(png).resize(fw, fh, { fit: 'fill' }).extractChannel(3).raw().toBuffer({ resolveWithObject: true });
    fullAlphas.push(new Uint8Array(data.buffer, data.byteOffset, data.length));
  }
  const neutral = neutralise(full, fullAlphas);
  const masks = new Map<string, Buffer>();
  for (const r of results) masks.set(r.name, await maskPng(sharp, r.alpha, w, h));
  const neutralPng = await sharp(Buffer.from(neutral.buffer, neutral.byteOffset, neutral.length), { raw: { width: fw, height: fh, channels: 3 } }).png().toBuffer();
  const smallNeutral = await rawOf(sharp, neutralPng, w, h);
  const overviewPng = await sharp(Buffer.from(overview(smallNeutral, results.map((r) => r.alpha))), { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

  return {
    zones: results.map((r) => ({
      name: r.name,
      color: byName.get(r.name)!.color,
      description: byName.get(r.name)!.description,
      mask: `zones/${r.name}.png`,
      coverage: Math.round(r.coverage * 1000) / 1000,
      source: r.source,
    })),
    frame: neutralPng,
    masks,
    overview: overviewPng,
    warnings,
  };
}

/* ------------------------------------------------------------------ stage */

export const zonesStage: Stage = {
  id: 'zones',

  // Everything it writes is new (the template of this job).
  inputs: () => [],

  async estimate(): Promise<StageEstimate> {
    return { usd: 0, planUsd: 0, cached: false };
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const state = imageState(ctx);
    const read = state.cardRead;
    const ids = state.templateIds;
    if (!read || !ids) throw new StageError('Etap zones potrzebuje odczytu karty: dodaj przed nim etap card-read.');
    state.zones = [];
    if (requestMode(ctx.request) === 'trace') return { summary: 'Tryb trace: tłem jest zdjęcie, stref koloru nie wycinam.' };
    if (!read.zones.length) return { summary: 'Karta nie ma stref koloru akcentu: ramka zostaje w swoich kolorach.' };
    if (!state.frame) throw new StageError('Etap zones potrzebuje ramki: dodaj przed nim etap image-edit (zdjęcie) albo image-gen (opis).');

    ctx.progress('Wycinam strefy koloru z ramki…');
    const mode = requestMode(ctx.request);
    const boxes = zoneBoxes(read);
    const specs = read.zones.map((z) => ({ ...z, boxes: boxes.get(z.name) }));
    // Colour keying against the photo only when the frame was redrawn from it (a single cropped
    // card, same look); a fresh frame, or a described one with region boxes: geometry.
    const geometry = state.frameSource === 'generate' || (mode === 'frame' && boxes.size > 0);
    const photo = mode === 'frame' || geometry ? undefined : state.reference;
    const built = await buildZones(state.frame.file, photo, specs, ctx.step.params, { geometry });
    const tdir = `templates/${ids.template}`;
    const put = async (path: string, data: Buffer) => {
      const file = join(ctx.filesDir, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
      return file;
    };
    const warnings = [...built.warnings];
    if (built.zones.length) {
      for (const [name, png] of built.masks) await put(`${tdir}/zones/${name}.png`, png);
      state.frame.file = await put(`${tdir}/frame.png`, built.frame);
      if (state.frame.svg) {
        // The traced frame keeps the baked colours; the zones need the neutral PNG.
        await rm(join(ctx.filesDir, tdir, state.frame.svg), { force: true });
        state.frame.svg = undefined;
        warnings.push('Ramka ze strefami koloru zostaje jako frame.png (wektoryzacja ramki pominięta).');
      }
      state.zonesPreview = join(ctx.workDir, 'zones-overview.png');
      await mkdir(dirname(state.zonesPreview), { recursive: true });
      await writeFile(state.zonesPreview, built.overview);
    }
    state.zones = built.zones;
    return {
      summary: built.zones.length
        ? `Wycięto ${built.zones.length} ${built.zones.length === 1 ? 'strefę' : 'strefy'} koloru: ${built.zones.map((z) => z.name).join(', ')} (lokalnie, bez kosztów).`
        : 'Nie znaleziono stref koloru na karcie: ramka zostaje w swoich kolorach.',
      details: built.zones.map((z, i) => `${tdir}/${z.mask}: ${z.color}, ${Math.round(z.coverage * 100)}% karty (${z.source}; w podglądzie stref ${OVERVIEW_TINT_NAMES[i % OVERVIEW_TINT_NAMES.length]})`),
      warnings,
    };
  },
};
