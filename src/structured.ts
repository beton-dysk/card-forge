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
 * `data` fields are left as they are (no layer shows them). `choice` fields keep their key
 * too; the renderer writes the label (`choiceLabel`) where the field is shown as text.
 *
 * An `effects` layer draws the list itself (`effectParts`): each effect type's `graphic`
 * becomes icons and numbers, an effect without one shows its text. Tokens of a graphic,
 * separated by spaces:
 *   {param}                      the value: icons (amounts repeated, options joined by "/"),
 *                                a number or text
 *   :icon:                       an icon of the template
 *   :icon|3:  :icon|{n}:         with a number on it
 *   :icon*3:  :icon*{n}:         repeated ({param}*{n} and {param}|{n} work the same)
 *   <-  ->  <->                  arrows (also as one Unicode arrow character)
 *   [param ...]  [param=value ...]   shown only when the parameter is set / has the value
 *   anything else                as written ({param} inside it is replaced)
 */
import type { CardData, Layer, StructuredEffect, StructuredField, StructuredParam } from './schema.ts';
import { EFFECT_PLACEHOLDER_RE, GRAPHIC_CONDITION_RE, RESERVED_CARD_KEYS } from './schema.ts';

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

const ARROWS: Record<string, string> = { '<-': 'arrow-left', '←': 'arrow-left', '->': 'arrow-right', '→': 'arrow-right', '<->': 'arrow-both', '↔': 'arrow-both' };

/** `:icon:`, `:icon|n:`, `:icon*n:` where n is a literal or `{param}`. */
const GRAPHIC_ICON_RE = /^:([a-z][a-z0-9_-]*)(?:([*|])(\{[A-Za-z_][A-Za-z0-9_-]*\}|[^:{}*|]+))?:$/;
/** `{param}`, `{param}|n`, `{param}*n`. */
const GRAPHIC_PARAM_RE = /^\{([A-Za-z_][A-Za-z0-9_-]*)\}(?:([*|])(\{[A-Za-z_][A-Za-z0-9_-]*\}|\d+))?$/;

/** Text that stays text in rich text markup. */
const literal = (text: string) => text.replace(/[\\*[\]:~]/g, '\\$&').replace(/\s+/g, ' ');

/** The value of a parameter of an effect (its default when left out). */
function paramValue(type: StructuredEffect, effect: Readonly<Record<string, unknown>>, name: string): unknown {
  if (!Object.hasOwn(type.params, name)) return undefined;
  return effect[name] ?? type.params[name]!.default ?? undefined;
}

/** Whether a `[param ...]` / `[param=value ...]` part of a graphic is shown. */
function holds(value: unknown, wanted: string | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (wanted === undefined) return value !== false && value !== 0 && value !== '' && !(Array.isArray(value) && !value.length);
  if (Array.isArray(value)) return value.some((v) => holds(v, wanted));
  if (isPlain(value)) return Object.hasOwn(value, wanted) && value[wanted] !== 0;
  return String(value) === wanted;
}

/** An icon with a graphic's suffix: `*n` repeats it (large counts: one with the number), `|n` labels it. */
function suffixed(icon: string, op: string | undefined, n: string | undefined): string[] {
  if (op === '*') {
    const count = Number(n);
    if (!Number.isFinite(count) || count <= 0) return [];
    return Number.isInteger(count) && count <= MAX_REPEAT ? Array<string>(count).fill(`:${icon}:`) : [`:${icon}|${count}:`];
  }
  const label = op === '|' ? (n ?? '').replace(/[:\\\n]/g, '') : '';
  return [label ? `:${icon}|${label}:` : `:${icon}:`];
}

/** One parameter value as graphic items (markup pieces). */
function graphicItems(param: StructuredParam, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const icon = (key: string) => `:${param.icons[key] ?? key}:`;
  const amounts = (v: unknown) => rowAmountItems(v, param.icons, param.numbered).map((item) => `:${item}:`);
  switch (param.kind) {
    case 'number':
    case 'text':
      return String(value) === '' ? [] : [literal(String(value))];
    case 'flag':
      return value === true && param.label ? [literal(param.label)] : [];
    case 'choice':
      return typeof value === 'string' ? [icon(value)] : [];
    case 'choices':
      return (Array.isArray(value) ? value : [value]).filter((k): k is string => typeof k === 'string').map(icon);
    case 'amounts':
      return amounts(value);
    case 'options':
      return (Array.isArray(value) ? value : [value])
        .map(amounts)
        .filter((items) => items.length)
        .flatMap((items, i) => (i ? ['/', ...items] : items));
  }
}

