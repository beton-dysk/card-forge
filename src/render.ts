/** Renders a card from a loaded template and card data into a scalable DOM element. */
import { cardTemplate } from './card-size.ts';
import { BASE_CSS, cssValue, injectStyle, templateCss } from './css.ts';
import { checkCard, isPresent, presetVars, resolveSrc, rowEntries, rowItemSize, rowPlateBox } from './fields.ts';
import { fitSlot, measureSlot, type FitContext } from './fit.ts';
import { growAnchors, growBox, layoutBoxes, sameBox } from './grow.ts';
import { ensureFonts } from './fonts.ts';
import type { Icon, LoadedTemplate, ResolvedLayer } from './loader.ts';
import { parseFlow, type FlowItem, type Piece } from './markup.ts';
import { choiceLabel, effectParts, flattenCard, labelMarkup } from './structured.ts';
import { srcPlaceholders, type Box, type CardData, type ImageLayer, type RowLayer, type Zone } from './schema.ts';
import { preserveAspectRatioFor, prefixSvgIds, setSvgRootAttributes } from './svg.ts';
import { mm, modeGeometry, round, type RenderMode } from './units.ts';

export interface RenderOptions {
  mode?: RenderMode;
  /** Language for hyphenation (BCP 47); default pl. */
  lang?: string;
  /** Resolves art paths written in the deck to URLs. */
  resolveAsset?: (path: string) => string;
  /** Opacity of the reference picture in debug mode (0..1). */
  referenceOpacity?: number;
  /**
   * Render the template as the back of `card`: fields the template does not use are not
   * reported, and the card's own `vars` (meant for its front) are not applied.
   */
  back?: boolean;
}

export interface RenderReport {
  template: string;
  card?: string;
  overflows: { layer: string; field?: string }[];
  missingFields: string[];
  unknownFields: string[];
  missingIcons: string[];
  warnings: string[];
}

export interface RenderedCard {
  element: HTMLElement;
  /** Resolves after fonts, images and text fitting are done. */
  ready: Promise<RenderReport>;
}

let instance = 0;

interface Ctx {
  doc: Document;
  template: LoadedTemplate;
  card: CardData;
  /** The card as given: `effects` layers draw effect lists from it. */
  given: CardData;
  report: RenderReport;
  prefix: string;
  resolveAsset: (path: string) => string;
  /** Mask URLs of the rendered zones (preloaded before `ready`). */
  masks: Set<string>;
}

function iconElement(ctx: Ctx, name: string, cls = 'cf-icon'): HTMLElement {
  const el = ctx.doc.createElement('span');
  el.className = cls;
  el.setAttribute('aria-hidden', 'true');
  const icon: Icon | undefined = ctx.template.icons.get(name);
  if (!icon) {
    if (!ctx.report.missingIcons.includes(name)) ctx.report.missingIcons.push(name);
    el.classList.add('cf-icon-missing');
    el.title = `missing icon: ${name}`;
    return el;
  }
  el.dataset.icon = name;
  if (icon.metrics.scale !== 1) el.style.setProperty('--icon-scale', String(icon.metrics.scale));
  if (icon.metrics.baseline !== -0.14) el.style.setProperty('--icon-baseline', String(icon.metrics.baseline));
  el.innerHTML = svgMarkup(ctx, icon.svg);
  return el;
}

function svgMarkup(ctx: Ctx, svg: string): string {
  return /\sid\s*=/.test(svg) ? prefixSvgIds(svg, `${ctx.prefix}-${instance++}-`) : svg;
}

function markClasses(piece: Piece): string {
  return piece.marks.map((m) => (m === 'bold' ? 'cf-b' : m === 'italic' ? 'cf-i' : 'cf-kw')).join(' ');
}

function renderPiece(ctx: Ctx, piece: Piece): Node {
  let node: Node;
  if (piece.kind === 'text') node = ctx.doc.createTextNode(piece.text);
  else {
    const icon = iconElement(ctx, piece.name);
    if (piece.kind === 'badge') {
      const label = ctx.doc.createElement('span');
      label.className = 'cf-badge-label';
      label.textContent = piece.label;
      icon.append(label);
      icon.classList.add('cf-icon-badge');
    }
    node = icon;
  }
  if (!piece.marks.length) return node;
  const span = ctx.doc.createElement('span');
  span.className = markClasses(piece);
  span.append(node);
  return span;
}

