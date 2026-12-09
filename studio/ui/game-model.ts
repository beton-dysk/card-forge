/**
 * Pure helpers of the game workspace UI (no DOM, unit-tested in tests/studio-game-ui.test.ts):
 * the raw game.yaml object the views edit, its styles, field kinds and their Polish labels,
 * slot geometry of the type wizard's clickable preview, and pasting rows from a spreadsheet.
 *
 * The views edit the game as written (`parse(game.yaml)`, brought to the current format by
 * `rawGame`), not the validated GameDef, so a save does not write every default
 * (`required: false`, `colorBy: {}`) back into the file.
 */
import {
  BASE_SET,
  DEFAULT_STYLE,
  designRef,
  DRAFT_SET,
  EFFECT_PARAM_KINDS,
  expansionSet,
  migrateGameRaw,
  setExpansion,
  VARIABLE_FIELD_KINDS,
  VARIABLE_PARAM_KINDS,
  writeDesignRef,
  type EffectParamKind,
  type GameFieldKind,
  type GameSet,
} from '../../src/schema.ts';
import type { DesignSlot } from '../server/game-compile.ts';

/** A value of a game variable (a „słownik” value) as written: a colour shorthand or an object (label, color, icon, other attributes). */
export type RawValue = string | { label?: string; color?: string; icon?: string; [attribute: string]: unknown };

export interface RawVariable {
  label?: string;
  values: Record<string, RawValue>;
}

export interface RawField {
  id: string;
  label: string;
  kind: GameFieldKind;
  variable?: string;
  slot?: string;
  required?: boolean;
  grow?: 'x' | 'y' | 'both' | 'none';
  max?: number | [number, number];
  plate?: string;
  range?: [number, number];
  help?: string;
}

export interface RawType {
  id: string;
  name: string;
  /** Element kind: cards (default), tokens, board, other. */
  kind?: string;
  /** The element's set: base (default, not written), expansion:<id> or draft. */
  set?: string;
  description?: string;
  /** Style -> design: a template id, or {design, bind} with the slot bindings of that style. */
  designs?: Record<string, RawDesignRef>;
  fields: RawField[];
  colorBy?: Record<string, string>;
  back?: string;
}

/** A design entry as written: a template id, or the template id with its slot bindings. */
export type RawDesignRef = string | { design: string; bind?: Record<string, unknown> };

export interface RawStyle {
  label?: string;
}

/** A parameter of an effect type as written (game.yaml `effects.<type>.params`). */
export interface RawEffectParam {
  id: string;
  label: string;
  kind: EffectParamKind;
  variable?: string;
  default?: unknown;
}

/** An effect type as written (game.yaml `effects.<type>`). */
export interface RawEffect {
  /** How the effect is drawn in a picture slot (docs/studio.md, „Grafika efektu”). */
  graphic?: string;
  label: string;
  params?: RawEffectParam[];
  text?: string;
}

export interface RawGame {
  name: string;
  description?: string;
  private?: boolean;
  /** Looks of the whole game; the first is the default. */
  styles?: Record<string, RawStyle>;
  /** Expansions: id -> label. */
  expansions?: Record<string, { label?: string; variants?: { element: string; base: string; card: string }[] }>;
  variables?: Record<string, RawVariable>;
  /** Effect types of `effects` fields: id -> label, params, text. */
  effects?: Record<string, RawEffect>;
  types?: RawType[];
  [key: string]: unknown;
}

/** Field kinds as the user sees them (in the order the wizard offers them). */
export const KIND_OPTIONS: { kind: GameFieldKind; label: string }[] = [
  { kind: 'text', label: 'tekst' },
  { kind: 'richtext', label: 'tekst z ikonami' },
  { kind: 'number', label: 'liczba' },
  { kind: 'value', label: 'koszt / wartość' },
  { kind: 'icons', label: 'ikony' },
  { kind: 'art', label: 'ilustracja' },
  { kind: 'choice', label: 'wybór ze słownika' },
  { kind: 'amounts', label: 'koszt / ilości' },
  { kind: 'effects', label: 'lista efektów' },
];