/** One effect drawn from its type's `graphic`, as rich text markup (empty: nothing to draw). */
export function graphicMarkup(type: StructuredEffect, effect: Readonly<Record<string, unknown>>): string {
  const value = (name: string) => paramValue(type, effect, name);
  /** A suffix operand: a literal, or the value of `{param}` (undefined when not set). */
  const operand = (raw: string | undefined) => {
    if (raw === undefined || !raw.startsWith('{')) return raw;
    const v = value(raw.slice(1, -1));
    return v === undefined ? undefined : String(v);
  };
  const shown = (type.graphic ?? '').replace(GRAPHIC_CONDITION_RE, (_, name: string, wanted: string | undefined, body: string) => (holds(value(name), wanted) ? ` ${body} ` : ' '));
  const out: string[] = [];
  for (const token of shown.split(/\s+/).filter(Boolean)) {
    const icon = GRAPHIC_ICON_RE.exec(token);
    if (icon) {
      out.push(...suffixed(icon[1]!, icon[2], operand(icon[3])));
      continue;
    }
    const param = GRAPHIC_PARAM_RE.exec(token);
    if (param && Object.hasOwn(type.params, param[1]!)) {
      const [, name, op, raw] = param;
      const n = operand(raw);
      for (const item of graphicItems(type.params[name!]!, value(name!))) {
        const m = /^:([a-z][a-z0-9_-]*):$/.exec(item);
        out.push(...(m && op ? suffixed(m[1]!, op, n) : [item]));
      }
      continue;
    }
    if (Object.hasOwn(ARROWS, token)) {
      out.push(`:${ARROWS[token]}:`);
      continue;
    }
    let missing = false;
    const text = token.replace(EFFECT_PLACEHOLDER_RE, (_, name: string) => {
      const v = value(name);
      if (v === undefined) missing = true;
      return String(v);
    });
    if (!missing) out.push(literal(text));
  }
  return out.join(' ');
}

/** One effect of an `effects` layer: drawn (`graphic`) or its text. */
export interface EffectPart {
  graphic: boolean;
  /** Rich text markup. */
  markup: string;
}

/** What an `effects` layer shows for a field's value (a string is shown as text). */
export function effectParts(spec: StructuredField | undefined, value: unknown): EffectPart[] {
  if (typeof value === 'string') return value ? [{ graphic: false, markup: value }] : [];
  if (spec?.kind !== 'effects' || !Array.isArray(value)) return [];
  const out: EffectPart[] = [];
  for (const item of value) {
    if (!isPlain(item) || typeof item.type !== 'string') continue;
    const type = spec.types[item.type];
    if (!type) continue;
    const drawn = type.graphic ? graphicMarkup(type, item) : '';
    const markup = drawn || effectMarkup(type, item);
    if (markup) out.push({ graphic: drawn !== '', markup });
  }
  return out;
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
      // An effects layer draws the list itself; it stays a list unless a text layer shows it too.
      const drawn = layers.some((l) => l.type === 'effects' && l.field === key);
      const written = layers.some((l) => (l.type === 'text' || l.type === 'richtext' || l.type === 'badge') && l.field === key);
      if (!drawn || written) set(key, r.text);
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

/** The label a `choice` field shows for its value; undefined: show the value as written. */
export function choiceLabel(spec: StructuredField | undefined, value: unknown): string | undefined {
  if (spec?.kind !== 'choice' || (typeof value !== 'string' && typeof value !== 'number')) return undefined;
  return Object.hasOwn(spec.labels, String(value)) ? spec.labels[String(value)] : undefined;
}

/** A choice label as rich text markup that stays as written. */
export const labelMarkup = (label: string) => literal(label);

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