function renderFlowItems(ctx: Ctx, items: FlowItem[], parent: HTMLElement): void {
  for (const item of items) {
    if (item.kind === 'break') parent.append(ctx.doc.createElement('br'));
    else if (item.kind === 'nowrap') {
      const span = ctx.doc.createElement('span');
      span.className = 'cf-nowrap';
      for (const p of item.pieces) span.append(renderPiece(ctx, p));
      parent.append(span);
    } else parent.append(renderPiece(ctx, item));
  }
}

const BULLET = /^•[ \t ]+/;

/**
 * Renders one rich-text paragraph. A paragraph that starts with `• ` becomes a bullet item:
 * the mark sits in its own fixed-width box and wrapped lines hang under the first word.
 */
function renderParagraph(ctx: Ctx, items: FlowItem[], p: HTMLElement): void {
  const first = items[0];
  if (first?.kind === 'text' && BULLET.test(first.text)) {
    const rest = first.text.replace(BULLET, '');
    p.classList.add('cf-bullet');
    const mark = ctx.doc.createElement('span');
    mark.className = 'cf-bullet-mark';
    mark.textContent = '•';
    p.append(mark);
    items = rest ? [{ ...first, text: rest }, ...items.slice(1)] : items.slice(1);
  }
  renderFlowItems(ctx, items, p);
}

function positionLayer(el: HTMLElement, layer: Pick<ResolvedLayer, 'box' | 'rotate' | 'opacity'>): void {
  const [x, y, w, h] = layer.box;
  el.style.left = mm(x);
  el.style.top = mm(y);
  el.style.width = mm(w);
  el.style.height = mm(h);
  if (layer.rotate) el.style.transform = `rotate(${round(layer.rotate)}deg)`;
  if (layer.opacity !== 1) el.style.opacity = String(layer.opacity);
}

function valueText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

/** CSS mask-size matching an image layer's fit, so the mask lines up with the image. */
const MASK_SIZE: Record<ImageLayer['fit'], string> = { cover: 'cover', contain: 'contain', fill: '100% 100%' };

const cssUrl = (url: string) => `url("${url.replace(/["\\\n\r]/g, (c) => encodeURIComponent(c))}")`;

/** A zone of an image layer: its colour painted through the mask, blended with the image. */
function zoneElement(ctx: Ctx, layer: ImageLayer, zone: Zone): HTMLElement {
  const el = ctx.doc.createElement('div');
  el.className = 'cf-zone';
  el.dataset.mask = zone.mask;
  const url = ctx.template.masks.get(zone.mask)!;
  ctx.masks.add(url);
  el.style.background = cssValue(zone.color);
  el.style.setProperty('mask-image', cssUrl(url));
  el.style.setProperty('mask-size', MASK_SIZE[layer.fit]);
  el.style.setProperty('mask-mode', zone.maskMode);
  if (zone.blend !== 'normal') el.style.mixBlendMode = zone.blend;
  if (zone.opacity !== 1) el.style.opacity = String(zone.opacity);
  return el;
}

/** Places (or re-places) a row's plate behind the items present, for the row's current box. */
function placeRowPlate(plate: HTMLElement, layer: RowLayer, count: number): void {
  const box = rowPlateBox(layer, count);
  if (!box) return;
  const [x, y, w, h] = box;
  Object.assign(plate.style, { left: mm(x), top: mm(y), width: mm(w), height: mm(h) });
}

interface FitJob {
  slot: HTMLElement;
  layer: ResolvedLayer & { type: 'text' | 'richtext' | 'effects' };
}

/** Line height of an effects layer (em of the icon size). */
const EFFECTS_LINE = 1.15;
/** Effect graphics may shrink to this part of their largest size. */
const EFFECTS_MIN_SCALE = 0.1;

/**
 * Content of an effects layer: drawn effects share a paragraph (each kept together while it
 * fits a line), an effect without a graphic is a paragraph of its own.
 */
function renderEffects(ctx: Ctx, parts: ReturnType<typeof effectParts>, inner: HTMLElement): void {
  let row: HTMLElement | null = null;
  for (const part of parts) {
    const paragraphs = parseFlow(part.markup).paragraphs;
    if (!part.graphic) {
      row = null;
      for (const para of paragraphs) {
        const p = ctx.doc.createElement('p');
        p.className = 'cf-effect-text';
        renderFlowItems(ctx, para, p);
        inner.append(p);
      }
      continue;
    }
    if (!row) {
      row = ctx.doc.createElement('p');
      inner.append(row);
    } else row.append(' ');
    const span = ctx.doc.createElement('span');
    span.className = 'cf-effect';
    for (const para of paragraphs) renderFlowItems(ctx, para, span);
    row.append(span);
  }
}