export const kindLabel = (kind: GameFieldKind): string => KIND_OPTIONS.find((k) => k.kind === kind)?.label ?? kind;

/** Field kinds that can make their element grow with the content. */
export const GROWING_KINDS: readonly GameFieldKind[] = ['text', 'richtext', 'number', 'value', 'choice', 'amounts', 'effects'];

export const GROW_OPTIONS: { grow: RawField['grow'] | undefined; label: string }[] = [
  { grow: undefined, label: 'jak w wyglądzie' },
  { grow: 'x', label: 'poziomo' },
  { grow: 'y', label: 'pionowo' },
  { grow: 'both', label: 'w obu kierunkach' },
  { grow: 'none', label: 'nie rośnie' },
];

/** Lowercase ASCII slug (Polish letters folded) that starts with a letter: „Żółty kabel” -> zolty-kabel. */
export function asciiId(raw: string, fallback = 'pole', max = 32): string {
  const s = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return s || fallback;
}

/** `base`, `base-2`, `base-3`, … whichever is not taken yet. */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Field id from its label: lowercase ASCII, no reserved card keys, unique in the type. */
export function fieldIdFor(label: string, type: Pick<RawType, 'fields'>, except?: RawField): string {
  let base = asciiId(label, 'pole', 30);
  if (['id', 'count', 'vars', 'back'].includes(base)) base = `${base}-pola`;
  return uniqueId(base, type.fields.filter((f) => f !== except).map((f) => f.id));
}

/** The kinds a slot accepts, in the wizard's order. */
export function kindsForSlot(slot: Pick<DesignSlot, 'accepts'>): GameFieldKind[] {
  return KIND_OPTIONS.map((k) => k.kind).filter((k) => slot.accepts.includes(k));
}

/** A sensible kind for a fresh field in a slot (the slot's own kind first). */
export function defaultKind(slot: Pick<DesignSlot, 'accepts' | 'type'>): GameFieldKind {
  const preferred: Record<string, GameFieldKind> = { text: 'text', richtext: 'richtext', badge: 'value', icon: 'icons', row: 'icons', art: 'art', image: 'choice', effects: 'effects' };
  const want = preferred[slot.type];
  if (want && slot.accepts.includes(want)) return want;
  return kindsForSlot(slot)[0] ?? 'text';
}

/** A label from a design field name: `title` -> „Title”, `cost_value` -> „Cost value”. */
export function labelFromName(name: string): string {
  const s = name.replace(/[-_]+/g, ' ').trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : name;
}

/** A new field in a slot of a design. */
export function newSlotField(slot: DesignSlot, type: Pick<RawType, 'fields'>): RawField {
  const kind = defaultKind(slot);
  const label = labelFromName(slot.field);
  const field: RawField = { id: fieldIdFor(label, type), label, kind, slot: slot.slot };
  if (!slot.optional) field.required = true;
  return field;
}

/** Cleans a field after its kind changed: drops keys the kind does not allow. */
export function normalizeField(field: RawField, variables: Record<string, RawVariable>): RawField {
  const f = { ...field };
  if (VARIABLE_FIELD_KINDS.includes(f.kind)) f.variable ??= Object.keys(variables)[0];
  else delete f.variable;
  if (f.kind !== 'number') delete f.range;
  if (!GROWING_KINDS.includes(f.kind)) {
    delete f.grow;
    delete f.max;
  }
  if (f.grow === undefined || f.grow === 'none') delete f.max;
  if (f.required === false) delete f.required;
  for (const key of ['help', 'plate'] as const) if (f[key] === '') delete f[key];
  return f;
}

/** The type's choice field picking `variable`, created when there is none (a colour needs one). */
export function ensureChoiceField(type: RawType, variable: string, variables: Record<string, RawVariable>): RawField {
  const existing = type.fields.find((f) => f.kind === 'choice' && f.variable === variable);
  if (existing) return existing;
  const label = variables[variable]?.label ?? labelFromName(variable);
  const field: RawField = { id: fieldIdFor(variable, type), label, kind: 'choice', variable, required: true };
  type.fields.push(field);
  return field;
}

