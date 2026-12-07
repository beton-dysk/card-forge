/**
 * Structured card values (template `structured`, see src/schema.ts): amount maps and effect
 * lists become what a layer can show, before a card is checked or rendered.
 *
 *   amounts  {coin: 3, wood: 2}  -> row items [coin|3, wood, wood] (a row layer shows the field)
 *                                -> markup ":coin|3: :wood|2:"   (any other layer)
 *   effects  [{type, ...params}] -> markup, one paragraph per effect, from the effect type's
 *                                   `text`: `{param}` placeholders become the parameter values
 *                                   (numbers and text as written, values as `:icon:`, amounts
 *                                   as `:icon|n:`, alternatives of amounts joined with " / ")
 *
 * A count of 1 is the bare icon. A row draws a count as that many icons; money (`numbered`,
 * default: coin icons) and counts that are not whole or above MAX_REPEAT stay one icon with a
 * number. An amount map without a `structured` entry still renders,
 * every key being its own icon name.
 *
 * Views (keys that are not card fields): `amounts` with `from` shows part of another field's
 * amounts (`only` / `without` keys), `count` one count of it as a number (absent when 0).
 * `data` fields are left as they are (no layer shows them).
 */
import type { CardData, Layer, StructuredEffect, StructuredField, StructuredParam } from './schema.ts';
import { EFFECT_PLACEHOLDER_RE, RESERVED_CARD_KEYS } from './schema.ts';

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** An amount map: a plain object whose values are all numbers. */
export function isAmounts(value: unknown): value is Record<string, number> {
  return isPlain(value) && Object.values(value).every((n) => typeof n === 'number');
}

/** Amounts as `[icon, count]` pairs, zero and negative counts left out. */
export function amountEntries(value: unknown, icons: Readonly<Record<string, string>> = {}): [string, number][] {
  if (!isPlain(value)) return [];
  const out: [string, number][] = [];
  for (const [key, n] of Object.entries(value)) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) continue;
    out.push([icons[key] ?? key, n]);
  }
  return out;
}

/** Largest count a row draws as repeated icons. */
export const MAX_REPEAT = 10;

/** Icons that stay one icon with a number when a template does not list its own (`numbered`). */
export const NUMBERED_ICONS: readonly string[] = ['coin', 'coins', 'moneta', 'monety'];

/** Amounts as row items: the icon repeated, or `coin|3` for numbered icons and large counts. */
export function rowAmountItems(value: unknown, icons?: Readonly<Record<string, string>>, numbered: readonly string[] = NUMBERED_ICONS): string[] {
  return amountEntries(value, icons).flatMap(([icon, n]) =>
    Number.isInteger(n) && n <= MAX_REPEAT && !numbered.includes(icon) ? Array<string>(n).fill(icon) : [n === 1 ? icon : `${icon}|${n}`],
  );
}

/** Amounts as counted items: `wood|2`, a count of 1 as the bare icon. */
export function amountItems(value: unknown, icons?: Readonly<Record<string, string>>): string[] {
  return amountEntries(value, icons).map(([icon, n]) => (n === 1 ? icon : `${icon}|${n}`));
}

/** Amounts as rich text markup: `:coin: :wood|2:`. */
export function amountMarkup(value: unknown, icons?: Readonly<Record<string, string>>): string {
  return amountItems(value, icons)
    .map((item) => `:${item}:`)
    .join(' ');
}

const iconOf = (param: StructuredParam, key: unknown) => `:${param.icons[String(key)] ?? String(key)}:`;

/** One parameter value as markup (`value` undefined: the parameter's default, else empty). */
export function paramMarkup(param: StructuredParam, value: unknown): string {
  const v = value === undefined || value === null ? param.default : value;
  if (v === undefined || v === null) return '';
  switch (param.kind) {
    case 'number':
    case 'text':
      return String(v);
    case 'flag':
      return v === true ? (param.label ?? '') : '';
    case 'choice':
      return typeof v === 'string' ? iconOf(param, v) : '';
    case 'choices':
      return (Array.isArray(v) ? v : [v]).filter((k) => typeof k === 'string').map((k) => iconOf(param, k)).join(' ');
    case 'amounts':
      return amountMarkup(v, param.icons);
    case 'options':
      return (Array.isArray(v) ? v : [v])
        .map((option) => amountMarkup(option, param.icons))
        .filter(Boolean)
        .join(' / ');
  }
}

