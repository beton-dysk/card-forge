/** Loads and validates templates and decks from a Library. */
import { CardForgeError, type Problem } from './errors.ts';
import { checkCard } from './fields.ts';
import { dirname, joinPath, type FontFaceSource, type Library, type Origin } from './library.ts';
import {
  DeckSchema,
  IconsFileSchema,
  IconMetricsSchema,
  TemplateSchema,
  type Box,
  type CardData,
  type DeckDef,
  type IconMetrics,
  type Layer,
  type TemplateDef,
} from './schema.ts';
import { monochromeSvg, sanitizeSvg } from './svg.ts';
import { parseYamlWith } from './yaml.ts';

export interface Icon {
  name: string;
  /** Sanitised SVG markup (painted with currentColor unless keepColors). */
  svg: string;
  metrics: IconMetrics;
  origin: Origin;
}

export type IconSet = ReadonlyMap<string, Icon>;

export interface TemplateImage {
  url: string;
  /** SVG markup, for inline SVG images. */
  svg?: string;
}

export type ResolvedLayer = Layer & { id: string };

export interface LoadedTemplate {
  id: string;
  dir: string;
  origin: Origin;
  def: TemplateDef;
  /** Layers with ids filled in (`<type>-<index>` when not given). */
  layers: ResolvedLayer[];
  icons: IconSet;
  /** Image layer sources (as written in the template) -> resolved image. */
  images: ReadonlyMap<string, TemplateImage>;
  reference?: { url: string; box: Box; opacity: number };
  fontFaces: FontFaceSource[];
  /** Non-fatal problems (e.g. a local font without a license file). */
  warnings: string[];
}

const DEFAULT_METRICS: IconMetrics = IconMetricsSchema.parse({});

/** Loads every icon in `dir` (icons/*.svg plus optional icons.yaml metrics). */
export async function loadIcons(lib: Library, dir: string): Promise<Map<string, Icon>> {
  const icons = new Map<string, Icon>();
  const metaPath = `${dir}/icons.yaml`;
  const meta = lib.has(metaPath) ? parseYamlWith(metaPath, await lib.text(metaPath), IconsFileSchema) : {};
  for (const path of lib.paths(`${dir}/`)) {
    const m = /\/([a-z][a-z0-9_-]*)\.svg$/.exec(path);
    if (!m || dirname(path) !== dir) continue;
    const name = m[1]!;
    const metrics = meta[name] ?? DEFAULT_METRICS;
    let svg = sanitizeSvg(await lib.text(path));
    if (!metrics.keepColors) svg = monochromeSvg(svg);
    icons.set(name, { name, svg, metrics, origin: lib.origin(path)! });
  }
  for (const name of Object.keys(meta)) {
    if (!icons.has(name)) throw new CardForgeError(metaPath, [{ path: name, message: `no ${dir}/${name}.svg for these metrics` }]);
  }
  return icons;
}

let globalIconsCache: WeakMap<Library, Promise<Map<string, Icon>>> = new WeakMap();

function globalIcons(lib: Library): Promise<Map<string, Icon>> {
  let p = globalIconsCache.get(lib);
  if (!p) {
    p = loadIcons(lib, 'icons');
    globalIconsCache.set(lib, p);
  }
  return p;
}

/** Forgets cached global icons (e.g. after a hot reload). */
export function clearLoaderCache(): void {
  globalIconsCache = new WeakMap();
}

export async function loadTemplate(lib: Library, id: string): Promise<LoadedTemplate> {
  const dir = `templates/${id}`;
  const file = `${dir}/template.yaml`;
  if (!lib.has(file)) {
    throw new CardForgeError(file, [{ path: '', message: `template "${id}" not found (known: ${lib.templateIds().join(', ') || 'none'})` }]);
  }
  const def = parseYamlWith(file, await lib.text(file), TemplateSchema);
  const problems: Problem[] = [];
  const warnings: string[] = [];

  const layers: ResolvedLayer[] = def.layers.map((l, i) => ({ ...l, id: l.id ?? `${l.type}-${i}` }) as ResolvedLayer);

  // Icons: global icons/, overridden by templates/<id>/icons/.
  const icons = new Map(await globalIcons(lib));
  for (const [name, icon] of await loadIcons(lib, `${dir}/icons`)) icons.set(name, icon);

  // Static images.
  const images = new Map<string, TemplateImage>();
  for (const [i, layer] of def.layers.entries()) {
    if (layer.type !== 'image') continue;
    const path = joinPath(dir, layer.src);
    if (!lib.has(path)) {
      problems.push({ path: `layers[${i}].src`, message: `image not found: ${path}` });
      continue;
    }
    const isSvg = path.endsWith('.svg');
    const inline = layer.inline ?? isSvg;
    if (inline && !isSvg) problems.push({ path: `layers[${i}].inline`, message: 'only SVG images can be inlined' });
    images.set(layer.src, { url: lib.url(path), svg: inline && isSvg ? sanitizeSvg(await lib.text(path)) : undefined });
  }
  for (const [i, layer] of def.layers.entries()) {
    if ((layer.type === 'icon' && layer.name) || layer.type === 'badge' || layer.type === 'row') {
      const name = layer.type === 'icon' ? layer.name : layer.type === 'badge' ? layer.icon : layer.icon;
      if (name && !icons.has(name)) problems.push({ path: `layers[${i}]`, message: `unknown icon "${name}"` });
    }
  }

  // Reference picture (debug overlay only).
  let reference: LoadedTemplate['reference'];
  if (def.reference !== undefined) {
    const ref = typeof def.reference === 'string' ? { src: def.reference } : def.reference;
    const path = joinPath(dir, ref.src);
    if (!lib.has(path)) problems.push({ path: 'reference', message: `reference picture not found: ${path}` });
    else {
      reference = {
        url: lib.url(path),
        box: 'box' in ref && ref.box ? ref.box : [0, 0, def.size.width, def.size.height],
        opacity: ('opacity' in ref ? ref.opacity : undefined) ?? 0.5,
      };
    }
  }

  // Fonts: local woff2 files or the shared registry (fonts/fonts.yaml).
  const fontFaces: FontFaceSource[] = [];
  for (const [i, spec] of def.fonts.entries()) {
    if (spec.src) {
      const path = joinPath(dir, spec.src);
      if (!lib.has(path)) {
        problems.push({ path: `fonts[${i}].src`, message: `font file not found: ${path}` });
        continue;
      }
      const fdir = dirname(path);
      if (!lib.paths(`${fdir}/`).some((p) => dirname(p) === fdir && /\/(OFL|LICENSE)[^/]*$/i.test(p))) {
        warnings.push(`${file}: fonts[${i}]: no OFL.txt or LICENSE next to ${path}`);
      }
      fontFaces.push({ family: spec.family, weight: spec.weight, style: spec.style, url: lib.url(path), source: path });
      continue;
    }
    const faces = lib.fontFaces.filter((f) => f.family === spec.family && f.weight === spec.weight && f.style === spec.style);
    if (!faces.length && lib.fontFaces.length) {
      problems.push({
        path: `fonts[${i}]`,
        message: `font "${spec.family}" ${spec.weight} ${spec.style} is not available; add it to fonts/fonts.yaml or give \`src\``,
      });
    }
    fontFaces.push(...faces);
  }

  if (problems.length) throw new CardForgeError(file, problems);
  return { id, dir, origin: lib.origin(file)!, def, layers, icons, images, reference, fontFaces, warnings };
}

