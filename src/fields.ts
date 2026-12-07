/** Which card fields a template uses, and how card data is checked against them. */
import type { Box, CardData, Layer, RowLayer } from './schema.ts';
import { RESERVED_CARD_KEYS, SRC_PLACEHOLDER_RE, srcPlaceholders } from './schema.ts';
import { markupIcons } from './markup.ts';
import { effectParts, flattenCard, structuredSources } from './structured.ts';
import type { StructuredField } from './schema.ts';

/**
 * How a layer uses a field. `path`: a `{field}` placeholder in an image `src`; `preset`: a
 * template `varsBy` field (never required).
 */
export type FieldKind = 'text' | 'markup' | 'image' | 'icon' | 'value' | 'list' | 'flag' | 'path' | 'preset';

/** Template `varsBy`: field -> field value -> vars. */
export type VarsBy = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;

export interface FieldUsage {
  kinds: Set<FieldKind>;
  /** Used by at least one layer without `when` or `optional`. */
  required: boolean;
}

/**
 * The card fields a template uses. Layout and look keys (`zones`, `grow`, `follow`, `fit`,
 * ...) add none: a zone colour comes from a var, which `varsBy` ties to a field.
 */
export function templateFields(layers: readonly Layer[], varsBy: VarsBy = {}): Map<string, FieldUsage> {
  const fields = new Map<string, FieldUsage>();
  const use = (name: string | undefined, kind: FieldKind, layer: Layer | null) => {
    if (name === undefined) return;
    const u = fields.get(name) ?? { kinds: new Set<FieldKind>(), required: false };
    u.kinds.add(kind);
    if (layer && kind !== 'flag' && !layer.optional && layer.when === undefined) u.required = true;
    fields.set(name, u);
  };
  for (const name of Object.keys(varsBy)) use(name, 'preset', null);
  for (const layer of layers) {
    use(layer.when, 'flag', layer);
    switch (layer.type) {
      case 'text':
        use(layer.field, 'text', layer);
        break;
      case 'richtext':
      case 'effects':
        use(layer.field, 'markup', layer);
        break;
      case 'art':
        use(layer.field, 'image', layer);
        break;
      case 'icon':
        use(layer.field, 'icon', layer);
        break;
      case 'badge':
        use(layer.field, 'value', layer);
        use(layer.iconField, 'icon', layer);
        break;
      case 'row':
        use(layer.field, 'list', layer);
        break;
      case 'image':
        for (const name of srcPlaceholders(layer.src)) use(name, 'path', layer);
        break;
    }
  }
  return fields;
}

/**
 * Replaces `{field}` placeholders in an image `src` with card values. `missing` lists the
 * placeholder fields without a usable value (absent, empty, a list or containing `/`).
 */
export function resolveSrc(src: string, card: CardData): { src: string; missing: string[] } {
  const missing: string[] = [];
  const out = src.replace(SRC_PLACEHOLDER_RE, (_, name: string) => {
    const value = card[name];
    if (!isPresent(value) || (typeof value !== 'string' && typeof value !== 'number') || String(value).includes('/')) {
      if (!missing.includes(name)) missing.push(name);
      return '';
    }
    return String(value);
  });
  return { src: out, missing };
}

/**
 * Vars chosen by the card's field values through the template's `varsBy`, applied in
 * `varsBy` order (a later field wins). A value without a preset adds a warning; an absent
 * field adds nothing. Card vars go on top of these (template vars < presets < card vars).
 */
export function presetVars(varsBy: VarsBy, card: CardData): { vars: Record<string, string>; warnings: string[] } {
  const vars: Record<string, string> = {};
  const warnings: string[] = [];
  for (const [field, presets] of Object.entries(varsBy)) {
    const value = card[field];
    if (!isPresent(value)) continue;
    const key = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null;
    const preset = key === null ? undefined : Object.hasOwn(presets, key) ? presets[key] : undefined;
    if (!preset) {
      const label = key === null ? 'a list' : `"${key}"`;
      warnings.push(`varsBy.${field}: no preset for ${label} (presets: ${Object.keys(presets).join(', ') || 'none'}); template vars used`);
      continue;
    }
    Object.assign(vars, preset);
  }
  return { vars, warnings };
}

