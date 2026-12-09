/**
 * The game bundle (docs/studio.md, „Pakiet gry”): one JSON file that carries a game's data
 * between card-forge and game engines, in both directions. Format `card-forge-game/1`:
 *
 *   {format, id, sets, game: {name, description?, variables, effects, styles, expansions},
 *    elements: [{id, name, kind, set, description?, fields: [...], cards: [{id, count, set?, values}]}]}
 *
 * Looks are not part of it: no designs, slots, growth, plates, colour zones, backs or card
 * vars. `sets` lists the sets the bundle covers; an import replaces only those.
 *
 * Pure functions: the export of a game, its JSON Schema (draft 2020-12, generated from the
 * game's fields, dictionaries and effect types), the check of an incoming bundle (Polish
 * problems) and the import plan (the new game.yaml content and the cards of each element,
 * with a summary). Games (games.ts) reads and writes the files.
 */
import { z } from 'zod';
import {
  BASE_SET,
  bindingField,
  cardSet,
  designRef,
  DRAFT_SET,
  expansionSet,
  GameIdSchema,
  GameSetSchema,
  GROWABLE_KINDS,
  isGameSet,
  migrateGameRaw,
  parseBinding,
  parseGame,
  type GameDef,
  type GameEffectParam,
  type GameField,
  type GameSet,
  type GameType,
} from '../../src/schema.ts';
import { checkTypeCard } from './game-compile.ts';

export const BUNDLE_FORMAT = 'card-forge-game/1';
export const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';

/** A field as the bundle carries it: data only (no slot, growth or plate). */
export interface BundleField {
  id: string;
  label: string;
  kind: GameField['kind'];
  variable?: string;
  required: boolean;
  range?: [number, number];
  help?: string;
}

export interface BundleCard {
  id: string;
  count: number;
  /** The card's own set, only when it differs from its element's. */
  set?: GameSet;
  /** Field id -> value, in the element's field order; empty values are left out. */
  values: Record<string, unknown>;
}

export interface BundleElement {
  id: string;
  name: string;
  kind: GameType['kind'];
  set: GameSet;
  description?: string;
  fields: BundleField[];
  cards: BundleCard[];
}

export interface BundleGame {
  name: string;
  description?: string;
  variables: GameDef['variables'];
  effects: GameDef['effects'];
  styles: GameDef['styles'];
  expansions: GameDef['expansions'];
}

export interface GameBundle {
  format: typeof BUNDLE_FORMAT;
  id: string;
  /** The sets the bundle covers (base, expansion:<id>, draft). */
  sets: GameSet[];
  game: BundleGame;
  elements: BundleElement[];
}

/** Card keys that are not field values (`vars` and `back` are looks, kept by an import). */
const RESERVED = new Set(['id', 'count', 'vars', 'back', 'set']);
/** Field keys that belong to the look of an element, never to the bundle. */
const LOOK_FIELD_KEYS = ['slot', 'grow', 'max', 'plate'] as const;

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || (isPlain(v) && Object.keys(v).length === 0);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Every set of a game, in order: base, the expansions, the workshop. */
export function allSets(game: { expansions: Record<string, unknown> }): GameSet[] {
  return [BASE_SET, ...Object.keys(game.expansions).map(expansionSet), DRAFT_SET];
}

/** The sets a bundle is published with: base and the expansions, never the workshop. */
export const releasedSets = (game: { expansions: Record<string, unknown> }): GameSet[] => allSets(game).filter((s) => s !== DRAFT_SET);

/**
 * The sets of a request (`base,expansion:zima`), in the game's order; empty or missing: every
 * set. Unknown sets are refused (Polish).
 */
export function parseSets(game: Pick<GameDef, 'expansions'>, value: string | null | undefined): GameSet[] {
  const all = allSets(game);
  if (value === null || value === undefined || value.trim() === '') return all;
  const wanted = value.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((s) => !isGameSet(game, s));
  if (unknown.length) throw new BundleError(`Nieznany zestaw: ${unknown.join(', ')} (zestawy gry: ${all.join(', ')}).`);
  return all.filter((s) => wanted.includes(s));
}

/** A problem of a bundle or a request (Polish); `details` lists the single problems. */
export class BundleError extends Error {
  readonly details: string[];
  constructor(message: string, details: string[] = []) {
    super(message);
    this.details = details;
  }
}

/**
 * Whether an element belongs in a bundle of `sets`: its set is one of them, or one of its
 * cards is. An element in the workshop is a draft as a whole: only a bundle with the workshop
 * has it.
 */
