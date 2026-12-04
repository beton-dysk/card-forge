/**
 * Stage `vectorize` (intents icons, template-from-reference, frame-from-description): each PNG
 * from image-gen becomes a single-colour SVG icon, locally and for free, with vtracer (the Rust
 * tracer, through the N-API binding @neplex/vectorizer).
 *
 *   PNG -> mask (alpha, or contrast with the corner colour when the picture is opaque)
 *       -> crop to the shape, square canvas with padding, black on white, traceSize px
 *       -> vtracer (binary colour mode; mode, filter_speckle, color_precision, ... from params)
 *       -> normalise: viewBox 0 0 24 24, coordinates scaled into it, fill="currentColor"
 *       -> <dir>/<name>.svg + an entry in <dir>/icons.yaml
 *
 * <dir> is `icons` (intent icons) or the new template's own `templates/<id>/icons` (the
 * template pipeline: card-read sets it). No pictures (a card without symbols): nothing to do.
 * traceFrame() traces a whole frame picture in colour (image-edit's vectorizeFrame).
 *
 * Step params (all optional): mode (spline | polygon | none), filterSpeckle, colorPrecision,
 * layerDifference, cornerThreshold, lengthThreshold, spliceThreshold, maxIterations,
 * pathPrecision, threshold (mask cut-off, 0-255), padding (fraction of the icon), traceSize.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Document, isMap, parseDocument, YAMLMap } from 'yaml';
import { StageError, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput } from '../types.ts';
import { ICONS_YAML, imageState } from './image-common.ts';

export interface VectorizeOptions {
  mode: 'spline' | 'polygon' | 'none';
  filterSpeckle: number;
  colorPrecision: number;
  layerDifference: number;
  cornerThreshold: number;
  lengthThreshold: number;
  spliceThreshold: number;
  maxIterations: number;
  pathPrecision: number;
  /** Mask cut-off (alpha, or colour distance for opaque pictures), 0-255. */
  threshold: number;
  /** Empty margin around the shape, as a fraction of its larger side. */
  padding: number;
  /** Side of the square canvas that is traced, px. */
  traceSize: number;
}

export const VECTORIZE_DEFAULTS: VectorizeOptions = {
  mode: 'spline',
  filterSpeckle: 8,
  colorPrecision: 6,
  layerDifference: 16,
  cornerThreshold: 60,
  lengthThreshold: 4,
  spliceThreshold: 45,
  maxIterations: 10,
  pathPrecision: 2,
  threshold: 128,
  padding: 0.06,
  traceSize: 240,
};

/** The icon grid of card-forge (icons/*.svg use viewBox 0 0 24 24). */
export const ICON_GRID = 24;

const NUMERIC: (keyof VectorizeOptions)[] = [
  'filterSpeckle',
  'colorPrecision',
  'layerDifference',
  'cornerThreshold',
  'lengthThreshold',
  'spliceThreshold',
  'maxIterations',
  'pathPrecision',
  'threshold',
  'padding',
  'traceSize',
];

/** Options from the step params over the defaults. */
export function vectorizeOptions(params: Record<string, unknown>): VectorizeOptions {
  const out: VectorizeOptions = { ...VECTORIZE_DEFAULTS };
  if (params.mode !== undefined) {
    if (params.mode !== 'spline' && params.mode !== 'polygon' && params.mode !== 'none') throw new StageError(`Błędna konfiguracja etapu vectorize: params.mode = ${JSON.stringify(params.mode)}.`);
    out.mode = params.mode;
  }
  for (const key of NUMERIC) {
    const v = params[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new StageError(`Błędna konfiguracja etapu vectorize: params.${key} = ${JSON.stringify(v)}.`);
    (out as unknown as Record<string, number>)[key] = v;
  }
  out.traceSize = Math.min(1024, Math.max(32, Math.round(out.traceSize)));
  out.padding = Math.min(0.4, out.padding);
  return out;
}

/**
 * The shape of an icon picture as a black-on-white square PNG of traceSize px: foreground is
 * alpha >= threshold for a transparent picture, else a colour far from the corners' colour.
 * Throws StageError when the picture has no shape.
 */
export async function iconMask(png: Buffer, opts: Pick<VectorizeOptions, 'threshold' | 'padding' | 'traceSize'> = VECTORIZE_DEFAULTS): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const px = (x: number, y: number) => (y * width + x) * 4;
  const corners = [px(0, 0), px(width - 1, 0), px(0, height - 1), px(width - 1, height - 1)];
  const transparent = corners.some((i) => data[i + 3]! < opts.threshold);
  const bg = [0, 1, 2].map((c) => corners.reduce((n, i) => n + data[i + c]!, 0) / corners.length);
  const isFg = (i: number): boolean => {
    if (transparent) return data[i + 3]! >= opts.threshold;
    if (data[i + 3]! < opts.threshold) return false;
    const d = Math.hypot(data[i]! - bg[0]!, data[i + 1]! - bg[1]!, data[i + 2]! - bg[2]!);
    return d >= opts.threshold / 2;
  };

  const mask = new Uint8Array(width * height);
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isFg(px(x, y))) continue;
      mask[y * width + x] = 1;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) throw new StageError('Na obrazie ikony nie ma żadnego kształtu do wektoryzacji.');

  // Square canvas around the shape, white, with the shape in black.
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const side = Math.ceil(Math.max(w, h) * (1 + 2 * opts.padding));
  const ox = Math.floor((side - w) / 2);
  const oy = Math.floor((side - h) / 2);
  const canvas = Buffer.alloc(side * side, 255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (mask[(y + y0) * width + x + x0]) canvas[(y + oy) * side + x + ox] = 0;
  }
  return sharp(canvas, { raw: { width: side, height: side, channels: 1 } })
    .resize(opts.traceSize, opts.traceSize, { kernel: 'lanczos3' })
    .threshold(128)
    .png()
    .toBuffer();
}

