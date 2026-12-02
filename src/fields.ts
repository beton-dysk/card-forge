/** Which card fields a template uses, and how card data is checked against them. */
import type { CardData, Layer, RowLayer } from './schema.ts';
import { RESERVED_CARD_KEYS } from './schema.ts';
import { markupIcons } from './markup.ts';

export type FieldKind = 'text' | 'markup' | 'image' | 'icon' | 'value' | 'list' | 'flag';

export interface FieldUsage {
  kinds: Set<FieldKind>;
  /** Used by at least one layer without `when` or `optional`. */
  required: boolean;
}

export function templateFields(layers: readonly Layer[]): Map<string, FieldUsage> {
  const fields = new Map<string, FieldUsage>();
  const use = (name: string | undefined, kind: FieldKind, layer: Layer) => {
    if (name === undefined) return;
    const u = fields.get(name) ?? { kinds: new Set<FieldKind>(), required: false };
    u.kinds.add(kind);
    if (kind !== 'flag' && !layer.optional && layer.when === undefined) u.required = true;
    fields.set(name, u);
  };
  for (const layer of layers) {
    use(layer.when, 'flag', layer);
    switch (layer.type) {
      case 'text':
        use(layer.field, 'text', layer);
        break;
      case 'richtext':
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
        break;
    }
  }
  return fields;
}

/** Missing means: absent, null, empty string, false or an empty list. 0 counts as present. */
export function isPresent(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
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

export interface CardCheck {
  missingFields: string[];
  unknownFields: string[];
  /** Type problems: field name -> message. */
  invalidFields: { field: string; message: string }[];
  /** Icon names referenced by the card's data (markup, icon fields, rows). */
  iconsUsed: string[];
}

const ICON_NAME = /^[a-z][a-z0-9_-]*$/;

export function checkCard(layers: readonly Layer[], card: CardData): CardCheck {
  const fields = templateFields(layers);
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
        case 'flag':
          break;
      }
    }
  }

  for (const key of Object.keys(card)) {
    if ((RESERVED_CARD_KEYS as readonly string[]).includes(key)) continue;
    if (!fields.has(key)) unknownFields.push(key);
  }
  for (const layer of layers) {
    if (layer.type === 'icon' && layer.name) icons.add(layer.name);
    if (layer.type === 'badge' && layer.icon) icons.add(layer.icon);
    if (layer.type === 'row' && layer.icon) icons.add(layer.icon);
  }

  return { missingFields, unknownFields, invalidFields, iconsUsed: [...icons].sort() };
}