export function elementInSets(type: Pick<GameType, 'set'>, cards: readonly object[], sets: ReadonlySet<string>): boolean {
  if (type.set === DRAFT_SET && !sets.has(DRAFT_SET)) return false;
  return sets.has(type.set) || cards.some((c) => sets.has(cardSet(type, c)));
}

/* ------------------------------------------------------------------ export */

export function bundleField(f: GameField): BundleField {
  return {
    id: f.id,
    label: f.label,
    kind: f.kind,
    ...(f.variable !== undefined ? { variable: f.variable } : {}),
    required: f.required,
    ...(f.range !== undefined ? { range: f.range } : {}),
    ...(f.help !== undefined ? { help: f.help } : {}),
  };
}

/** A card of deck.yaml as the bundle carries it: values checked and in field order. */
export function bundleCard(game: GameDef, type: GameType, raw: Record<string, unknown>): BundleCard {
  const values = Object.fromEntries(Object.entries(raw).filter(([k]) => !RESERVED.has(k)));
  const checked = checkTypeCard(game, type, values).card;
  const out: Record<string, unknown> = {};
  for (const f of type.fields) {
    // A wrong value is carried as written (the import reports it).
    const v = Object.hasOwn(checked, f.id) ? checked[f.id] : values[f.id];
    if (!isEmpty(v)) out[f.id] = v;
  }
  const set = cardSet(type, raw);
  return {
    id: String(raw.id),
    count: typeof raw.count === 'number' ? raw.count : 1,
    ...(set !== type.set ? { set } : {}),
    values: out,
  };
}

export function bundleGame(game: GameDef): BundleGame {
  return {
    name: game.name,
    ...(game.description !== undefined ? { description: game.description } : {}),
    variables: game.variables,
    effects: game.effects,
    styles: game.styles,
    expansions: game.expansions,
  };
}

/**
 * The bundle of a game: the dictionaries, effect types, styles and expansions in full, and
 * the elements and cards of `sets` (see elementInSets). `cards`: type id -> deck.yaml cards.
 */
export function exportBundle(id: string, game: GameDef, cards: Record<string, Record<string, unknown>[]>, sets: readonly GameSet[]): GameBundle {
  const wanted = new Set<string>(sets);
  const elements: BundleElement[] = [];
  for (const type of game.types) {
    const deck = cards[type.id] ?? [];
    if (!elementInSets(type, deck, wanted)) continue;
    elements.push({
      id: type.id,
      name: type.name,
      kind: type.kind,
      set: type.set,
      ...(type.description !== undefined ? { description: type.description } : {}),
      fields: type.fields.map(bundleField),
      cards: deck.filter((c) => wanted.has(cardSet(type, c))).map((c) => bundleCard(game, type, c)),
    });
  }
  return { format: BUNDLE_FORMAT, id, sets: [...sets], game: bundleGame(game), elements };
}

/** The file text of a bundle or schema (stable: the same game gives the same bytes). */
export const bundleJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/* ------------------------------------------------------------------ JSON Schema */

type Schema = Record<string, unknown>;

const amountsSchema = (variable: string): Schema => ({
  type: 'object',
  propertyNames: { $ref: `#/$defs/variable-${variable}` },
  additionalProperties: { type: 'integer', minimum: 1, maximum: 999 },
});

function paramSchema(p: GameEffectParam): Schema {
  const titled = (s: Schema): Schema => ({ title: p.label, ...s, ...(p.default !== undefined && p.default !== null ? { default: p.default } : {}) });
  switch (p.kind) {
    case 'number':
      return titled({ type: 'number' });
    case 'text':
      return titled({ type: 'string' });
    case 'flag':
      return titled({ type: 'boolean' });
    case 'choice':
      return titled({ $ref: `#/$defs/variable-${p.variable}` });
    case 'choices':
      return titled({ type: 'array', items: { $ref: `#/$defs/variable-${p.variable}` } });
    case 'amounts':
      return titled({ $ref: `#/$defs/amounts-${p.variable}` });
    case 'options':
      return titled({ type: 'array', items: { $ref: `#/$defs/amounts-${p.variable}` } });
  }
}