/** One effect as markup: its type's text with the placeholders filled in. */
export function effectMarkup(type: StructuredEffect, effect: Readonly<Record<string, unknown>>): string {
  return type.text
    .replace(EFFECT_PLACEHOLDER_RE, (m, name: string) => (Object.hasOwn(type.params, name) ? paramMarkup(type.params[name]!, effect[name]) : m))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** An effect list as markup, one paragraph per effect. `unknown`: effect types the spec does not have. */
export function effectsMarkup(spec: Extract<StructuredField, { kind: 'effects' }>, value: unknown): { text: string; unknown: string[] } {
  const unknown: string[] = [];
  const paragraphs: string[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!isPlain(item)) continue;
    const type = typeof item.type === 'string' ? spec.types[item.type] : undefined;
    if (!type) {
      unknown.push(String(item.type ?? '?'));
      continue;
    }
    const text = effectMarkup(type, item);
    if (text) paragraphs.push(text);
  }
  return { text: paragraphs.join('\n\n'), unknown };
}

/**
 * The card as its layers can show it: structured values replaced by row items or markup.
 * Other values stay as they are (the same object when nothing changes).
 */
export function flattenCard(
  layers: readonly Layer[],
  structured: Readonly<Record<string, StructuredField>>,
  card: CardData,
): { card: CardData; warnings: string[] } {
  const warnings: string[] = [];
  let out: CardData | null = null;
  const set = (key: string, value: unknown) => {
    out ??= { ...card };
    out[key] = value;
  };
  for (const [key, value] of Object.entries(card)) {
    if ((RESERVED_CARD_KEYS as readonly string[]).includes(key)) continue;
    const spec = structured[key];
    if (spec?.kind === 'data' || spec?.kind === 'count' || (spec?.kind === 'amounts' && spec.from !== undefined)) continue;
    if (spec?.kind === 'effects' && Array.isArray(value)) {
      const r = effectsMarkup(spec, value);
      for (const t of r.unknown) warnings.push(`field ${key}: unknown effect type "${t}" (types: ${Object.keys(spec.types).join(', ') || 'none'})`);
      set(key, r.text);
    } else if (isAmounts(value) && (spec === undefined || spec.kind === 'amounts')) {
      const icons = spec?.icons ?? {};
      const inRow = layers.some((l) => l.type === 'row' && l.field === key);
      set(key, inRow ? rowAmountItems(value, icons, spec?.numbered) : amountMarkup(value, icons));
    }
  }
  // Views of another field: part of its amounts, or one count (absent when 0).
  for (const [key, spec] of Object.entries(structured)) {
    if (spec.kind === 'count') {
      const source = card[spec.from];
      const n = isPlain(source) ? source[spec.key] : undefined;
      set(key, typeof n === 'number' && n > 0 ? n : undefined);
    } else if (spec.kind === 'amounts' && spec.from !== undefined) {
      const part = pickAmounts(card[spec.from], spec.only, spec.without);
      const inRow = layers.some((l) => l.type === 'row' && l.field === key);
      set(key, part === undefined ? undefined : inRow ? rowAmountItems(part, spec.icons, spec.numbered) : amountMarkup(part, spec.icons));
    }
  }
  return { card: out ?? card, warnings };
}

/** Part of an amount map: `only` these keys, or every key `without` these; undefined when nothing is left. */
export function pickAmounts(value: unknown, only?: readonly string[], without?: readonly string[]): Record<string, number> | undefined {
  if (!isAmounts(value)) return undefined;
  const out = Object.fromEntries(Object.entries(value).filter(([k, n]) => n > 0 && (only ? only.includes(k) : !(without ?? []).includes(k))));
  return Object.keys(out).length ? out : undefined;
}

/** Card fields a `structured` block knows besides its own keys: the sources of its views. */
export function structuredSources(structured: Readonly<Record<string, StructuredField>>): string[] {
  const out = new Set<string>();
  for (const spec of Object.values(structured)) if ((spec.kind === 'count' || spec.kind === 'amounts') && spec.from !== undefined) out.add(spec.from);
  return [...out];
}