/** Sets the colour source of a zone or design var: a game variable, or the design's fixed colour (null). */
export function setZoneColor(type: RawType, target: string, variable: string | null, variables: Record<string, RawVariable>): void {
  const colorBy = { ...(type.colorBy ?? {}) };
  if (variable === null) delete colorBy[target];
  else {
    colorBy[target] = variable;
    ensureChoiceField(type, variable, variables);
  }
  if (Object.keys(colorBy).length) type.colorBy = colorBy;
  else delete type.colorBy;
}

/** A design changed under a type: fields whose slot the new design lacks lose the slot; colorBy keeps known targets. */
export function retargetType(type: RawType, slots: readonly Pick<DesignSlot, 'slot' | 'accepts'>[], targets: readonly string[]): string[] {
  const lost: string[] = [];
  for (const f of type.fields) {
    if (f.slot === undefined) continue;
    const slot = slots.find((s) => s.slot === f.slot);
    if (!slot || !slot.accepts.includes(f.kind)) {
      delete f.slot;
      lost.push(f.label);
    }
  }
  if (type.colorBy) {
    for (const t of Object.keys(type.colorBy)) if (!targets.includes(t)) delete type.colorBy[t];
    if (!Object.keys(type.colorBy).length) delete type.colorBy;
  }
  return lost;
}

/** Fields the shown style does not show (no slot): they stay data of the cards. Colour choices are not listed. */
export function fieldsWithoutSlot(type: RawType): RawField[] {
  return !Object.keys(type.designs ?? {}).length ? [] : type.fields.filter((f) => f.slot === undefined && f.kind !== 'choice');
}

/** The template id of a design entry (undefined: none). */
export const designIdOf = (ref: unknown): string | undefined => designRef(ref).design;

/**
 * The wizard edits the bindings of one style as `slot` on the fields (the field a slot shows):
 * this sets them from the style's simple bindings (`slot: field`); other bindings (one count,
 * part of an amounts field, a field shown twice) stay in `bind` untouched.
 */
export function slotsFromBindings(type: RawType, style: string): void {
  for (const f of type.fields) delete f.slot;
  const bind = designRef(type.designs?.[style]).bind ?? {};
  for (const [slot, b] of Object.entries(bind)) {
    if (typeof b !== 'string') continue;
    const f = type.fields.find((x) => x.id === b);
    if (f && f.slot === undefined) f.slot = slot;
  }
}

/**
 * Writes the fields' `slot` into the bindings of `style` (the inverse of slotsFromBindings):
 * slots the fields claim, plus the style's other bindings that still name a field and whose
 * slot no field took. `keepSlots`: the fields keep `slot` (else it is removed).
 */
export function bindingsFromSlots(type: RawType, style: string, keepSlots = false): void {
  const ref = designRef(type.designs?.[style]);
  if (ref.design !== undefined) {
    const claimed = new Map(type.fields.filter((f) => f.slot !== undefined).map((f) => [f.slot!, f.id]));
    const bind: Record<string, unknown> = {};
    for (const [slot, b] of Object.entries(ref.bind ?? {})) {
      if (claimed.has(slot)) continue;
      const fieldId = typeof b === 'string' ? b.split('.')[0] : b && typeof b === 'object' ? (b as { field?: unknown }).field : undefined;
      const f = type.fields.find((x) => x.id === fieldId);
      // A simple binding of a field without a slot now: the field was moved or freed in the wizard.
      if (!f || (typeof b === 'string' && !b.includes('.') && f.slot === undefined)) continue;
      bind[slot] = b;
    }
    for (const [slot, id] of claimed) bind[slot] = id;
    type.designs = { ...(type.designs ?? {}), [style]: writeDesignRef(ref.design, bind) };
  }
  if (!keepSlots) for (const f of type.fields) delete f.slot;
}

/* ------------------------------------------------------------------ styles */

/** game.yaml as written (`parse(text)`) in the current format: styles, `designs` per type. */
export function rawGame(parsed: unknown): RawGame {
  return (migrateGameRaw(parsed ?? {}).raw ?? {}) as RawGame;
}