function fieldSchema(f: GameField): Schema {
  const base: Schema = { title: f.label, ...(f.help !== undefined ? { description: f.help } : {}) };
  switch (f.kind) {
    case 'text':
    case 'richtext':
    case 'value':
      return { ...base, type: ['string', 'number'] };
    case 'number':
      return { ...base, type: 'number', ...(f.range ? { minimum: f.range[0], maximum: f.range[1] } : {}) };
    case 'choice':
      return { ...base, $ref: `#/$defs/variable-${f.variable}` };
    case 'icons':
      return { ...base, anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
    case 'art':
      return { ...base, type: 'string' };
    case 'amounts':
      return { ...base, $ref: `#/$defs/amounts-${f.variable}` };
    case 'effects':
      return { ...base, type: 'array', items: { $ref: '#/$defs/effect' } };
  }
}

/**
 * The JSON Schema (draft 2020-12) of a game's bundle: element ids, fields and their kinds,
 * dictionary keys as enums, effect types with typed parameters, the game's sets.
 */
export function bundleSchema(id: string, game: GameDef, sets: readonly GameSet[] = allSets(game)): Schema {
  const defs: Record<string, Schema> = {};
  defs.set = { enum: [...sets] };
  // Elements of the workshop only in a schema with the workshop (like the bundle).
  const types = game.types.filter((t) => t.set !== DRAFT_SET || sets.includes(DRAFT_SET));
  defs['card-id'] = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]*$', maxLength: 80 };
  for (const [vid, v] of Object.entries(game.variables)) {
    defs[`variable-${vid}`] = { title: v.label ?? vid, enum: Object.keys(v.values) };
    defs[`amounts-${vid}`] = { title: v.label ?? vid, ...amountsSchema(vid) };
  }
  const effects = Object.entries(game.effects);
  for (const [eid, e] of effects) {
    const required = e.params.filter((p) => p.default === undefined && p.kind !== 'flag').map((p) => p.id);
    defs[`effect-${eid}`] = {
      title: e.label,
      type: 'object',
      properties: { type: { const: eid }, ...Object.fromEntries(e.params.map((p) => [p.id, paramSchema(p)])) },
      required: ['type', ...required],
      additionalProperties: false,
    };
  }
  defs.effect = effects.length ? { oneOf: effects.map(([eid]) => ({ $ref: `#/$defs/effect-${eid}` })) } : { not: {} };
  const field: Schema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      label: { type: 'string' },
      kind: { type: 'string' },
      variable: { type: 'string' },
      required: { type: 'boolean' },
      range: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
      help: { type: 'string' },
    },
    required: ['id', 'label', 'kind', 'required'],
    additionalProperties: false,
  };
  defs.field = field;
  for (const t of types) {
    defs[`values-${t.id}`] = {
      type: 'object',
      properties: Object.fromEntries(t.fields.map((f) => [f.id, fieldSchema(f)])),
      required: t.fields.filter((f) => f.required).map((f) => f.id),
      additionalProperties: false,
    };
    defs[`element-${t.id}`] = {
      title: t.name,
      type: 'object',
      properties: {
        id: { const: t.id },
        name: { type: 'string' },
        kind: { enum: ['cards', 'tokens', 'board', 'other'] },
        set: { $ref: '#/$defs/set' },
        description: { type: 'string' },
        fields: { type: 'array', items: { $ref: '#/$defs/field' } },
        cards: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { $ref: '#/$defs/card-id' },
              count: { type: 'integer', minimum: 0, maximum: 999 },
              set: { $ref: '#/$defs/set' },
              values: { $ref: `#/$defs/values-${t.id}` },
            },
            required: ['id', 'count', 'values'],
            additionalProperties: false,
          },
        },
      },
      required: ['id', 'name', 'kind', 'set', 'fields', 'cards'],
      additionalProperties: false,
    };
  }
  const record = (value: Schema): Schema => ({ type: 'object', additionalProperties: value });
  return {
    $schema: JSON_SCHEMA_DIALECT,
    $id: `urn:card-forge:game:${id}:bundle`,
    title: `${game.name}: pakiet gry (${BUNDLE_FORMAT})`,
    type: 'object',
    properties: {
      $schema: { type: 'string' },
      format: { const: BUNDLE_FORMAT },
      id: { const: id },
      sets: { type: 'array', items: { $ref: '#/$defs/set' }, uniqueItems: true },
      game: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          variables: record({ type: 'object', properties: { label: { type: 'string' }, values: record({ type: 'object' }) }, required: ['values'] }),
          effects: record({ type: 'object', properties: { label: { type: 'string' }, params: { type: 'array' }, text: { type: 'string' }, graphic: { type: 'string' } }, required: ['label'] }),
          styles: record({ type: 'object', properties: { label: { type: 'string' } } }),
          expansions: record({
            type: 'object',
            properties: {
              label: { type: 'string' },
              variants: {
                type: 'array',
                items: { type: 'object', properties: { element: { type: 'string' }, base: { type: 'string' }, card: { type: 'string' } }, required: ['element', 'base', 'card'] },
              },
            },
          }),
        },
        required: ['name', 'variables', 'effects', 'styles', 'expansions'],
        additionalProperties: false,
      },
      elements: types.length
        ? { type: 'array', items: { oneOf: types.map((t) => ({ $ref: `#/$defs/element-${t.id}` })) } }
        : { type: 'array', maxItems: 0 },
    },
    required: ['format', 'id', 'game', 'elements'],
    additionalProperties: false,
    $defs: defs,
  };
}

