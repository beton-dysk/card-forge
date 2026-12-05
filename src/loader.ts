/** Loads and validates templates and decks from a Library. */
import { CardForgeError, type Problem } from './errors.ts';
import { checkCard, isPresent, resolveSrc } from './fields.ts';
import { dirname, joinPath, type FontFaceSource, type Library, type Origin } from './library.ts';
import {
  DeckSchema,
  STYLE_PLACEHOLDER,
  IconsFileSchema,
  IconMetricsSchema,
  SRC_PLACEHOLDER_RE,
  srcPlaceholders,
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
  /**
   * Image layer sources -> resolved image. Keys are `src` as written, or for a `src` with
   * `{field}` placeholders, every matching file's `src` with the values filled in.
   */
  images: ReadonlyMap<string, TemplateImage>;
  /** Zone masks of image layers: `mask` as written -> URL. */
  masks: ReadonlyMap<string, string>;
  reference?: { url: string; box: Box; opacity: number };
  fontFaces: FontFaceSource[];
  /** Non-fatal problems (e.g. a local font without a license file). */
  warnings: string[];
}

const DEFAULT_METRICS: IconMetrics = IconMetricsSchema.parse({});

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Library files matching an image `src` with `{field}` placeholders (each placeholder is one
 * path segment part without `/`; a repeated placeholder must match the same text), with the
 * `src` they correspond to.
 */
function placeholderMatches(lib: Library, dir: string, src: string): { src: string; path: string }[] {
  const pattern = joinPath(dir, src);
  const order: string[] = [];
  let re = '^';
  let last = 0;
  for (const m of pattern.matchAll(SRC_PLACEHOLDER_RE)) {
    re += escapeRe(pattern.slice(last, m.index));
    const at = order.indexOf(m[1]!);
    if (at < 0) {
      order.push(m[1]!);
      re += '([^/]+)';
    } else re += `\\${at + 1}`;
    last = m.index + m[0].length;
  }
  re += `${escapeRe(pattern.slice(last))}$`;
  const regex = new RegExp(re);
  const literal = pattern.slice(0, pattern.search(SRC_PLACEHOLDER_RE));
  const prefix = literal.slice(0, literal.lastIndexOf('/') + 1);
  const out: { src: string; path: string }[] = [];
  for (const path of lib.paths(prefix)) {
    const m = regex.exec(path);
    if (!m) continue;
    const values = new Map(order.map((name, i) => [name, m[i + 1]!]));
    out.push({ src: src.replace(SRC_PLACEHOLDER_RE, (_, name: string) => values.get(name)!), path });
  }
  return out;
}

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

  // Images: static sources must exist; sources with {field} placeholders load every matching file.
  const images = new Map<string, TemplateImage>();
  const addImage = async (src: string, path: string, inline: boolean | undefined) => {
    if (images.has(src)) return;
    const isSvg = path.endsWith('.svg');
    images.set(src, { url: lib.url(path), svg: (inline ?? isSvg) && isSvg ? sanitizeSvg(await lib.text(path)) : undefined });
  };
  for (const [i, layer] of def.layers.entries()) {
    if (layer.type !== 'image') continue;
    if (layer.inline && !layer.src.endsWith('.svg')) problems.push({ path: `layers[${i}].inline`, message: 'only SVG images can be inlined' });
    if (!srcPlaceholders(layer.src).length) {
      const path = joinPath(dir, layer.src);
      if (!lib.has(path)) problems.push({ path: `layers[${i}].src`, message: `image not found: ${path}` });
      else await addImage(layer.src, path, layer.inline);
      continue;
    }
    for (const { src, path } of placeholderMatches(lib, dir, layer.src)) await addImage(src, path, layer.inline);
  }
  // Zone masks of image layers: every mask must exist.
  const masks = new Map<string, string>();
  for (const [i, layer] of def.layers.entries()) {
    if (layer.type !== 'image') continue;
    for (const [j, zone] of layer.zones.entries()) {
      const path = joinPath(dir, zone.mask);
      if (!lib.has(path)) problems.push({ path: `layers[${i}].zones[${j}].mask`, message: `mask not found: ${path}` });
      else masks.set(zone.mask, lib.url(path));
    }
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
  return { id, dir, origin: lib.origin(file)!, def, layers, icons, images, masks, reference, fontFaces, warnings };
}