/** The game's styles in order (the first is the default), with their labels. */
export function styleList(raw: Pick<RawGame, 'styles'>): { id: string; label: string }[] {
  const styles = raw.styles && Object.keys(raw.styles).length ? raw.styles : { [DEFAULT_STYLE.id]: { label: DEFAULT_STYLE.label } };
  return Object.entries(styles).map(([id, s]) => ({ id, label: s?.label?.trim() ? s.label : id }));
}

/** The style to show: the remembered one while the game still has it, else the default. */
export function pickStyle(styles: readonly string[], remembered: string | null | undefined): string {
  return remembered && styles.includes(remembered) ? remembered : (styles[0] ?? DEFAULT_STYLE.id);
}

/**
 * Adds a style named `label` (its id follows the label and never changes: it names the derived
 * templates and `{style}` art folders). `copyFrom`: the designs of that style become the new
 * style's starting point. Returns the new id.
 */
export function addStyle(raw: RawGame, label: string, copyFrom?: string | null): string {
  const name = label.trim();
  if (!name) throw new Error('Podaj nazwę stylu.');
  const styles = Object.fromEntries(styleList(raw).map((s) => [s.id, { ...(raw.styles?.[s.id] ?? {}), label: s.label }]));
  const id = uniqueId(asciiId(name, 'styl', 30), Object.keys(styles));
  styles[id] = { label: name };
  raw.styles = styles;
  if (copyFrom) {
    for (const t of raw.types ?? []) {
      const design = t.designs?.[copyFrom];
      if (design !== undefined) t.designs = { ...(t.designs ?? {}), [id]: design };
    }
  }
  return id;
}

/** Renames a style (its label; the id stays). */
export function renameStyle(raw: RawGame, id: string, label: string): void {
  const name = label.trim();
  if (!name) throw new Error('Podaj nazwę stylu.');
  if (!raw.styles?.[id]) throw new Error(`Gra nie ma stylu „${id}”.`);
  raw.styles[id] = { ...raw.styles[id], label: name };
}

/** Deletes a style and the elements' designs in it; the last style cannot be deleted. */
export function deleteStyle(raw: RawGame, id: string): void {
  const styles = styleList(raw);
  if (!styles.some((s) => s.id === id)) throw new Error(`Gra nie ma stylu „${id}”.`);
  if (styles.length <= 1) throw new Error('Gra musi mieć co najmniej jeden styl; tego nie można usunąć.');
  raw.styles = Object.fromEntries(styles.filter((s) => s.id !== id).map((s) => [s.id, { ...(raw.styles?.[s.id] ?? {}), label: s.label }]));
  for (const t of raw.types ?? []) {
    if (!t.designs || !Object.hasOwn(t.designs, id)) continue;
    const { [id]: _gone, ...rest } = t.designs;
    if (Object.keys(rest).length) t.designs = rest;
    else delete t.designs;
  }
}

/** Sets (or, with null, removes) the design of a type in a style. */
export function setTypeDesign(type: RawType, style: string, design: string | null): void {
  const designs = { ...(type.designs ?? {}) };
  if (design === null) delete designs[style];
  // A new design starts without bindings (the wizard binds its slots, the server proposes the rest).
  else if (designIdOf(designs[style]) !== design) designs[style] = design;
  if (Object.keys(designs).length) type.designs = designs;
  else delete type.designs;
}

/** Starting colours for values named after a colour („Żółty” -> #e6b800); grey otherwise. */
const COLOR_NAMES: [RegExp, string][] = [
  [/^czerw/, '#c62828'],
  [/^niebiesk|^granat/, '#1e5bb8'],
  [/^zol/, '#e6b800'],
  [/^ziel/, '#2e7d32'],
  [/^czarn/, '#222222'],
  [/^bial/, '#f5f5f5'],
  [/^fiolet/, '#6a1b9a'],
  [/^pomaran/, '#ef6c00'],
  [/^roz/, '#d81b60'],
  [/^braz/, '#6d4c41'],
  [/^szar/, '#888888'],
];

export function guessColor(label: string): string {
  const key = asciiId(label, '');
  return COLOR_NAMES.find(([re]) => re.test(key))?.[1] ?? '#888888';
}