/* ------------------------------------------------------------------ import: the bundle */

const CARD_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

const BundleCardInput = z.strictObject({
  id: z.string({ error: 'musi być tekstem' }).max(80, 'najwyżej 80 znaków').regex(CARD_ID_RE, 'identyfikator karty: litery, cyfry, _ lub -, na początku litera'),
  count: z.number({ error: 'liczba kopii musi być liczbą' }).int('liczba kopii musi być całkowita').min(0, 'liczba kopii od 0 do 999').max(999, 'liczba kopii od 0 do 999').default(1),
  set: GameSetSchema.optional(),
  values: z.record(z.string(), z.unknown(), { error: 'wartości karty: obiekt pole -> wartość' }).default({}),
});

const BundleElementInput = z.strictObject({
  id: GameIdSchema,
  name: z.unknown(),
  kind: z.unknown().optional(),
  set: z.unknown().optional(),
  description: z.unknown().optional(),
  fields: z.array(z.record(z.string(), z.unknown(), { error: 'pole: obiekt' }), { error: 'pola: lista' }),
  cards: z.array(BundleCardInput, { error: 'karty: lista' }).default([]),
});

const BundleInput = z.strictObject({
  $schema: z.string().optional(),
  format: z.unknown(),
  id: GameIdSchema,
  sets: z.array(GameSetSchema, { error: 'zestawy: lista' }).optional(),
  game: z.strictObject({
    name: z.unknown(),
    description: z.unknown().optional(),
    variables: z.unknown().optional(),
    effects: z.unknown().optional(),
    styles: z.unknown().optional(),
    expansions: z.unknown().optional(),
  }),
  elements: z.array(BundleElementInput, { error: 'elementy: lista' }),
});

type BundleInputT = z.output<typeof BundleInput>;

/** A bundle that passed the structural check (the game is checked when the import is planned). */
export interface IncomingBundle {
  id: string;
  /** The sets the bundle covers (missing in the file: every set of its game). */
  sets: GameSet[] | null;
  game: BundleInputT['game'];
  elements: BundleInputT['elements'];
}

const ERROR_MAP = z.locales.pl().localeError;

/** Checks the structure of an incoming bundle; problems (Polish) as a BundleError. */
export function readBundle(raw: unknown): IncomingBundle {
  if (!isPlain(raw)) throw new BundleError('To nie jest pakiet gry: oczekiwano obiektu JSON.');
  if (raw.format !== BUNDLE_FORMAT) {
    throw new BundleError(`To nie jest pakiet gry card-forge: pole „format” musi mieć wartość „${BUNDLE_FORMAT}”${typeof raw.format === 'string' ? ` (jest „${raw.format}”)` : ''}.`);
  }
  const r = BundleInput.safeParse(raw, { error: ERROR_MAP });
  if (!r.success) throw new BundleError('Pakiet gry ma błędy.', r.error.issues.map((i) => `${i.path.length ? i.path.join('.') : 'pakiet'}: ${i.message}`));
  const problems: string[] = [];
  const ids = new Map<string, number>();
  r.data.elements.forEach((e, i) => {
    if (ids.has(e.id)) problems.push(`elements.${i}.id: element „${e.id}” występuje dwa razy (także elements.${ids.get(e.id)})`);
    ids.set(e.id, i);
    const cards = new Map<string, number>();
    e.cards.forEach((c, j) => {
      if (cards.has(c.id)) problems.push(`elements.${i}.cards.${j}.id: karta „${c.id}” występuje dwa razy w elemencie „${e.id}”`);
      cards.set(c.id, j);
    });
  });
  if (problems.length) throw new BundleError('Pakiet gry ma błędy.', problems);
  return { id: r.data.id, sets: r.data.sets ?? null, game: r.data.game, elements: r.data.elements };
}

/* ------------------------------------------------------------------ import: the plan */

export type ElementStatus = 'added' | 'changed' | 'removed' | 'unchanged';

export interface ElementSummary {
  id: string;
  name: string;
  status: ElementStatus;
  /** The element has a look in at least one style (a new element never has). */
  design: boolean;
  cards: { added: string[]; changed: string[]; removed: string[]; unchanged: number };
}

/** What an import changes (shown before it is applied). */
export interface ImportSummary {
  id: string;
  name: string;
  /** The game exists: the bundle updates it; else it creates it. */
  exists: boolean;
  sets: GameSet[];
  /** Parts of the game that change (Polish): nazwa, opis, słowniki, efekty, style, dodatki. */
  game: string[];
  elements: ElementSummary[];
  totals: { elements: Record<ElementStatus, number>; cards: { added: number; changed: number; removed: number; unchanged: number } };
  /** Not blocking (Polish): required values missing, elements without a look, … */
  warnings: string[];
}