function renderLayer(ctx: Ctx, layer: ResolvedLayer, fitJobs: FitJob[]): HTMLElement | null {
  const { doc, card, template } = ctx;
  const el = doc.createElement('div');
  el.className = `cf-layer cf-${layer.type === 'icon' ? 'icon-layer' : layer.type}`;
  el.dataset.layer = layer.id;
  positionLayer(el, layer);

  switch (layer.type) {
    case 'image': {
      let src = layer.src;
      if (srcPlaceholders(src).length) {
        const resolved = resolveSrc(src, card);
        // Missing or invalid placeholder fields are reported by checkCard.
        if (resolved.missing.length) return null;
        src = resolved.src;
        if (!template.images.has(src)) {
          ctx.report.warnings.push(`image not found: ${template.dir}/${src} (layer ${layer.id})`);
          return null;
        }
        el.dataset.src = src;
      }
      const img = template.images.get(src)!;
      if (img.svg) {
        el.innerHTML = svgMarkup(
          ctx,
          setSvgRootAttributes(img.svg, { width: '100%', height: '100%', preserveAspectRatio: preserveAspectRatioFor(layer.fit) }),
        );
      } else {
        const im = doc.createElement('img');
        im.src = img.url;
        im.alt = '';
        im.draggable = false;
        im.style.objectFit = layer.fit;
        el.append(im);
      }
      if (layer.zones.length) {
        el.classList.add('cf-has-zones');
        for (const zone of layer.zones) el.append(zoneElement(ctx, layer, zone));
      }
      return el;
    }
    case 'art': {
      const value = card[layer.field];
      if (!isPresent(value)) return null;
      const im = doc.createElement('img');
      im.src = ctx.resolveAsset(String(value));
      im.alt = '';
      im.draggable = false;
      im.style.objectFit = layer.fit;
      im.style.objectPosition = `${round(layer.focus[0] * 100, 2)}% ${round(layer.focus[1] * 100, 2)}%`;
      el.append(im);
      el.dataset.field = layer.field;
      return el;
    }
    case 'text':
    case 'richtext': {
      const value = card[layer.field];
      if (!isPresent(value)) return null;
      el.className = `cf-layer cf-text cf-s-${layer.style}`;
      el.dataset.field = layer.field;
      el.dataset.kind = layer.type;
      el.dataset.valign = layer.valign;
      if (layer.align) el.style.textAlign = layer.align;
      const inner = doc.createElement('div');
      inner.className = 'cf-text-inner';
      const label = choiceLabel(template.def.structured[layer.field], value);
      if (layer.type === 'text') inner.textContent = label ?? valueText(value);
      else {
        for (const para of parseFlow(label === undefined ? valueText(value) : labelMarkup(label)).paragraphs) {
          const p = doc.createElement('p');
          renderParagraph(ctx, para, p);
          inner.append(p);
        }
      }
      el.append(inner);
      fitJobs.push({ slot: el, layer });
      return el;
    }
    case 'effects': {
      const value = ctx.given[layer.field];
      if (!isPresent(value)) return null;
      const parts = effectParts(template.def.structured[layer.field], value);
      if (!parts.length) return null;
      el.className = `cf-layer cf-text cf-effects${layer.style ? ` cf-s-${layer.style}` : ''}`;
      el.dataset.field = layer.field;
      el.dataset.kind = layer.type;
      el.dataset.valign = layer.valign;
      el.style.textAlign = layer.align ?? 'center';
      if (layer.color) el.style.color = cssValue(layer.color);
      // The largest icon size; fitting shrinks it (--fit), which also rewraps the icons.
      const [, , w, h] = layer.box;
      el.style.setProperty('--cf-size', String(round(layer.size ?? Math.min(w, h) / EFFECTS_LINE)));
      el.style.lineHeight = String(EFFECTS_LINE);
      const inner = doc.createElement('div');
      inner.className = 'cf-text-inner';
      renderEffects(ctx, parts, inner);
      el.append(inner);
      fitJobs.push({ slot: el, layer });
      return el;
    }
    case 'icon': {
      const name = layer.name ?? valueText(card[layer.field!]);
      if (!name) return null;
      if (layer.color) el.style.color = cssValue(layer.color);
      const icon = iconElement(ctx, name);
      el.append(...icon.childNodes);
      if (icon.classList.contains('cf-icon-missing')) el.classList.add('cf-icon-missing');
      if (layer.field) el.dataset.field = layer.field;
      return el;
    }
    case 'badge': {
      const value = card[layer.field];
      if (!isPresent(value)) return null;
      const name = layer.icon ?? valueText(card[layer.iconField!]);
      const icon = iconElement(ctx, name);
      el.append(...(icon.classList.contains('cf-icon-missing') ? [] : icon.childNodes));
      if (layer.color) el.style.color = cssValue(layer.color);
      const v = doc.createElement('span');
      v.className = `cf-badge-value cf-s-${layer.style}`;
      v.textContent = choiceLabel(template.def.structured[layer.field], value) ?? valueText(value);
      el.append(v);
      el.dataset.field = layer.field;
      return el;
    }
    case 'row': {
      const entries = rowEntries(card[layer.field], layer);
      if (!entries.length) return null;
      const horizontal = layer.direction === 'horizontal';
      const size = rowItemSize(layer, entries.length);
      el.style.flexDirection = horizontal ? 'row' : 'column';
      el.style.gap = mm(layer.gap);
      el.style.justifyContent = layer.align === 'start' ? 'flex-start' : layer.align === 'end' ? 'flex-end' : 'center';
      if (layer.color) el.style.color = cssValue(layer.color);
      if (layer.plate) {
        // Absolutely positioned, so it stays out of the flex layout; items paint above it.
        const plate = doc.createElement('div');
        plate.className = 'cf-row-plate';
        placeRowPlate(plate, layer, entries.length);
        plate.style.background = cssValue(layer.plate.color);
        if (layer.plate.radius) plate.style.borderRadius = mm(layer.plate.radius);
        if (layer.plate.stroke) plate.style.border = `${mm(layer.plate.strokeWidth ?? 0.25)} solid ${cssValue(layer.plate.stroke)}`;
        el.append(plate);
      }
      for (const entry of entries) {
        const item = doc.createElement('div');
        item.className = 'cf-row-item';
        item.style.width = mm(size);
        item.style.height = mm(size);
        const icon = iconElement(ctx, entry.icon ?? '');
        if (!icon.classList.contains('cf-icon-missing')) item.append(...icon.childNodes);
        else item.classList.add('cf-icon-missing');
        if (entry.icon) item.dataset.icon = entry.icon;
        if (entry.value !== undefined) {
          const v = doc.createElement('span');
          v.className = `cf-badge-value${layer.style ? ` cf-s-${layer.style}` : ''}`;
          v.textContent = entry.value;
          item.append(v);
        }
        el.append(item);
      }
      el.dataset.field = layer.field;
      el.dataset.items = String(entries.length);
      return el;
    }
  }
}