/** Values of a new variable from „Niebieski, Żółty, Czerwony”: keys, labels and starting colours. */
export function valuesFromList(text: string): Record<string, { label: string; color: string }> {
  const out: Record<string, { label: string; color: string }> = {};
  for (const label of text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const key = uniqueId(asciiId(label, 'wartosc'), Object.keys(out));
    out[key] = { label, color: guessColor(label) };
  }
  return out;
}

/** The colour of a variable value as written (`"#c62828"` or `{color}`). */
export function valueColor(v: RawValue | undefined): string | undefined {
  if (typeof v === 'string') return v;
  return typeof v?.color === 'string' ? v.color : undefined;
}

export function valueLabel(key: string, v: RawValue | undefined): string {
  return typeof v === 'object' && typeof v.label === 'string' && v.label ? v.label : key;
}

/* ------------------------------------------------------------------ slot geometry */

/** A slot's rectangle in percent of the rendered card (debug and bleed modes include the bleed). */
export function slotRect(
  box: readonly number[],
  size: { width: number; height: number },
  bleed: number,
  mode: 'trim' | 'bleed' | 'debug',
): { left: number; top: number; width: number; height: number } {
  const offset = mode === 'trim' ? 0 : bleed;
  const w = size.width + 2 * offset;
  const h = size.height + 2 * offset;
  const pct = (n: number, total: number) => Math.round((n / total) * 10000) / 100;
  const [x = 0, y = 0, bw = 0, bh = 0] = box;
  return { left: pct(x + offset, w), top: pct(y + offset, h), width: pct(bw, w), height: pct(bh, h) };
}

/* ------------------------------------------------------------------ pasting rows */

export interface PasteField {
  id: string;
  label: string;
  kind: GameFieldKind;
}

export interface PasteChoice {
  key: string;
  label: string;
}

export interface PastedRows {
  /** Card values per row (strings stay strings; the server normalises numbers). */
  rows: Record<string, unknown>[];
  /** Copies per row, when a „kopie”/count column was given. */
  counts: (number | undefined)[];
  /** The fields of the columns, in order. */
  columns: string[];
  problems: string[];
}

const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .trim();

const COUNT_NAMES = ['count', 'kopie', 'liczba kopii', 'ilosc', 'egzemplarze'];

/**
 * Rows pasted from a spreadsheet (tab separated; `;` or `,` when there is no tab). The first
 * row names the columns when it matches field labels or ids; otherwise the columns are the
 * type's fields in order. Choice values may be keys or labels („Żółty” -> zolty).
 */
export function parsePastedRows(text: string, fields: readonly PasteField[], choices: Record<string, readonly PasteChoice[]> = {}): PastedRows {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '');
  const problems: string[] = [];
  if (!lines.length) return { rows: [], counts: [], columns: [], problems: ['Wklej co najmniej jeden wiersz.'] };
  const sep = lines.some((l) => l.includes('\t')) ? '\t' : lines.some((l) => l.includes(';')) ? ';' : ',';
  const split = (l: string) => l.split(sep).map((c) => c.trim());
  const byName = (name: string) => {
    const n = fold(name);
    if (COUNT_NAMES.includes(n)) return 'count';
    return fields.find((f) => fold(f.label) === n || f.id === n)?.id;
  };
  const first = split(lines[0]!);
  const header = first.map(byName);
  const hasHeader = header.filter(Boolean).length > 0 && header.filter(Boolean).length >= Math.ceil(first.length / 2);
  const columns = hasHeader ? header.map((c, i) => c ?? `?${i}`) : fields.map((f) => f.id);
  if (hasHeader) header.forEach((c, i) => c === undefined && problems.push(`Kolumna „${first[i]}” nie pasuje do żadnego pola; pomijam ją.`));
  const rows: Record<string, unknown>[] = [];
  const counts: (number | undefined)[] = [];
  for (const [n, line] of (hasHeader ? lines.slice(1) : lines).entries()) {
    const cells = split(line);
    const row: Record<string, unknown> = {};
    let count: number | undefined;
    cells.forEach((cell, i) => {
      const col = columns[i];
      if (!col || col.startsWith('?') || cell === '') return;
      if (col === 'count') {
        const c = Number(cell);
        if (Number.isInteger(c) && c >= 0) count = c;
        else problems.push(`Wiersz ${n + 1}: liczba kopii „${cell}” nie jest liczbą.`);
        return;
      }
      const field = fields.find((f) => f.id === col)!;
      if (field.kind === 'choice') {
        const options = choices[field.id] ?? [];
        const hit = options.find((o) => o.key === cell || fold(o.label) === fold(cell) || o.key === fold(cell));
        row[col] = hit ? hit.key : cell;
      } else if (field.kind === 'icons') row[col] = cell.split(/[,\s]+/).filter(Boolean);
      else if (field.kind === 'amounts') {
        const r = textToAmounts(cell);
        r.problems.forEach((p) => problems.push(`Wiersz ${n + 1}, ${field.label}: ${p}`));
        if (r.value) row[col] = r.value;
      } else row[col] = cell;
    });
    if (cells.length > columns.length) problems.push(`Wiersz ${n + 1}: więcej komórek niż kolumn (${columns.length}); nadmiar pominięty.`);
    rows.push(row);
    counts.push(count);
  }
  return { rows, counts, columns, problems };
}