/* ------------------------------------------------------------------ decks */

export interface LoadedCard extends CardData {
  id: string;
  count: number;
  vars: Record<string, string>;
}

/** One visual style of a deck (deck.yaml `styles`). */
export interface DeckStyle {
  id: string;
  /** Name for the style switcher (the id when not given). */
  label: string;
  /** Template id of the style. */
  template: string;
}

export interface LoadDeckOptions {
  /** Style id for a deck with `styles` (default: `defaultStyle`, else the first style). */
  style?: string;
}

export interface LoadedDeck {
  id: string;
  dir: string;
  origin: Origin;
  def: DeckDef;
  /** Cards with deck defaults applied. Asset paths keep their `{style}` placeholder. */
  cards: LoadedCard[];
  lang: string;
  /** Active style id, or null for a deck without `styles`. */
  style: string | null;
  /** The deck's styles in file order; empty for a deck without `styles`. */
  styles: DeckStyle[];
  /** Template id of the active style (the deck's `template` for a deck without styles). */
  template: string;
  /** The deck's back (`defaults.back`, else `back`) with `{style}` replaced. */
  back: string | undefined;
  /** A card's back (its own `back`, else the deck's) with `{style}` replaced. */
  backOf: (card: CardData) => string | undefined;
  /** Replaces `{style}` in a path written in the deck with the active style id (no-op without styles). */
  assetPath: (path: string) => string;
  /** Resolves a path written in the deck (e.g. art/foo.png or art/{style}/foo.png) to a URL. */
  resolveAsset: (path: string) => string;
}

const isUrl = (path: string) => /^(?:[a-z]+:|\/\/)/i.test(path);

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The deck-wide back as written: `defaults.back`, else `back`. */
function deckBack(def: DeckDef): string | undefined {
  return nonEmpty(def.defaults.back) ?? nonEmpty(def.back);
}

/** A card's back as written (card `back`, which includes `defaults.back`, else the deck `back`). */
function cardBackSpec(def: DeckDef, card: CardData): string | undefined {
  return nonEmpty(card.back) ?? nonEmpty(def.back);
}

/** The styles of a deck definition, in file order. */
export function deckStyles(def: DeckDef): DeckStyle[] {
  return Object.entries(def.styles ?? {}).map(([id, s]) => ({ id, label: s.label ?? id, template: s.template ?? def.template! }));
}

export async function loadDeck(lib: Library, id: string, opts: LoadDeckOptions = {}): Promise<LoadedDeck> {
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
  const base: LoadedDeck = {
    id,
    dir,
    origin: lib.origin(file)!,
    def,
    cards,
    lang: def.lang,
    style: null,
    styles: deckStyles(def),
    template: def.template ?? '',
    back: deckBack(def),
    backOf: (card) => cardBackSpec(def, card),
    assetPath: (p) => p,
    resolveAsset: (p) => p,
  };
  return withStyle(lib, base, opts.style);
}

/**
 * The same deck in another style: template, `back` and asset resolution follow `style`
 * (default: the deck's `defaultStyle`, else its first style). Throws for an unknown style,
 * and for any style asked of a deck without `styles`.
 */
export function withStyle(lib: Library, deck: LoadedDeck, style?: string): LoadedDeck {
  const file = `${deck.dir}/deck.yaml`;
  let active: DeckStyle | null = null;
  if (deck.styles.length) {
    const wanted = style ?? deck.def.defaultStyle ?? deck.styles[0]!.id;
    active = deck.styles.find((s) => s.id === wanted) ?? null;
    if (!active) {
      throw new CardForgeError(file, [{ path: 'styles', message: `unknown style "${wanted}" (styles: ${deck.styles.map((s) => s.id).join(', ')})` }]);
    }
  } else if (style !== undefined) {
    throw new CardForgeError(file, [{ path: 'styles', message: `deck "${deck.id}" has no styles (asked for "${style}")` }]);
  }
  const id = active?.id;
  const assetPath = (path: string) => (id === undefined ? path : path.split(STYLE_PLACEHOLDER).join(id));
  const resolveAsset = (path: string) => {
    const resolved = assetPath(path);
    if (isUrl(resolved)) return resolved;
    const p = joinPath(deck.dir, resolved);
    return lib.has(p) ? lib.url(p) : resolved;
  };
  return {
    ...deck,
    style: active?.id ?? null,
    template: active?.template ?? deck.def.template!,
    back: mapOpt(deckBack(deck.def), assetPath),
    backOf: (card) => mapOpt(cardBackSpec(deck.def, card), assetPath),
    assetPath,
    resolveAsset,
  };
}