function guide(doc: Document, cls: string, box?: [number, number, number, number]): HTMLElement {
  const el = doc.createElement('div');
  el.className = `cf-guide ${cls}`;
  if (box) {
    el.style.left = mm(box[0]);
    el.style.top = mm(box[1]);
    el.style.width = mm(box[2]);
    el.style.height = mm(box[3]);
  }
  return el;
}

/** Builds the debug overlay: reference picture, bleed/trim/safe guides and labelled slot boxes. */
function debugOverlay(ctx: Ctx, offset: number, slots: Map<string, HTMLElement>): HTMLElement {
  const { doc, template } = ctx;
  const { width, height } = template.def.size;
  const safe = template.def.safe;
  const overlay = doc.createElement('div');
  overlay.className = 'cf-debug-layer';

  const area = doc.createElement('div');
  area.className = 'cf-debug-layer cf-debug-area';
  area.style.inset = 'auto';
  area.style.left = mm(offset);
  area.style.top = mm(offset);
  area.style.width = mm(width);
  area.style.height = mm(height);

  if (template.reference) {
    const ref = doc.createElement('div');
    ref.className = 'cf-reference';
    const [x, y, w, h] = template.reference.box;
    Object.assign(ref.style, { left: mm(x), top: mm(y), width: mm(w), height: mm(h) });
    const img = doc.createElement('img');
    img.src = template.reference.url;
    img.alt = '';
    ref.append(img);
    area.append(ref);
  }
  overlay.append(guide(doc, 'cf-guide-bleed'));
  area.append(guide(doc, 'cf-guide-trim', [0, 0, width, height]));
  if (safe > 0) area.append(guide(doc, 'cf-guide-safe', [safe, safe, width - 2 * safe, height - 2 * safe]));
  for (const layer of template.layers) {
    const zones = layer.type === 'image' ? layer.zones : [];
    if (layer.type === 'image' && !zones.length && !layer.follow) continue;
    const box = doc.createElement('div');
    box.className = 'cf-slot-box';
    box.dataset.layer = layer.id;
    positionLayer(box, { ...layer, opacity: 1 });
    if (!slots.has(layer.id)) box.style.opacity = '0.45';
    const parts = ['field' in layer && layer.field ? `${layer.id} · ${layer.field}` : layer.id];
    if ('grow' in layer && layer.grow) parts.push(`grow ${layer.grow.axis}`);
    if (layer.follow) parts.push(`↳ ${layer.follow.layer}`);
    if (zones.length) {
      box.classList.add('cf-slot-zones');
      box.dataset.zones = String(zones.length);
      parts.push(`zones: ${zones.map((z) => `${z.mask} → ${z.color}`).join(', ')}`);
    }
    const label = doc.createElement('span');
    label.textContent = parts.join(' · ');
    box.append(label);
    area.append(box);
  }
  overlay.append(area);
  return overlay;
}