/* ------------------------------------------------------------------ sets */

/** A set of a game as the studio shows it (docs/studio.md, „Zestawy”). */
export interface SetInfo {
  id: GameSet;
  /** „Gra podstawowa”, „Dodatek: <nazwa>”, „Pracownia”. */
  label: string;
  /** The expansion's own name (the base game and the workshop: as `label`). */
  name: string;
}

/** The sets of a game in display order: the base game, every expansion, the workshop. */
export function gameSets(expansions: Record<string, { label?: string } | string | undefined> | undefined): SetInfo[] {
  const out: SetInfo[] = [{ id: BASE_SET, label: 'Gra podstawowa', name: 'Gra podstawowa' }];
  for (const [id, e] of Object.entries(expansions ?? {})) {
    const name = (typeof e === 'string' ? e : e?.label)?.trim() || id;
    out.push({ id: expansionSet(id), label: `Dodatek: ${name}`, name });
  }
  out.push({ id: DRAFT_SET, label: 'Pracownia', name: 'Pracownia' });
  return out;
}

/** The label of a set („Gra podstawowa”, „Dodatek: <nazwa>”, „Pracownia”); an unknown expansion shows its id. */
export function setLabel(sets: readonly SetInfo[], set: string): string {
  return sets.find((s) => s.id === set)?.label ?? (setExpansion(set) !== null ? `Dodatek: ${setExpansion(set)}` : set);
}

/** Where an element or a card in `current` can move: „Przenieś do gry”, „Przenieś do dodatku „…””, „Do pracowni”. */
export function moveActions(current: string, sets: readonly SetInfo[]): { set: GameSet; label: string }[] {
  return sets
    .filter((s) => s.id !== current)
    .map((s) => ({ set: s.id, label: s.id === BASE_SET ? 'Przenieś do gry' : s.id === DRAFT_SET ? 'Do pracowni' : `Przenieś do dodatku „${s.name}”` }));
}

/** Elements (by their own set) and cards (by each card's set) per set. */
export function setCounts(types: readonly { set?: string; counts?: Record<string, number> }[]): Record<string, { elements: number; cards: number }> {
  const out: Record<string, { elements: number; cards: number }> = {};
  const at = (set: string) => (out[set] ??= { elements: 0, cards: 0 });
  for (const t of types) {
    at(t.set ?? BASE_SET).elements++;
    for (const [set, n] of Object.entries(t.counts ?? {})) at(set).cards += n;
  }
  return out;
}

/** Whether a card or an element in `set` is shown when the sets `picked` are ticked (Galeria, Eksport). */
export const inSets = (set: string | undefined, picked: ReadonlySet<string>): boolean => picked.has(set ?? BASE_SET);

/** The sets Galeria and Eksport show at first: the base game only. */
export const DEFAULT_SHOWN_SETS: readonly GameSet[] = [BASE_SET];