/* ------------------------------------------------------------------ decks */

export interface LoadedCard extends CardData {
  id: string;
  count: number;
  vars: Record<string, string>;
}

export interface LoadedDeck {
  id: string;
  dir: string;
  origin: Origin;
  def: DeckDef;
  /** Cards with deck defaults applied. */
  cards: LoadedCard[];
  lang: string;
  /** Resolves a path written in the deck (e.g. art/foo.png) to a URL. */
  resolveAsset: (path: string) => string;
}

export async function loadDeck(lib: Library, id: string): Promise<LoadedDeck> {
  const dir = `decks/${id}`;
  const file = `${dir}/deck.yaml`;
  if (!lib.has(file)) {
    throw new CardForgeError(file, [{ path: '', message: `deck "${id}" not found (known: ${lib.deckIds().join(', ') || 'none'})` }]);
  }
  const def = parseYamlWith(file, await lib.text(file), DeckSchema);
  const { vars: defaultVars, ...defaults } = def.defaults as { vars?: Record<string, string> };
  const cards = def.cards.map((c): LoadedCard => {
    const card = { ...defaults, ...c } as LoadedCard;
    card.vars = { ...(defaultVars ?? {}), ...(c.vars ?? {}) };
    return card;
  });
  const resolveAsset = (path: string) => {
    if (/^(?:[a-z]+:|\/\/)/i.test(path)) return path;
    const p = joinPath(dir, path);
    return lib.has(p) ? lib.url(p) : path;
  };
  return { id, dir, origin: lib.origin(file)!, def, cards, lang: def.lang, resolveAsset };
}

/** Problems of a deck's cards against its template (missing/unknown/invalid fields, art, icons). */
export function validateDeck(lib: Library, deck: LoadedDeck, template: LoadedTemplate): Problem[] {
  const problems: Problem[] = [];
  deck.cards.forEach((card, i) => {
    const at = (field: string) => `cards[${i}]${field ? `.${field}` : ''} (${card.id})`;
    const check = checkCard(template.layers, card);
    for (const f of check.missingFields) problems.push({ path: at(f), message: 'missing required field' });
    for (const f of check.unknownFields) problems.push({ path: at(f), message: `unknown field (template ${template.id} does not use it)` });
    for (const f of check.invalidFields) problems.push({ path: at(f.field), message: f.message });
    for (const name of check.iconsUsed) {
      if (!template.icons.has(name)) problems.push({ path: at(''), message: `unknown icon "${name}"` });
    }
    for (const layer of template.layers) {
      if (layer.type !== 'art') continue;
      const value = card[layer.field];
      if (typeof value === 'string' && value && !/^(?:[a-z]+:|\/\/)/i.test(value) && !lib.has(joinPath(deck.dir, value))) {
        problems.push({ path: at(layer.field), message: `art not found: ${joinPath(deck.dir, value)}` });
      }
    }
    for (const name of Object.keys(card.vars)) {
      if (!(name in template.def.vars)) problems.push({ path: at(`vars.${name}`), message: `template ${template.id} has no var "${name}"` });
    }
  });
  if (deck.def.template !== template.id) {
    problems.push({ path: 'template', message: `deck uses template "${deck.def.template}", validated against "${template.id}"` });
  }
  return problems;
}

/** Loads a deck with its template and throws if any card is invalid. */
export async function loadDeckWithTemplate(lib: Library, id: string): Promise<{ deck: LoadedDeck; template: LoadedTemplate }> {
  const deck = await loadDeck(lib, id);
  const template = await loadTemplate(lib, deck.def.template);
  const problems = validateDeck(lib, deck, template);
  if (problems.length) throw new CardForgeError(`${deck.dir}/deck.yaml`, problems);
  return { deck, template };
}