/** One card of an element after the import, in deck order. */
export interface PlannedCard {
  id: string;
  /** From the bundle (written), or kept as it is (outside the bundle's sets). */
  from: 'bundle' | 'kept';
  /** The card's set (a kept card stays in its set, also when its element moves). */
  set: GameSet;
  /** For `bundle`: the values (checked) and the count. */
  values?: Record<string, unknown>;
  count?: number;
}

export interface ElementPlan {
  id: string;
  /** The element's cards after the import, in order (empty: the deck is deleted). */
  cards: PlannedCard[];
  /** The deck needs writing (cards added, changed, removed, moved, or their own set). */
  dirty: boolean;
  /** Fields removed from the element: their values are taken out of kept cards too. */
  removedFields: string[];
}

export interface ImportPlan {
  summary: ImportSummary;
  /** The game to write into game.yaml (comments of unchanged parts are kept by the writer). */
  raw: Record<string, unknown>;
  game: GameDef;
  elements: ElementPlan[];
  /** Elements removed from the game: their decks and derived templates are deleted. */
  removed: string[];
}

/** The current state of a game for an import: game.yaml as written and parsed, and each deck's cards. */
export interface ImportTarget {
  raw: Record<string, unknown>;
  game: GameDef;
  cards: Record<string, Record<string, unknown>[]>;
}

/**
 * Orders ids after an import: ids in `stay` keep their places; the other places of
 * `existing` take the incoming ids in their order; incoming ids left over go after the last
 * such place (at the end when there is none).
 */
export function mergeOrder(existing: readonly string[], stay: ReadonlySet<string>, incoming: readonly string[]): string[] {
  const out: string[] = [];
  let next = 0;
  let after = -1;
  for (const id of existing) {
    if (stay.has(id)) {
      out.push(id);
      continue;
    }
    if (next < incoming.length) {
      out.push(incoming[next++]!);
      after = out.length;
    } else if (after === -1) after = out.length;
  }
  out.splice(after === -1 ? out.length : after, 0, ...incoming.slice(next));
  return out;
}

/** Keeps the entries of `before` whose value did not change (comments and shorthands stay). */
function mergeRecord(previous: unknown, before: Record<string, unknown> | undefined, after: Record<string, unknown>): Record<string, unknown> {
  const prev = isPlain(previous) ? previous : {};
  return Object.fromEntries(Object.entries(after).map(([k, v]) => [k, before && Object.hasOwn(before, k) && Object.hasOwn(prev, k) && same(before[k], v) ? prev[k] : v]));
}

/** A field of game.yaml from a bundle field, with the look (slot, growth, plate) of the field it replaces. */
function fieldRaw(incoming: Record<string, unknown>, previous: Record<string, unknown> | undefined): Record<string, unknown> {
  const data = Object.fromEntries(Object.entries(incoming).filter(([k]) => !(LOOK_FIELD_KEYS as readonly string[]).includes(k)));
  const out: Record<string, unknown> = { id: data.id, label: data.label, kind: data.kind };
  if (data.variable !== undefined) out.variable = data.variable;
  if (previous?.slot !== undefined) out.slot = previous.slot;
  if (data.required === true || (data.required !== undefined && data.required !== false)) out.required = data.required;
  const growable = (GROWABLE_KINDS as readonly unknown[]).includes(data.kind);
  if (growable && previous?.grow !== undefined) out.grow = previous.grow;
  if (growable && previous?.max !== undefined) out.max = previous.max;
  if (previous?.plate !== undefined) out.plate = previous.plate;
  for (const [k, v] of Object.entries(data)) if (!Object.hasOwn(out, k) && k !== 'required') out[k] = v;
  return out;
}

/** A raw type without the bindings (`designs.<style>.bind`) of fields it does not have; the same object when none. */
function withoutStaleBindings(t: Record<string, unknown>): Record<string, unknown> {
  if (!isPlain(t.designs)) return t;
  const ids = new Set((Array.isArray(t.fields) ? t.fields : []).map((f) => (isPlain(f) ? f.id : undefined)));
  let changed = false;
  const designs: Record<string, unknown> = {};
  for (const [style, value] of Object.entries(t.designs)) {
    const ref = designRef(value);
    if (!isPlain(value) || !ref.bind) {
      designs[style] = value;
      continue;
    }
    const bind = Object.fromEntries(
      Object.entries(ref.bind).filter(([, b]) => {
        const r = parseBinding(b);
        return 'problem' in r || ids.has(bindingField(r.binding).field);
      }),
    );
    if (Object.keys(bind).length !== Object.keys(ref.bind).length) changed = true;
    designs[style] = { ...value, bind };
  }
  return changed ? { ...t, designs } : t;
}