/** Rebuilds `obj` in place with `key` right after the first of `after` it has (at the end when none). */
function placeKey(obj: Record<string, unknown>, key: string, value: unknown, after: readonly string[]): void {
  const entries = Object.entries(obj).filter(([k]) => k !== key);
  const anchor = after.find((a) => Object.hasOwn(obj, a) && a !== key);
  const at = anchor === undefined ? entries.length : entries.findIndex(([k]) => k === anchor) + 1;
  entries.splice(at, 0, [key, value]);
  for (const k of Object.keys(obj)) delete obj[k];
  Object.assign(obj, Object.fromEntries(entries));
}

/** Adds an expansion named `label` (written after `styles`); returns its set (`expansion:<id>`). */
export function addExpansion(raw: RawGame, label: string): GameSet {
  const name = label.trim();
  if (!name) throw new Error('Podaj nazwę dodatku.');
  const expansions = { ...(raw.expansions ?? {}) };
  const id = uniqueId(asciiId(name, 'dodatek', 30), Object.keys(expansions));
  expansions[id] = { label: name };
  placeKey(raw as Record<string, unknown>, 'expansions', expansions, ['styles', 'private', 'description', 'name']);
  return expansionSet(id);
}

/** Removes an expansion (the caller checks that nothing is in it any more). */
export function deleteExpansion(raw: RawGame, set: string): void {
  const id = setExpansion(set);
  if (id === null || !raw.expansions?.[id]) throw new Error(`Gra nie ma dodatku „${set}”.`);
  const { [id]: _gone, ...rest } = raw.expansions;
  if (Object.keys(rest).length) raw.expansions = rest;
  else delete raw.expansions;
}

/** Puts an element into a set: `set` is written after `kind` (the base game, the default, is not written). */
export function setTypeSet(type: RawType, set: string): void {
  if (set === BASE_SET) delete type.set;
  else placeKey(type as unknown as Record<string, unknown>, 'set', set, ['kind', 'name', 'id']);
}

/* ------------------------------------------------------------------ amounts and effects */

/** Amounts as one line for the table: `{wood: 2, ore: 1}` -> „wood:2, ore:1”. */
export function amountsToText(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '';
  return Object.entries(value as Record<string, unknown>)
    .filter(([, n]) => typeof n === 'number' && n > 0)
    .map(([key, n]) => `${key}:${String(n)}`)
    .join(', ');
}

/**
 * Amounts from one line: „wood:2, ore:1” (also `wood 2`, `wood=2`; a key alone counts 1).
 * Repeated keys add up. Problems in Polish; the server checks the keys against the dictionary.
 */
export function textToAmounts(text: string): { value?: Record<string, number>; problems: string[] } {
  const out: Record<string, number> = {};
  const problems: string[] = [];
  for (const part of text.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z][a-z0-9_-]*)\s*(?:[:=\s]\s*(\d+))?$/.exec(part);
    if (!m) {
      problems.push(`„${part}”: zapisz ilość jako wartość:liczba (np. drewno:2)`);
      continue;
    }
    const n = m[2] === undefined ? 1 : Number(m[2]);
    if (n > 0) out[m[1]!] = (out[m[1]!] ?? 0) + n;
  }
  return problems.length ? { problems } : { value: out, problems };
}

/** Effect parameter kinds as the user sees them (in the order the game page offers them). */
export const PARAM_KIND_OPTIONS: { kind: EffectParamKind; label: string }[] = [
  { kind: 'number', label: 'liczba' },
  { kind: 'text', label: 'tekst' },
  { kind: 'flag', label: 'przełącznik' },
  { kind: 'choice', label: 'wybór ze słownika' },
  { kind: 'choices', label: 'kilka wyborów ze słownika' },
  { kind: 'amounts', label: 'ilości (koszt)' },
  { kind: 'options', label: 'warianty ilości (jedno z …)' },
];
export const paramKindLabel = (kind: EffectParamKind): string => PARAM_KIND_OPTIONS.find((k) => k.kind === kind)?.label ?? kind;

/** Whether a parameter kind names a dictionary (`variable`). */
export const paramNeedsVariable = (kind: EffectParamKind): boolean => VARIABLE_PARAM_KINDS.includes(kind);

export const isParamKind = (kind: string): kind is EffectParamKind => (EFFECT_PARAM_KINDS as readonly string[]).includes(kind);