const mapOpt = <T, U>(v: T | undefined, f: (v: T) => U): U | undefined => (v === undefined ? undefined : f(v));

/** What a back (deck, `defaults` or card `back`, `{style}` already replaced) refers to. */
export type BackRef = { kind: 'template'; id: string } | { kind: 'image'; path: string; url: string };

/**
 * Resolves a back: a template id when `templates/<back>/template.yaml` exists, else an
 * image path relative to the deck directory (or a URL). Null when it is neither.
 */
export function resolveBack(lib: Library, deck: Pick<LoadedDeck, 'dir'>, back: string): BackRef | null {
  if (lib.has(`templates/${back}/template.yaml`)) return { kind: 'template', id: back };
  if (isUrl(back)) return { kind: 'image', path: back, url: back };
  const path = joinPath(deck.dir, back);
  return lib.has(path) ? { kind: 'image', path, url: lib.url(path) } : null;
}

/** Loads every back template the deck's cards use, in every style, keyed by template id. */
export async function loadBackTemplates(lib: Library, deck: LoadedDeck): Promise<Map<string, LoadedTemplate>> {
  const ids = new Set<string>();
  const variants = deck.styles.length ? deck.styles.map((s) => withStyle(lib, deck, s.id)) : [deck];
  for (const d of variants) {
    for (const card of d.cards) {
      const back = d.backOf(card);
      const ref = back === undefined ? null : resolveBack(lib, d, back);
      if (ref?.kind === 'template') ids.add(ref.id);
    }
  }
  const out = new Map<string, LoadedTemplate>();
  for (const id of [...ids].sort()) out.set(id, await loadTemplate(lib, id));
  return out;
}

/** Loads the template of every style of a deck, keyed by style id (each template once). */
export async function loadStyleTemplates(lib: Library, deck: LoadedDeck): Promise<Map<string, LoadedTemplate>> {
  const byId = new Map<string, Promise<LoadedTemplate>>();
  const out = new Map<string, LoadedTemplate>();
  for (const s of deck.styles) {
    let p = byId.get(s.template);
    if (!p) {
      p = loadTemplate(lib, s.template);
      byId.set(s.template, p);
    }
    out.set(s.id, await p);
  }
  return out;
}

/** Problems of one card against one template (front, or a back with `back: true`), unprefixed. */
function cardProblems(
  lib: Library,
  deck: LoadedDeck,
  template: LoadedTemplate,
  card: LoadedCard,
  back: boolean,
): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  const push = (field: string, message: string) => out.push({ field, message: back ? `${message} (back template ${template.id})` : message });
  const check = checkCard(template.layers, card, { varsBy: template.def.varsBy, ignoreUnknown: back, structured: template.def.structured });
  for (const f of check.missingFields) push(f, 'missing required field');
  for (const f of check.unknownFields) push(f, `unknown field (template ${template.id} does not use it)`);
  for (const f of check.invalidFields) push(f.field, f.message);
  for (const name of check.iconsUsed) {
    if (!template.icons.has(name)) push('', `unknown icon "${name}"`);
  }
  for (const layer of template.layers) {
    if (layer.type === 'art') {
      const value = card[layer.field];
      if (typeof value !== 'string' || !value) continue;
      const path = deck.assetPath(value);
      if (!isUrl(path) && !lib.has(joinPath(deck.dir, path))) push(layer.field, `art not found: ${joinPath(deck.dir, path)}`);
    } else if (layer.type === 'image') {
      const fields = srcPlaceholders(layer.src);
      if (!fields.length || (layer.when !== undefined && !isPresent(card[layer.when]))) continue;
      const { src, missing } = resolveSrc(layer.src, card);
      if (missing.length || template.images.has(src)) continue;
      push(fields[0]!, `image not found: ${joinPath(template.dir, src)}`);
    }
  }
  if (!back) {
    for (const name of Object.keys(card.vars)) {
      if (!(name in template.def.vars)) push(`vars.${name}`, `template ${template.id} has no var "${name}"`);
    }
  }
  return out;
}