/** The data part of a game.yaml type, to compare with a bundle element. */
const elementData = (t: GameType) => ({ name: t.name, kind: t.kind, set: t.set, description: t.description, fields: t.fields.map(bundleField) });

/** A planned card in the canonical form used to compare (its effective set). */
const canonical = (c: { id: string; count: number; set: GameSet; values: Record<string, unknown> }) =>
  JSON.stringify([c.id, c.count, c.set, Object.entries(c.values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);

/**
 * Plans an import of `bundle` into game `id`: `target` is the game as it is (null: a new
 * game). Throws a BundleError (Polish) when the result would not be a valid game or a card
 * has wrong values. Designs are not checked here (Games checks them against the library).
 */
export function planImport(id: string, bundle: IncomingBundle, target: ImportTarget | null): ImportPlan {
  const oldGame = target?.game ?? null;
  const oldRaw = target ? (migrateGameRaw(target.raw).raw as Record<string, unknown>) : null;
  const oldTypesRaw = new Map<string, Record<string, unknown>>();
  for (const t of Array.isArray(oldRaw?.types) ? oldRaw.types : []) if (isPlain(t) && typeof t.id === 'string') oldTypesRaw.set(t.id, t);
  const oldBundleGame = oldGame ? bundleGame(oldGame) : null;
  const inc = bundle.game;

  /* --- game-level parts --- */
  const raw: Record<string, unknown> = {};
  raw.name = inc.name;
  if (inc.description !== undefined) raw.description = inc.description;
  if (oldRaw && Object.hasOwn(oldRaw, 'private')) raw.private = oldRaw.private;
  // A part the bundle leaves out stays as it is.
  for (const key of ['styles', 'expansions', 'variables', 'effects'] as const) {
    const value = inc[key];
    if (value === undefined) {
      if (oldRaw && Object.hasOwn(oldRaw, key)) raw[key] = oldRaw[key];
      continue;
    }
    raw[key] = isPlain(value) ? mergeRecord(oldRaw?.[key], oldBundleGame?.[key] as Record<string, unknown> | undefined, value) : value;
  }
  // The game's sets after the import (an invalid game is reported below).
  const expansionsAfter = isPlain(raw.expansions) ? raw.expansions : {};
  const setsAfter = allSets({ expansions: expansionsAfter });
  const sets = bundle.sets ?? setsAfter;
  const scope = new Set<string>(sets);
  const styleIds = isPlain(raw.styles) ? Object.keys(raw.styles) : null;

  /* --- elements: game.yaml types --- */
  const incoming = new Map(bundle.elements.map((e) => [e.id, e]));
  const oldTypes = oldGame?.types ?? [];
  const oldCards = target?.cards ?? {};
  const types: Record<string, unknown>[] = [];
  const typeRawOf = new Map<string, Record<string, unknown>>();
  for (const e of bundle.elements) {
    const prev = oldTypesRaw.get(e.id);
    const prevType = oldTypes.find((t) => t.id === e.id);
    const incomingData = { name: e.name, kind: e.kind ?? 'cards', set: e.set ?? BASE_SET, description: e.description, fields: e.fields };
    let t: Record<string, unknown>;
    if (prev && prevType && same(elementData(prevType), { ...incomingData, fields: e.fields.map((f) => normalizeFieldForCompare(f)) })) t = prev;
    else {
      t = prev ? { ...prev } : {};
      t.id = e.id;
      t.name = e.name;
      if (e.kind !== undefined && (e.kind !== 'cards' || Object.hasOwn(t, 'kind'))) t.kind = e.kind;
      else if (e.kind === undefined) delete t.kind;
      if (e.description !== undefined) t.description = e.description;
      else delete t.description;
      if (e.set !== undefined && (e.set !== BASE_SET || Object.hasOwn(t, 'set'))) t.set = e.set;
      else if (e.set === undefined) delete t.set;
      const prevFields = new Map<string, Record<string, unknown>>();
      for (const f of Array.isArray(prev?.fields) ? prev.fields : []) if (isPlain(f) && typeof f.id === 'string') prevFields.set(f.id, f);
      t.fields = e.fields.map((f) => {
        const pf = typeof f.id === 'string' ? prevFields.get(f.id) : undefined;
        const pff = prevType?.fields.find((x) => x.id === f.id);
        if (pf && pff && same(bundleField(pff), normalizeFieldForCompare(f))) return pf;
        return fieldRaw(f, pf);
      });
    }
    types.push(t);
    typeRawOf.set(e.id, t);
  }
  // Elements outside the bundle stay when they are outside its sets, or still have cards there.
  const removedTypes: string[] = [];
  const keptTypes = new Set<string>();
  for (const t of oldTypes) {
    if (incoming.has(t.id)) continue;
    const cards = oldCards[t.id] ?? [];
    if (!elementInSets(t, cards, scope)) {
      keptTypes.add(t.id);
      continue;
    }
    const left = cards.filter((c) => !scope.has(cardSet(t, c)));
    if (left.length || !scope.has(t.set)) keptTypes.add(t.id);
    else removedTypes.push(t.id);
  }
  const order = mergeOrder(
    oldTypes.map((t) => t.id),
    keptTypes,
    bundle.elements.map((e) => e.id),
  );
  raw.types = order.map((tid) => typeRawOf.get(tid) ?? oldTypesRaw.get(tid)!).filter((t) => t !== undefined);
  // Designs of styles the game no longer has are dropped (the others are kept).
  if (styleIds) {
    raw.types = (raw.types as Record<string, unknown>[]).map((t) => {
      if (!isPlain(t.designs) || Object.keys(t.designs).every((s) => styleIds.includes(s))) return t;
      return { ...t, designs: Object.fromEntries(Object.entries(t.designs).filter(([s]) => styleIds.includes(s))) };
    });
  }
  // Bindings of fields the bundle removed go with them (the slot is left out until rebound).
  raw.types = (raw.types as Record<string, unknown>[]).map(withoutStaleBindings);

  const parsed = parseGame(raw);
  if (!parsed.ok) throw new BundleError('Gra z pakietu ma błędy.', parsed.problems.map((p) => p.replace(/^types\.(\d+)/, (m, i: string) => `${m} (${String((raw.types as Record<string, unknown>[])[Number(i)]?.id ?? '?')})`)));
  const game = parsed.game;
  for (const s of sets) {
    if (!isGameSet(game, s)) throw new BundleError(`Pakiet obejmuje zestaw „${s}”, którego gra nie ma.`);
  }

  /* --- cards --- */
  const problems: string[] = [];
  const warnings: string[] = [];
  const elements: ElementPlan[] = [];
  const summaries: ElementSummary[] = [];
  for (const type of game.types) {
    const oldType = oldTypes.find((t) => t.id === type.id) ?? null;
    const prev = oldCards[type.id] ?? [];
    const e = incoming.get(type.id);
    const removedFields = oldType ? oldType.fields.filter((f) => !type.fields.some((x) => x.id === f.id)).map((f) => f.id) : [];
    const summary: ElementSummary = { id: type.id, name: type.name, status: 'unchanged', design: Object.keys(type.designs).length > 0, cards: { added: [], changed: [], removed: [], unchanged: 0 } };
    if (!e) {
      // Kept element: only its cards in the bundle's sets go.
      const inScope = prev.filter((c) => oldType && scope.has(cardSet(oldType, c)) && elementInSets(oldType, prev, scope));
      summary.cards.removed = inScope.map((c) => String(c.id));
      const cards: PlannedCard[] = prev.filter((c) => !inScope.includes(c)).map((c) => ({ id: String(c.id), from: 'kept', set: cardSet(oldType!, c) }));
      summary.cards.unchanged = cards.length;
      if (summary.cards.removed.length || removedFields.length || !same(elementData(oldType!), elementData(type))) summary.status = 'changed';
      elements.push({ id: type.id, cards, dirty: summary.cards.removed.length > 0 || removedFields.length > 0, removedFields });
      summaries.push(summary);
      continue;
    }
    if (!oldType) summary.status = 'added';
    const where = `${type.name} (${type.id})`;
    const byId = new Map(prev.map((c) => [String(c.id), c]));
    const planned = new Map<string, PlannedCard>();
    for (const c of e.cards) {
      const effective = c.set ?? type.set;
      if (!scope.has(effective)) problems.push(`${where}, karta „${c.id}”: zestaw „${effective}” jest poza zestawami pakietu (${sets.join(', ')})`);
      if (!isGameSet(game, effective)) problems.push(`${where}, karta „${c.id}”: gra nie ma zestawu „${effective}”`);
      for (const key of Object.keys(c.values)) {
        if (RESERVED.has(key)) problems.push(`${where}, karta „${c.id}”: „${key}” nie jest polem (id, count i set są obok values, wygląd karty nie jest częścią pakietu)`);
      }
      const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(c.values).filter(([k]) => !RESERVED.has(k))));
      for (const p of check.problems) problems.push(`${where}, karta „${c.id}”: ${p}`);
      for (const m of check.missing) warnings.push(`${where}, karta „${c.id}”: ${m}`);
      const values: Record<string, unknown> = {};
      for (const f of type.fields) if (Object.hasOwn(check.card, f.id) && !isEmpty(check.card[f.id])) values[f.id] = check.card[f.id];
      planned.set(c.id, { id: c.id, from: 'bundle', set: effective as GameSet, values, count: c.count });
      const old = byId.get(c.id);
      if (!old || !oldType) summary.cards.added.push(c.id);
      else {
        const was = bundleCard(oldGame!, oldType, old);
        if (canonical({ ...was, set: cardSet(oldType, old) }) === canonical({ id: c.id, count: c.count, set: effective as GameSet, values })) summary.cards.unchanged++;
        else summary.cards.changed.push(c.id);
      }
    }
    // Old cards in the bundle's sets that the bundle does not have are removed; the others stay.
    const stay = new Set<string>();
    for (const c of prev) {
      const cid = String(c.id);
      if (planned.has(cid)) continue;
      if (oldType && scope.has(cardSet(oldType, c))) summary.cards.removed.push(cid);
      else stay.add(cid);
    }
    const prevOrder = prev.map((c) => String(c.id));
    const order = mergeOrder(prevOrder, stay, e.cards.map((c) => c.id));
    const cards = order.map((cid): PlannedCard => planned.get(cid) ?? { id: cid, from: 'kept', set: cardSet(oldType!, byId.get(cid)!) });
    const moved = !same(prevOrder, order);
    const ownSetMoves = oldType !== null && oldType.set !== type.set && cards.some((c) => c.from === 'kept');
    const changedCards = summary.cards.added.length + summary.cards.changed.length + summary.cards.removed.length;
    if (summary.status !== 'added' && (changedCards || moved || !same(elementData(oldType!), elementData(type)))) summary.status = 'changed';
    elements.push({ id: type.id, cards, dirty: !oldType || changedCards > 0 || moved || ownSetMoves || removedFields.length > 0, removedFields });
    summaries.push(summary);
    if (!summary.design && e.cards.length) warnings.push(`${where}: element nie ma jeszcze wyglądu; karty czekają w talii, wybierz wygląd w studiu`);
  }
  for (const tid of removedTypes) {
    const t = oldTypes.find((x) => x.id === tid)!;
    summaries.push({ id: t.id, name: t.name, status: 'removed', design: Object.keys(t.designs).length > 0, cards: { added: [], changed: [], removed: (oldCards[t.id] ?? []).map((c) => String(c.id)), unchanged: 0 } });
  }
  if (problems.length) throw new BundleError('Karty w pakiecie mają niepoprawne wartości.', problems);
  for (const ep of elements) {
    const kept = ep.cards.filter((c) => c.from === 'kept').length;
    if (ep.removedFields.length && kept) warnings.push(`${ep.id}: usunięte pola (${ep.removedFields.join(', ')}) znikną też z ${kept} kart spoza pakietu`);
  }

  /* --- summary --- */
  const gameChanges: string[] = [];
  if (oldBundleGame) {
    const now = bundleGame(game);
    const labels: [keyof BundleGame, string][] = [['name', 'nazwa'], ['description', 'opis'], ['variables', 'słowniki'], ['effects', 'efekty'], ['styles', 'style'], ['expansions', 'dodatki']];
    for (const [k, label] of labels) if (!same(oldBundleGame[k], now[k])) gameChanges.push(label);
  }
  const totals: ImportSummary['totals'] = { elements: { added: 0, changed: 0, removed: 0, unchanged: 0 }, cards: { added: 0, changed: 0, removed: 0, unchanged: 0 } };
  for (const s of summaries) {
    totals.elements[s.status]++;
    totals.cards.added += s.cards.added.length;
    totals.cards.changed += s.cards.changed.length;
    totals.cards.removed += s.cards.removed.length;
    totals.cards.unchanged += s.cards.unchanged;
  }
  return {
    summary: { id, name: game.name, exists: target !== null, sets, game: gameChanges, elements: summaries, totals, warnings },
    raw,
    game,
    elements,
    removed: removedTypes,
  };
}

/** An incoming field in the bundle's form (to compare with an exported one). */
function normalizeFieldForCompare(f: Record<string, unknown>): Record<string, unknown> {
  return {
    id: f.id,
    label: typeof f.label === 'string' ? f.label.trim() : f.label,
    kind: f.kind,
    ...(f.variable !== undefined ? { variable: f.variable } : {}),
    required: f.required ?? false,
    ...(f.range !== undefined ? { range: f.range } : {}),
    ...(f.help !== undefined ? { help: f.help } : {}),
  };
}