const MODE = { none: 0, polygon: 1, spline: 2 } as const;

/** vtracer on a black-on-white mask; returns its raw SVG. */
export async function traceMask(mask: Buffer, opts: VectorizeOptions = VECTORIZE_DEFAULTS): Promise<string> {
  const { vectorize } = await import('@neplex/vectorizer');
  return vectorize(mask, {
    colorMode: 1, // ColorMode.Binary
    hierarchical: 0, // Hierarchical.Stacked
    mode: MODE[opts.mode],
    filterSpeckle: Math.round(opts.filterSpeckle),
    colorPrecision: Math.round(opts.colorPrecision),
    layerDifference: Math.round(opts.layerDifference),
    cornerThreshold: opts.cornerThreshold,
    lengthThreshold: opts.lengthThreshold,
    spliceThreshold: opts.spliceThreshold,
    maxIterations: Math.round(opts.maxIterations),
    pathPrecision: Math.round(opts.pathPrecision),
  });
}

const fmt = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

/** Rewrites absolute path data (M, L, C, Q, Z, as vtracer writes it) shifted by (tx, ty) and scaled. */
function transformPath(d: string, tx: number, ty: number, scale: number): string | null {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const out: string[] = [];
  let coords: number[] = [];
  const flush = () => {
    for (let i = 0; i + 1 < coords.length; i += 2) out.push(`${fmt((coords[i]! + tx) * scale)} ${fmt((coords[i + 1]! + ty) * scale)}`);
    coords = [];
  };
  for (const t of tokens) {
    if (/^[A-Za-z]$/.test(t)) {
      if (!'MLCQZ'.includes(t)) return null; // relative or arc commands: not rewritten
      flush();
      out.push(t);
    } else coords.push(Number(t));
  }
  if (coords.length % 2) return null;
  flush();
  return out.join(' ').replace(/ ?Z/g, 'Z');
}

/**
 * Normalises a traced SVG (coordinates in a `size` px square) to a card-forge icon: one
 * <path> with fill="currentColor" in viewBox 0 0 24 24, no colours, no transforms.
 */
export function normalizeIconSvg(svg: string, size: number): string {
  const scale = ICON_GRID / size;
  const parts: string[] = [];
  for (const m of svg.matchAll(/<path\b([^>]*?)\/?>/g)) {
    const attrs = m[1]!;
    const d = /\sd="([^"]*)"/.exec(attrs)?.[1];
    if (!d) continue;
    const t = /\stransform="translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)"/.exec(attrs);
    const hasOtherTransform = /\stransform="/.test(attrs) && !t;
    const fill = /\sfill="([^"]*)"/.exec(attrs)?.[1]?.toLowerCase();
    // Binary tracing draws the shape black; anything white is background.
    if (fill && /^#?f{3}(?:f{3})?$/.test(fill)) continue;
    const moved = hasOtherTransform ? null : transformPath(d, t ? Number(t[1]) : 0, t ? Number(t[2]) : 0, scale);
    if (moved === null) throw new StageError('Wynik wektoryzacji ma nieobsługiwany format ścieżki.');
    parts.push(moved);
  }
  if (!parts.length) throw new StageError('Wektoryzacja nie dała żadnego kształtu.');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_GRID} ${ICON_GRID}"><path fill="currentColor" d="${parts.join(' ')}"/></svg>\n`;
}

/** PNG -> card-forge icon SVG. */
export async function vectorizeIcon(png: Buffer, opts: VectorizeOptions = VECTORIZE_DEFAULTS): Promise<string> {
  const mask = await iconMask(png, opts);
  return normalizeIconSvg(await traceMask(mask, opts), opts.traceSize);
}