/**
 * Debug mode: marks the designed box of a layer whose layout changed (`data-moved`) and
 * draws the box it got, dashed: orange for a grown box, purple for a follower.
 */
function debugLayoutBox(root: HTMLElement, layer: ResolvedLayer, box: Box, grown: boolean): void {
  const area = root.querySelector('.cf-debug-area');
  if (!area) return;
  for (const el of area.querySelectorAll<HTMLElement>('.cf-slot-box')) {
    if (el.dataset.layer === layer.id) el.dataset.moved = '';
  }
  const doc = root.ownerDocument;
  const el = doc.createElement('div');
  el.className = `cf-slot-box ${grown ? 'cf-slot-grown' : 'cf-slot-follow'}`;
  el.dataset.layer = layer.id;
  positionLayer(el, { box, rotate: layer.rotate, opacity: 1 });
  const label = doc.createElement('span');
  label.textContent = grown ? `${layer.id} ↔` : `${layer.id} ↳ ${layer.follow?.layer ?? ''}`;
  el.append(label);
  area.append(el);
}

/**
 * Renders a card. The element can be inserted anywhere and scales with its width;
 * `ready` resolves after fonts, images and text fitting with a render report.
 */
export function renderCard(loaded: LoadedTemplate, given: CardData, opts: RenderOptions = {}): RenderedCard {
  const doc = document;
  // A template with `heightField` gives every card its own size.
  const template = cardTemplate(loaded, given);
  // Amount maps and effect lists become row items or markup first (template `structured`).
  const flat = flattenCard(template.layers, template.def.structured, given);
  const card = flat.card;
  const mode = opts.mode ?? 'trim';
  const lang = opts.lang ?? 'pl';
  injectStyle('cf-base', BASE_CSS, doc);
  injectStyle(`template:${template.id}`, templateCss(template.id, template.def), doc);

  const check = checkCard(template.layers, given, { varsBy: template.def.varsBy, ignoreUnknown: opts.back, structured: template.def.structured });
  const presets = presetVars(template.def.varsBy, card);
  const report: RenderReport = {
    template: template.id,
    card: typeof card.id === 'string' ? card.id : undefined,
    overflows: [],
    missingFields: check.missingFields,
    unknownFields: check.unknownFields,
    missingIcons: [],
    warnings: [...template.warnings, ...flat.warnings, ...check.invalidFields.map((f) => `field ${f.field}: ${f.message}`), ...presets.warnings],
  };
  // Precedence: template vars (template CSS) < varsBy presets < card vars (inline on the root).
  const vars: Record<string, string> = { ...presets.vars, ...(opts.back ? {} : (card.vars ?? {})) };
  const ctx: Ctx = {
    doc,
    template,
    card,
    given,
    report,
    prefix: `cf${(instance++).toString(36)}`,
    resolveAsset: opts.resolveAsset ?? ((p) => p),
    masks: new Set(),
  };

  const { width, height } = template.def.size;
  const geo = modeGeometry({ width, height, bleed: template.def.bleed }, mode);
  const root = doc.createElement('div');
  root.className = 'cf-card';
  root.dataset.mode = mode;
  root.dataset.cfTemplate = template.id;
  if (report.card) root.dataset.card = report.card;
  root.lang = lang;
  const props: Record<string, string> = {
    '--cf-total-w': String(geo.totalWidth),
    '--cf-total-h': String(geo.totalHeight),
    '--cf-w': String(width),
    '--cf-h': String(height),
    '--cf-offset': String(geo.offset),
    '--cf-radius': String(template.def.radius),
  };
  for (const [k, v] of Object.entries(vars)) props[`--${k}`] = cssValue(String(v));
  if (opts.referenceOpacity !== undefined) props['--cf-ref-opacity'] = String(opts.referenceOpacity);
  for (const [k, v] of Object.entries(props)) root.style.setProperty(k, v);
  const varStyle = Object.entries(vars)
    .map(([k, v]) => `--${k}: ${cssValue(String(v))}`)
    .join('; ');

  const canvas = doc.createElement('div');
  canvas.className = 'cf-canvas';
  const trim = doc.createElement('div');
  trim.className = 'cf-trim';
  canvas.append(trim);
  root.append(canvas);

  const fitJobs: FitJob[] = [];
  const slots = new Map<string, HTMLElement>();
  for (const layer of template.layers) {
    if (layer.when !== undefined && !isPresent(card[layer.when])) continue;
    const el = renderLayer(ctx, layer, fitJobs);
    if (el) {
      if (layer.follow || ('grow' in layer && layer.grow)) el.dataset.cfLayout = '';
      trim.append(el);
      slots.set(layer.id, el);
    }
  }
  if (mode === 'debug') canvas.append(debugOverlay(ctx, geo.offset, slots));
  const needsLayout = template.layers.some((l) => l.follow || ('grow' in l && l.grow));
  if (fitJobs.length || needsLayout) root.dataset.fitting = '';

  const ready = (async () => {
    try {
      return await finish();
    } finally {
      delete root.dataset.fitting;
    }
  })();

  async function finish(): Promise<RenderReport> {
    report.warnings.push(...(await ensureFonts(template.fontFaces, doc)));
    // Zone masks are CSS images: load them too, so exports never catch a card without its colours.
    const masks = [...ctx.masks].map((url) => {
      const im = doc.createElement('img');
      im.src = url;
      return im;
    });
    await Promise.all(
      [...root.querySelectorAll('img'), ...masks].map((img) =>
        img.decode().catch(() => report.warnings.push(`image failed to load: ${img.getAttribute('src')}`)),
      ),
    );
    const fitCtx: FitContext = { templateId: template.id, lang, rootStyle: varStyle };
    if (needsLayout) layout(fitCtx);
    for (const { slot, layer } of fitJobs) {
      let result;
      if (layer.type === 'effects') result = fitSlot(slot, fitCtx, EFFECTS_MIN_SCALE);
      else {
        const size = template.def.styles[layer.style]!.size!;
        const minScale = layer.fit.min !== undefined ? layer.fit.min / size : 0.6;
        result = fitSlot(slot, fitCtx, minScale, layer.maxLines, layer.fit.mode === 'shrink');
      }
      if (result.scale !== 1) slot.style.setProperty('--fit', String(result.scale));
      if (result.overflow) {
        slot.dataset.overflow = '';
        root.querySelector(`.cf-slot-box[data-layer="${layer.id}"]`)?.setAttribute('data-overflow', '');
        report.overflows.push({ layer: layer.id, field: layer.field });
        console.warn(`card-forge: ${template.id}/${report.card ?? '?'}: text in "${layer.id}" does not fit`);
      }
    }
    return report;
  }

  /** Grows boxes to their content and moves their followers, before text fitting. */
  function layout(fitCtx: FitContext): void {
    const boxes = layoutBoxes(template.layers, (layer, box) => {
      const el = slots.get(layer.id);
      if (!el || !('grow' in layer) || !layer.grow) return null;
      const anchors =
        layer.type === 'badge'
          ? growAnchors(layer.grow, 'center', 'middle')
          : growAnchors(layer.grow, layer.align ?? template.def.styles[layer.style]?.align, layer.valign);
      return growBox(box, layer.grow, anchors, (width) => measureSlot(el, fitCtx, width));
    });
    for (const layer of template.layers) {
      const box = boxes.get(layer.id)!;
      const el = slots.get(layer.id);
      if (!el || sameBox(box, layer.box)) continue;
      positionLayer(el, { ...layer, box });
      const plate = layer.type === 'row' ? el.querySelector<HTMLElement>(':scope > .cf-row-plate') : null;
      if (plate && layer.type === 'row') placeRowPlate(plate, { ...layer, box }, Number(el.dataset.items));
      if (mode === 'debug') debugLayoutBox(root, layer, box, 'grow' in layer && !!layer.grow);
    }
  }

  return { element: root, ready };
}