/** `varsBy` presets that set vars the template does not declare in `vars`. */
function presetProblems(template: LoadedTemplate): Problem[] {
  const out: Problem[] = [];
  for (const [field, presets] of Object.entries(template.def.varsBy)) {
    for (const [value, vars] of Object.entries(presets)) {
      for (const name of Object.keys(vars)) {
        if (!(name in template.def.vars)) {
          out.push({ path: `varsBy.${field}.${value}.${name}`, message: `template ${template.id} has no var "${name}" (declare it in vars)` });
        }
      }
    }
  }
  return out;
}

/**
 * Problems of a deck's cards against its template (missing/unknown/invalid fields, art,
 * images, icons, vars, `varsBy` presets). Pass one template to check the deck's active
 * style, or a map of style id -> template (see loadStyleTemplates) to check every style.
 * Problem paths of a deck with styles start with `[<style>] `.
 *
 * With `backs` (see loadBackTemplates), every card's back is checked too: it must be a
 * template id or an image, and a back template's required fields must be in the card.
 */
export function validateDeck(
  lib: Library,
  deck: LoadedDeck,
  template: LoadedTemplate | ReadonlyMap<string, LoadedTemplate>,
  backs?: ReadonlyMap<string, LoadedTemplate>,
): Problem[] {
  if (!('layers' in template)) {
    if (!deck.styles.length) return [{ path: 'styles', message: 'got templates per style, but the deck has no styles' }];
    return deck.styles.flatMap((s): Problem[] => {
      const t = template.get(s.id);
      if (!t) return [{ path: `[${s.id}] template`, message: `template "${s.template}" of style "${s.id}" was not loaded` }];
      return validateDeck(lib, withStyle(lib, deck, s.id), t, backs);
    });
  }
  const problems: Problem[] = [];
  const prefix = deck.style === null ? '' : `[${deck.style}] `;
  const push = (path: string, message: string) => {
    if (!problems.some((p) => p.path === prefix + path && p.message === message)) problems.push({ path: prefix + path, message });
  };
  for (const p of presetProblems(template)) push(p.path, p.message);
  const checkedBacks = new Set<string>();
  deck.cards.forEach((card, i) => {
    const at = (field: string) => `cards[${i}]${field ? `.${field}` : ''} (${card.id})`;
    for (const p of cardProblems(lib, deck, template, card, false)) push(at(p.field), p.message);
    if (!backs) return;
    const back = deck.backOf(card);
    if (back === undefined) return;
    const own = nonEmpty(deck.def.cards[i]?.back) !== undefined;
    const where = own ? at('back') : nonEmpty(deck.def.defaults.back) !== undefined ? 'defaults.back' : 'back';
    const ref = resolveBack(lib, deck, back);
    if (!ref) {
      push(where, `"${back}" is neither a template id nor an image in ${deck.dir}/`);
      return;
    }
    if (ref.kind !== 'template') return;
    const t = backs.get(ref.id);
    if (!t) {
      push(where, `back template "${ref.id}" was not loaded`);
      return;
    }
    if (!checkedBacks.has(t.id)) {
      checkedBacks.add(t.id);
      for (const p of presetProblems(t)) push(`back(${t.id}).${p.path}`, p.message);
    }
    for (const p of cardProblems(lib, deck, t, card, true)) push(at(p.field), p.message);
  });
  if (deck.template !== template.id) {
    push('template', `deck uses template "${deck.template}", validated against "${template.id}"`);
  }
  return problems;
}

/** Loads a deck (in a style) with its template and throws if any card is invalid, in any style. */
export async function loadDeckWithTemplate(
  lib: Library,
  id: string,
  opts: LoadDeckOptions = {},
): Promise<{ deck: LoadedDeck; template: LoadedTemplate }> {
  const deck = await loadDeck(lib, id, opts);
  const template = await loadTemplate(lib, deck.template);
  const backs = await loadBackTemplates(lib, deck);
  const problems = validateDeck(lib, deck, deck.styles.length ? await loadStyleTemplates(lib, deck) : template, backs);
  if (problems.length) throw new CardForgeError(`${deck.dir}/deck.yaml`, problems);
  return { deck, template };
}