/** vtracer in colour mode on a whole picture (a frame); returns an SVG that scales (viewBox, no fixed size). */
export async function traceFrame(png: Buffer): Promise<string> {
  const { default: sharp } = await import('sharp');
  const { vectorize } = await import('@neplex/vectorizer');
  const flat = await sharp(png).flatten({ background: '#ffffff' }).png().toBuffer();
  const { width = 0, height = 0 } = await sharp(flat).metadata();
  const svg = await vectorize(flat, {
    colorMode: 0, // ColorMode.Color
    hierarchical: 0, // Hierarchical.Stacked
    mode: MODE.spline,
    filterSpeckle: 4,
    colorPrecision: 6,
    layerDifference: 16,
    cornerThreshold: 60,
    lengthThreshold: 4,
    spliceThreshold: 45,
    maxIterations: 10,
    pathPrecision: 2,
  });
  if (!/<path\b/.test(svg)) throw new StageError('Wektoryzacja ramki nie dała żadnego kształtu.');
  // Fixed width/height would stop the image layer from scaling it.
  return svg.replace(/<svg\b[^>]*>/, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">`);
}

const ICONS_YAML_HEADER = ` Per-icon metrics of the workspace icons (all optional):
   scale: size relative to the font size, em (default 1)
   baseline: vertical offset from the text baseline, em (default -0.14; negative = lower)
   keepColors: keep the SVG's own colours (default false = painted with currentColor)`;

/** Adds `name: {scale: 1}` entries to icons.yaml text (comments kept); existing entries stay. */
export function addIconEntries(text: string | null, names: string[]): string {
  const doc = text?.trim() ? parseDocument(text) : new Document({});
  if (!text?.trim()) doc.commentBefore = ICONS_YAML_HEADER;
  if (doc.errors.length) throw new StageError(`${ICONS_YAML} nie jest poprawnym YAML-em; popraw go najpierw.`, doc.errors.map((e) => e.message));
  if (!isMap(doc.contents)) doc.contents = new YAMLMap();
  for (const name of names) {
    if (doc.has(name)) continue;
    const entry = doc.createNode({ scale: 1 });
    entry.flow = true;
    doc.set(name, entry);
  }
  return doc.toString();
}

export const vectorizeStage: Stage = {
  id: 'vectorize',

  inputs(request: RoutedRequest): string[] {
    // The template pipeline writes into a new template's own icons/ (fresh ids).
    return request.intent === 'icons' ? [ICONS_YAML] : [];
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    vectorizeOptions(ctx.step.params);
    return { usd: 0, planUsd: 0, cached: false };
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const opts = vectorizeOptions(ctx.step.params);
    const state = imageState(ctx);
    const generated = state.generated;
    if (!generated) throw new StageError('Etap vectorize potrzebuje obrazów ikon: dodaj przed nim etap image-gen.');
    const dir = state.iconDir ?? 'icons';
    state.iconNames = [];
    if (!generated.length) return { summary: 'Brak ikon do wektoryzacji.' };
    const fileCosts: Record<string, number> = {};
    const details: string[] = [];
    const problems: string[] = [];
    const done: string[] = [];
    for (const g of generated) {
      ctx.progress(`Wektoryzuję ${g.name}…`);
      try {
        const svg = await vectorizeIcon(await readFile(g.file), opts);
        const path = `${dir}/${g.name}.svg`;
        const file = join(ctx.filesDir, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, svg);
        fileCosts[path] = g.costUsd;
        details.push(`${path} (${(svg.length / 1024).toFixed(1).replace('.', ',')} kB)`);
        done.push(g.name);
      } catch (err) {
        problems.push(`${g.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!done.length) {
      // A template is still usable without its icons.
      if (state.iconDir) return { summary: 'Żadnej ikony nie udało się zwektoryzować.', warnings: problems.map((p) => `Ikona pominięta: ${p}`) };
      throw new StageError('Żadnej ikony nie udało się zwektoryzować.', problems);
    }
    state.iconNames = done;
    const yamlFile = join(ctx.filesDir, `${dir}/icons.yaml`);
    let current: string | null = null;
    try {
      current = await readFile(yamlFile, 'utf8');
    } catch {
      // No icons.yaml in the workspace yet.
    }
    await mkdir(dirname(yamlFile), { recursive: true });
    await writeFile(yamlFile, addIconEntries(current, done));
    return {
      summary: `Ikony gotowe: ${done.join(', ')}.`,
      details,
      warnings: problems.map((p) => `Ikona pominięta: ${p}`),
      fileCosts,
    };
  },
};