/** Adds an effect type named `label` (with an empty text); returns its id. */
export function addEffectType(raw: RawGame, label: string): string {
  const name = label.trim();
  if (!name) throw new Error('Podaj nazwę efektu.');
  const effects = { ...(raw.effects ?? {}) };
  const id = uniqueId(asciiId(name, 'efekt', 40), Object.keys(effects));
  effects[id] = { label: name, params: [], text: name };
  placeKey(raw as Record<string, unknown>, 'effects', effects, ['variables', 'expansions', 'styles', 'private', 'description', 'name']);
  return id;
}

/** A new parameter of an effect type (id from the label, unique in the effect). */
export function newEffectParam(effect: RawEffect, label: string, kind: EffectParamKind, variables: Record<string, RawVariable>): RawEffectParam {
  let base = asciiId(label, 'param', 30);
  if (base === 'type') base = 'type-param';
  const param: RawEffectParam = { id: uniqueId(base, (effect.params ?? []).map((p) => p.id)), label: label.trim() || base, kind };
  if (paramNeedsVariable(kind)) param.variable = Object.keys(variables)[0];
  return param;
}

/** Cleans a parameter after its kind changed: a dictionary only for the kinds that use one; the default is dropped. */
export function normalizeParam(param: RawEffectParam, variables: Record<string, RawVariable>, kindChanged = false): RawEffectParam {
  const p = { ...param };
  if (paramNeedsVariable(p.kind)) p.variable ??= Object.keys(variables)[0];
  else delete p.variable;
  if (kindChanged || p.default === '' || p.default === null) delete p.default;
  return p;
}

/** A fresh effect of a type for a card: `{type}` plus the parameters' defaults. */
export function newEffect(type: string, effect: { params: readonly { id: string; default?: unknown }[] } | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { type };
  for (const p of effect?.params ?? []) if (p.default !== undefined && p.default !== null) out[p.id] = structuredClone(p.default);
  return out;
}

/**
 * An effect list as a card stores it: `type` first, blank parameters (empty text, empty lists,
 * empty amount maps, false flags) left out, zero amounts dropped.
 */
export function cleanEffects(list: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  const amounts = (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number' && n > 0));
  return list.map((item) => {
    const out: Record<string, unknown> = { type: item.type };
    for (const [key, raw] of Object.entries(item)) {
      if (key === 'type') continue;
      let v = raw;
      if (isMap(v)) v = amounts(v);
      if (Array.isArray(v)) v = v.map((x) => (isMap(x) ? amounts(x) : x)).filter((x) => !(isMap(x) && !Object.keys(x).length));
      if (v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length) || (isMap(v) && !Object.keys(v).length)) continue;
      out[key] = v;
    }
    return out;
  });
}

/** Moves item `from` of a list to `to` (in place; out-of-range moves do nothing). */
export function moveItem<T>(list: T[], from: number, to: number): void {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item!);
}

/** Attributes of a dictionary value besides label, color and icon (CSS vars of the design or plain data). */
export function valueAttributes(v: RawValue | undefined): [string, string][] {
  if (typeof v !== 'object' || v === null) return [];
  return Object.entries(v)
    .filter(([k, x]) => k !== 'label' && k !== 'color' && k !== 'icon' && x !== undefined)
    .map(([k, x]) => [k, String(x)]);
}

/** „kind: raw, tekst: #fff” -> {kind: 'raw', tekst: '#fff'}; problems for parts that are not `name: value`. */
export function attributesFromText(text: string): { value: Record<string, string>; problems: string[] } {
  const value: Record<string, string> = {};
  const problems: string[] = [];
  for (const part of text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*(.+)$/.exec(part);
    if (!m || ['label', 'color', 'icon'].includes(m[1]!)) problems.push(`„${part}”: zapisz atrybut jako nazwa: wartość (np. kind: raw)`);
    else value[m[1]!] = m[2]!.trim();
  }
  return { value, problems };
}

export const attributesToText = (v: RawValue | undefined): string =>
  valueAttributes(v)
    .map(([k, x]) => `${k}: ${x}`)
    .join(', ');