/** Missing means: absent, null, empty string, false, an empty list or an empty map. 0 counts as present. */
export function isPresent(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export interface RowEntry {
  icon?: string;
  value?: string;
}

/**
 * Normalises a row field: `bolt` (icon), `wire|2` (badge), `{icon, value}`, or with a fixed
 * layer icon plain values (`2`) that become badge values.
 */
export function rowEntries(value: unknown, layer: Pick<RowLayer, 'icon'>): RowEntry[] {
  if (!Array.isArray(value)) return [];
  return value.map((item): RowEntry => {
    if (item !== null && typeof item === 'object') {
      const o = item as { icon?: string; value?: string | number };
      return { icon: o.icon ?? layer.icon, value: o.value === undefined ? undefined : String(o.value) };
    }
    const s = String(item);
    if (layer.icon) return { icon: layer.icon, value: s };
    const bar = s.indexOf('|');
    return bar < 0 ? { icon: s } : { icon: s.slice(0, bar), value: s.slice(bar + 1) };
  });
}

/** The size of a row's items (mm): `itemSize` or the cross size, smaller when `count` would not fit. */
export function rowItemSize(layer: Pick<RowLayer, 'box' | 'itemSize' | 'gap' | 'direction'>, count: number): number {
  const horizontal = layer.direction === 'horizontal';
  const [, , w, h] = layer.box;
  const size = layer.itemSize ?? (horizontal ? h : w);
  const fit = ((horizontal ? w : h) - (count - 1) * layer.gap) / count;
  return fit > 0 && fit < size ? Math.round(fit * 1e4) / 1e4 : size;
}

/**
 * Where a row's plate goes, relative to the layer box (mm): the items actually present
 * (`count`), laid out like the row's flexbox (`align` along the main axis, centred across
 * it, overflowing the box the same way), grown by the plate padding. Null for an empty row
 * or a row without a plate.
 */
export function rowPlateBox(layer: Pick<RowLayer, 'box' | 'itemSize' | 'gap' | 'align' | 'direction' | 'plate'>, count: number): Box | null {
  if (!layer.plate || count < 1) return null;
  const horizontal = layer.direction === 'horizontal';
  const [, , w, h] = layer.box;
  const main = horizontal ? w : h;
  const cross = horizontal ? h : w;
  const size = rowItemSize(layer, count);
  const length = count * size + (count - 1) * layer.gap;
  const start = layer.align === 'start' ? 0 : layer.align === 'end' ? main - length : (main - length) / 2;
  const across = (cross - size) / 2;
  const p = layer.plate.padding;
  const r = (n: number) => Math.round(n * 1e4) / 1e4;
  const along = [r(start - p), r(length + 2 * p)] as const;
  const side = [r(across - p), r(size + 2 * p)] as const;
  return horizontal ? [along[0], side[0], along[1], side[1]] : [side[0], along[0], side[1], along[1]];
}

export interface CardCheck {
  missingFields: string[];
  unknownFields: string[];
  /** Type problems: field name -> message. */
  invalidFields: { field: string; message: string }[];
  /** Icon names referenced by the card's data (markup, icon fields, rows). */
  iconsUsed: string[];
}

const ICON_NAME = /^[a-z][a-z0-9_-]*$/;

export interface CheckCardOptions {
  /** The template's `varsBy` (its fields count as used, never as required). */
  varsBy?: VarsBy;
  /** Do not report fields the template does not use (a back template sees the whole card). */
  ignoreUnknown?: boolean;
  /** The template's `structured` block: amount maps and effect lists are checked as they render. */
  structured?: Readonly<Record<string, StructuredField>>;
}

export function checkCard(layers: readonly Layer[], given: CardData, opts: CheckCardOptions = {}): CardCheck {
  const card = flattenCard(layers, opts.structured ?? {}, given).card;
  const fields = templateFields(layers, opts.varsBy);
  const missingFields: string[] = [];
  const unknownFields: string[] = [];
  const invalidFields: { field: string; message: string }[] = [];
  const icons = new Set<string>();

  for (const [name, usage] of fields) {
    const value = card[name];
    if (!isPresent(value)) {
      if (usage.required) missingFields.push(name);
      continue;
    }
    for (const kind of usage.kinds) {
      const bad = (message: string) => invalidFields.push({ field: name, message });
      switch (kind) {
        case 'text':
        case 'value':
          if (typeof value !== 'string' && typeof value !== 'number') bad('must be text or a number');
          break;
        case 'markup':
          // An effect list an `effects` layer draws (its icons are collected below).
          if (Array.isArray(value) && opts.structured?.[name]?.kind === 'effects') break;
          if (typeof value !== 'string' && typeof value !== 'number') bad('must be text');
          else markupIcons(String(value)).forEach((i) => icons.add(i));
          break;
        case 'image':
          if (typeof value !== 'string') bad('must be an image path');
          break;
        case 'icon':
          if (typeof value !== 'string' || !ICON_NAME.test(value)) bad('must be an icon name');
          else icons.add(value);
          break;
        case 'list': {
          if (!Array.isArray(value)) {
            bad('must be a list');
            break;
          }
          for (const layer of layers) {
            if (layer.type !== 'row' || layer.field !== name) continue;
            for (const entry of rowEntries(value, layer)) {
              if (!entry.icon || !ICON_NAME.test(entry.icon)) bad(`row item needs an icon name (got "${entry.icon ?? ''}")`);
              else icons.add(entry.icon);
            }
          }
          break;
        }
        case 'path':
          if (typeof value !== 'string' && typeof value !== 'number') bad('must be text or a number (used in an image path)');
          else if (String(value).includes('/')) bad('must not contain "/" (used in an image path)');
          break;
        case 'flag':
        case 'preset':
          break;
      }
    }
  }

  // Fields the `structured` block knows (data-only fields, sources of views) are not unknown.
  const known = new Set([...Object.keys(opts.structured ?? {}), ...structuredSources(opts.structured ?? {})]);
  for (const key of opts.ignoreUnknown ? [] : Object.keys(given)) {
    if ((RESERVED_CARD_KEYS as readonly string[]).includes(key)) continue;
    if (!fields.has(key) && !known.has(key)) unknownFields.push(key);
  }
  for (const layer of layers) {
    if (layer.type === 'effects') {
      for (const part of effectParts(opts.structured?.[layer.field], given[layer.field])) markupIcons(part.markup).forEach((i) => icons.add(i));
    }
    if (layer.type === 'icon' && layer.name) icons.add(layer.name);
    if (layer.type === 'badge' && layer.icon) icons.add(layer.icon);
    if (layer.type === 'row' && layer.icon) icons.add(layer.icon);
  }

  return { missingFields, unknownFields, invalidFields, iconsUsed: [...icons].sort() };
}
