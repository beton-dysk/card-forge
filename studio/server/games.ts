/**
 * Games and card types in the studio workspace (docs/studio.md, "Gry i typy kart"):
 *
 *   games/<game>/game.yaml                 the game: styles, variables and card types (edited by the user)
 *   templates/<game>-<type>-<style>/       derived template of a type in a style (generated, never edited)
 *   decks/<game>-<type>/deck.yaml          the type's cards, shared by every style (edited per card);
 *                                          its `styles` block names the derived template of each style
 *   decks/<game>-<type>/_removed.yaml      values of removed fields, kept when the user confirms
 *
 * A derived template carries a hash of its sources (design files, the type, the style, the
 * game's variables). It is rebuilt whenever that hash changes: on every save of the game, after
 * a file of a design changes through the file API or undo, and lazily before the game or its
 * cards are read. Derived templates are written without history snapshots (they come from
 * their sources), so „Cofnij” undoes the user's own changes, not a rebuild. Derived templates
 * of a style the game no longer has (or the type has no design in), and the pre-style
 * `templates/<game>-<type>/`, are removed when the game compiles.
 *
 * Sets (docs/studio.md, „Zestawy”): a type is in the base game, an expansion or the workshop
 * (`types[].set`); a card may have its own `set` in deck.yaml (written only when it differs
 * from its type's). Publishing leaves the workshop out.
 *
 * Every mutation runs under one lock (read, change, write of a deck is not interleaved).
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document, isMap, isScalar, isSeq, parse, parseDocument, type Node as YamlNode } from 'yaml';
import { CardForgeError } from '../../src/errors.ts';
import { checkCard } from '../../src/fields.ts';
import type { Library } from '../../src/library.ts';
import { loadDeck, loadStyleTemplates, loadTemplate, validateDeck, withStyle, type LoadedTemplate } from '../../src/loader.ts';
import { TemplateSchema, type CardData } from '../../src/schema.ts';
import { cardSet, designRef, DRAFT_SET, GameIdSchema, migrateGameRaw, bindingField, parseBinding, parseGame, typeAssetId, typeStyleAssetId, type Binding, type GameDef, type GameSet, type GameType, type GameTypeKind } from '../../src/game-schema.ts';
import {
  addCard as appendCard,
  cardIds,
  cardRaw,
  deleteCard as removeCardAt,
  duplicateCard as duplicateCardAt,
  parseDeck,
  setCardValue,
  uniqueCardId,
  type DeckDocument,
} from '../ui/deck-doc.ts';
import { flattenCard } from '../../src/structured.ts';
import { BOMBA_COMPONENTS, BOMBA_LEGACY_SEEDS, BOMBA_PRINT_AIDS } from './bomba-components.ts';
import {
  autoBind,
  bindingLabel,
  cardIdBase,
  checkTypeAgainstDesign,
  checkTypeCard,
  compileType,
  COMPILER_VERSION,
  designSlots,
  designZones,
  GENERATED_MARK,
  sampleTypeCard,
  slug,
  structuredSpec,
  type AutoBinding,
  type CompiledBinding,
  type DesignLike,
  type DesignSlot,
  type DesignZone,
} from './game-compile.ts';
import {
  BundleError,
  bundleJson,
  bundleSchema,
  exportBundle,
  parseSets,
  planImport,
  readBundle,
  releasedSets,
  type GameBundle,
  type ImportPlan,
  type ImportSummary,
  type ImportTarget,
  type PlannedCard,
} from './game-bundle.ts';
import { StudioError } from './paths.ts';
import { collectDeck, emptyPublication, studioLibrary, writePublication } from './publish.ts';
import type { Workspace } from './workspace.ts';

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export const gameFile = (game: string) => `games/${game}/game.yaml`;
export const typeTemplateFile = (game: string, type: string, style: string) => `templates/${typeStyleAssetId(game, type, style)}/template.yaml`;
export const typeDeckFile = (game: string, type: string) => `decks/${typeAssetId(game, type)}/deck.yaml`;
export const removedFile = (game: string, type: string) => `decks/${typeAssetId(game, type)}/_removed.yaml`;

export interface GamesOptions {
  workspace: Workspace;
  repoRoot: string;
  publishedDir: string | null;
  now?: () => number;
}

/** A type in one style. */
export interface StyleStatus {
  style: string;
  label: string;
  /** The design of the type in this style, or null (the element has no look in it yet). */
  design: string | null;
  /** Derived template id: `<game>-<type>-<style>`. */
  template: string;
  /** The derived template is up to date with its design and the type. */
  compiled: boolean;
  /** Why the type cannot be compiled in this style (Polish). */
  problems: string[];
  warnings: string[];
  /** Design layers the type leaves out (no field bound to them). */
  dropped: string[];
  /** The bindings the style uses: slot -> binding (proposed ones when the style has none yet). */
  bind: Record<string, Binding>;
  /** The bindings were proposed (the style has none saved yet; saving the game keeps them). */
  autoBound: boolean;
  /** Fields this style does not show (data only). */
  unbound: string[];
}

export interface TypeStatus {
  id: string;
  name: string;
  /** Element kind (display only). */
  kind: GameTypeKind;
  /** The type's set: base, expansion:<id> or draft (its cards may override it). */
  set: GameSet;
  /** Style -> design (styles without a design are left out). */
  designs: Record<string, string>;
  /** Deck id: `<game>-<type>`. */
  deck: string;
  /** Cards in the type's deck (0 when the deck does not exist yet). */
  cards: number;
  /** Cards per set (a card's own `set`, else the type's); sets without cards are left out. */
  counts: Record<string, number>;
  /** Every game style, in order. */
  styles: StyleStatus[];
  /** Every style with a design is built and up to date. */
  compiled: boolean;
  /** Problems of every style (prefixed `[<style label>] ` when the game has several styles) (Polish). */
  problems: string[];
  warnings: string[];
}

export interface GameSummary {
  id: string;
  name: string;
  description?: string;
  private: boolean;
  /** Style id -> label, the first is the default (empty while game.yaml is invalid). */
  styles: Record<string, string>;
  /** Expansion id -> label. */
  expansions: Record<string, string>;
  types: { id: string; name: string; kind: GameTypeKind; set: GameSet; designs: Record<string, string>; deck: string; cards: number; counts: Record<string, number> }[];
  problems: string[];
}

export interface GameView {
  id: string;
  /** The validated game, or null when game.yaml is invalid (see problems). */
  game: GameDef | null;
  /** game.yaml as written. */
  text: string;
  problems: string[];
  types: TypeStatus[];
  /** Bomba only: the starter set can be completed or refreshed (installSampleMission would change something). */
  starterUpdate?: boolean;
}

export interface DesignInfo {
  id: string;
  name?: string;
  origin: 'studio' | 'public' | 'published';
  size: { width: number; height: number };
  slots: DesignSlot[];
  zones: DesignZone[];
  vars: Record<string, string>;
  /** Traced from a photo (third-party): stays private. */
  traced: boolean;
}

export interface SaveInput {
  /** The game as an object (written into game.yaml, comments of unchanged parts kept)… */
  game?: unknown;
  /** …or game.yaml text as is. */
  text?: string;
  /** Field renames per type: {<type>: {<old field>: <new field>}}; the type's cards follow. */
  renames?: Record<string, Record<string, string>>;
  /** Fields removed although cards have values: the values go to decks/<game>-<type>/_removed.yaml. */
  confirmRemove?: boolean;
}

/** Bindings the studio proposed for a design attached without any (saved with the game). */
export interface AutoBound extends AutoBinding {
  type: string;
  style: string;
  design: string;
}

/** A type compiled in memory for the preview (nothing is written). */
export interface TypePreview {
  style: string;
  design: string;
  /** The derived template as it would be written. */
  template: Record<string, unknown>;
  /** The card as its layers see it (amounts and effects as markup, views of fields filled in). */
  card: Record<string, unknown>;
  /** Each bound slot: its box in mm, what it shows, the field and the value on this card. */
  bindings: (Omit<CompiledBinding, 'binding'> & { binding: Binding; value: unknown })[];
  /** Layers left out (no field bound to them). */
  dropped: string[];
  /** Fields the style does not show. */
  unbound: string[];
  warnings: string[];
  /** Wrong card values (Polish); the preview still renders. */
  problems: string[];
  missing: string[];
}

export interface SaveResult {
  id: string;
  view: GameView;
  /** Field renames applied to cards, per type (explicit and found by slot). */
  renamed: Record<string, Record<string, string>>;
  /** Values moved to _removed.yaml: type -> field -> card ids. */
  removed: Record<string, Record<string, string[]>>;
  /** Bindings proposed for designs attached without any, and saved; with what stayed unbound. */
  autoBound: AutoBound[];
  /** Decks of types removed from the game: they stay in decks/ (nothing is deleted). */
  orphanDecks: string[];
}

export interface CardView {
  id: string;
  count: number;
  /** The card's set: its own `set`, else its type's. */
  set: GameSet;
  /** The card as written (field values, plus count/vars/back when set). */
  values: Record<string, unknown>;
  /** Wrong values (Polish). */
  problems: string[];
  /** Required fields without a value (Polish). */
  missing: string[];
}

export interface CardsView {
  game: string;
  type: GameType;
  /** Derived template of the first style with a design (the deck's default style). */
  template: string;
  /** Style -> derived template, for the styles the type has a design in. */
  templates: Record<string, string>;
  /** Deck id, or null while the type has no cards. */
  deck: string | null;
  cards: CardView[];
  /** Problems the engine finds in the deck (render-blocking: unknown icons, missing art, ...). */
  deckProblems: string[];
  /** Values of each choice field: key -> {label, color}. */
  choices: Record<string, { key: string; label: string; color?: string }[]>;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function problemsOf(err: unknown): string[] {
  if (err instanceof CardForgeError) return err.problems.map((p) => `${err.file}: ${p.path ? `${p.path}: ` : ''}${p.message}`);
  if (err instanceof StudioError) return [err.message, ...err.details];
  return [err instanceof Error ? err.message : String(err)];
}

function checkId(id: string, what: string): string {
  if (typeof id !== 'string' || !GameIdSchema.safeParse(id).success) throw new StudioError(400, `Niepoprawny identyfikator ${what}.`);
  return id;
}

function checkCardId(id: string): string {
  if (typeof id !== 'string' || !ID_RE.test(id) || id.length > 80) throw new StudioError(400, 'Niepoprawny identyfikator karty.');
  return id;
}

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** Removes undefined values (they are not YAML). */
function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean);
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, clean(v)]));
  return value;
}

/**
 * Updates a YAML node in place to hold `value`: map keys and list items that stay keep their
 * comments (list items with an `id` are matched by id), scalars keep their style.
 */
export function syncNode(doc: Document, node: unknown, value: unknown): YamlNode {
  if (isMap(node) && isPlain(value)) {
    for (const pair of [...node.items]) {
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      if (typeof key !== 'string' || !Object.hasOwn(value, key)) node.delete(pair.key);
    }
    const keys = Object.keys(value);
    keys.forEach((k, i) => {
      const v = value[k];
      const child = node.get(k, true);
      if (child !== undefined) {
        node.set(k, syncNode(doc, child, v));
        return;
      }
      // A new key goes after the key that precedes it in `value` (e.g. `designs` where `design` was).
      insertPair(doc, node, k, v, keys.slice(0, i).reverse());
    });
    return node;
  }
  if (isSeq(node) && Array.isArray(value)) {
    const byId = new Map<unknown, unknown>();
    for (const item of node.items) if (isMap(item)) byId.set(item.get('id'), item);
    node.items = value.map((v, i) => {
      const old = isPlain(v) && v.id !== undefined ? byId.get(v.id) : node.items[i];
      return old === undefined ? doc.createNode(v) : syncNode(doc, old, v);
    });
    return node;
  }
  if (isScalar(node) && (value === null || typeof value !== 'object')) {
    if (node.value !== value) node.value = value;
    return node;
  }
  return doc.createNode(value) as YamlNode;
}

const pairKey = (pair: { key: unknown }) => (isScalar(pair.key) ? pair.key.value : pair.key);

/** Inserts `key: value` into a map right after the first of `after` it has (at the start when none). */
function insertPair(doc: Document, map: { items: { key: unknown }[] }, key: string, value: unknown, after: readonly string[]): void {
  let at = 0;
  for (const a of after) {
    const i = map.items.findIndex((p) => pairKey(p) === a);
    if (i >= 0) {
      at = i + 1;
      break;
    }
  }
  map.items.splice(at, 0, doc.createPair(key, value) as (typeof map.items)[number]);
}

/** Sets a top-level key of a YAML document in place (comments kept), or inserts it after the first of `after` it has. */
function setTopKey(doc: Document, key: string, value: unknown, after: readonly string[]): void {
  const map = doc.contents;
  if (!isMap(map)) return;
  const node = map.get(key, true);
  if (node !== undefined) map.set(key, syncNode(doc, node, value));
  else insertPair(doc, map, key, value, after);
}

/** game.yaml text for a game object, keeping what it can of `previous` (comments, order, styles). */
export function gameYaml(value: unknown, previous?: string): string {
  const doc = previous ? parseDocument(previous) : new Document();
  if (!previous || doc.errors.length || !isMap(doc.contents)) {
    const fresh = new Document(value);
    fresh.commentBefore = ' Gra w studiu card-forge (docs/studio.md, „Gry i typy kart”).';
    return fresh.toString();
  }
  doc.contents = syncNode(doc, doc.contents, value) as typeof doc.contents;
  const styles = doc.get('styles', true);
  if (isMap(styles) && isPlain(value) && isPlain(value.styles)) {
    // Unlike other YAML maps, style order selects the game's default.
    const order = new Map(Object.keys(value.styles).map((id, i) => [id, i]));
    styles.items.sort((a, b) => order.get(String(pairKey(a)))! - order.get(String(pairKey(b)))!);
  }
  return doc.toString();
}

/** The first declared style is the default. Its look and bindings are inherited together. */
function designStyle(game: GameDef, type: GameType, style: string): string {
  return type.designs[style] === undefined ? Object.keys(game.styles)[0]! : style;
}

function effectiveDesigns(game: GameDef, type: GameType): Record<string, string> {
  return Object.fromEntries(typeStyles(game, type).map((style) => [style, type.designs[designStyle(game, type, style)]!]));
}

/** The styles of a type with a local or inherited design, in the game's order. */
export const typeStyles = (game: GameDef, type: GameType): string[] => Object.keys(game.styles).filter((s) => type.designs[designStyle(game, type, s)] !== undefined);

/** The engine's deck `styles` block of a type: each style's derived template and label. */
export function deckStylesBlock(gameId: string, game: GameDef, type: GameType, styles: readonly string[]): Record<string, { template: string; label: string }> {
  return Object.fromEntries(styles.map((s) => [s, { template: typeStyleAssetId(gameId, type.id, s), label: game.styles[s]?.label ?? s }]));
}

/**
 * deck.yaml text of a card type's deck: the cards are shared, the `styles` block names the
 * derived template of each style (default: the styles the type has a design in).
 */
export function typeDeckYaml(gameId: string, game: GameDef, type: GameType, cards: Record<string, unknown>[], styles: readonly string[] = typeStyles(game, type)): string {
  if (!styles.length) throw new StudioError(409, `Typ „${type.name}” nie ma jeszcze wyglądu w żadnym stylu.`);
  const def: Record<string, unknown> = { name: `${game.name}: ${type.name}`, styles: deckStylesBlock(gameId, game, type, styles), defaultStyle: styles[0], lang: 'pl' };
  if (type.back !== undefined) def.back = type.back;
  def.cards = cards;
  const doc = new Document(def);
  doc.commentBefore = ` Karty typu „${type.name}” gry „${game.name}” (games/${gameId}/game.yaml), wspólne dla wszystkich stylów. Edytuj je w studiu.`;
  return doc.toString();
}

/** The header of a derived template. */
function generatedHeader(game: string, type: GameType, style: string, design: string, hash: string): string {
  return [
    GENERATED_MARK,
    `# Zbudowany z games/${game}/game.yaml (typ „${type.id}”, styl „${style}”) i wyglądu templates/${design}/.`,
    '# Nie edytuj tego pliku: zmień wygląd albo typ karty, a studio zbuduje go od nowa.',
    `# derived: ${game}/${type.id}/${style}`,
    `# source: ${hash}`,
    '',
  ].join('\n');
}

/** Which game, type and style a derived template was built from (style null: built before styles). */
export function derivedOf(text: string): { game: string; type: string; style: string | null } | null {
  if (!text.startsWith(GENERATED_MARK)) return null;
  const m = /^# derived: ([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/m.exec(text);
  if (m) return { game: m[1]!, type: m[2]!, style: m[3]! };
  const old = /^# Zbudowany z games\/([^/]+)\/game\.yaml \(typ „([^”]+)”\)/m.exec(text);
  return old ? { game: old[1]!, type: old[2]!, style: null } : null;
}

export class Games {
  private readonly opts: GamesOptions;
  private readonly workspace: Workspace;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: GamesOptions) {
    this.opts = opts;
    this.workspace = opts.workspace;
  }

  /** Runs `fn` after every earlier game mutation finished. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async library(): Promise<{ lib: Library; studio: Set<string> }> {
    return studioLibrary(this.workspace, this.opts.repoRoot, this.opts.publishedDir);
  }

  /* ---------------------------------------------------------------- reading */

  async ids(): Promise<string[]> {
    const files = await this.workspace.list(['games']);
    return files.map((f) => /^games\/([^/]+)\/game\.yaml$/.exec(f.path)?.[1]).filter((id): id is string => id !== undefined && GameIdSchema.safeParse(id).success);
  }

  /** game.yaml text and its validated content (null with problems when invalid). */
  async read(id: string): Promise<{ text: string; game: GameDef | null; raw: unknown; problems: string[] }> {
    checkId(id, 'gry');
    if (!(await this.workspace.has(gameFile(id)))) throw new StudioError(404, `Nie ma gry „${id}”.`);
    const text = await this.workspace.readText(gameFile(id));
    const doc = parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length) return { text, game: null, raw: null, problems: doc.errors.map((e) => `game.yaml: ${e.message}`) };
    const raw = doc.toJS() as unknown;
    const r = parseGame(raw);
    return r.ok ? { text, game: r.game, raw, problems: [] } : { text, game: null, raw, problems: r.problems };
  }

  private async readValid(id: string): Promise<{ text: string; game: GameDef; raw: unknown }> {
    const r = await this.read(id);
    if (!r.game) throw new StudioError(422, `Plik games/${id}/game.yaml ma błędy; popraw go najpierw.`, r.problems);
    return { text: r.text, game: r.game, raw: r.raw };
  }

  private typeOf(game: GameDef, gameId: string, typeId: string): GameType {
    checkId(typeId, 'typu karty');
    const type = game.types.find((t) => t.id === typeId);
    if (!type) throw new StudioError(404, `Gra „${gameId}” nie ma typu „${typeId}”.`);
    return type;
  }

  async list(): Promise<GameSummary[]> {
    const out: GameSummary[] = [];
    for (const id of await this.ids()) {
      const r = await this.read(id);
      const types = [];
      for (const t of r.game?.types ?? []) {
        const { cards, counts } = await this.cardCounts(id, t);
        types.push({ id: t.id, name: t.name, kind: t.kind, set: t.set, designs: effectiveDesigns(r.game!, t), deck: typeAssetId(id, t.id), cards, counts });
      }
      const name = r.game?.name ?? (isPlain(r.raw) && typeof r.raw.name === 'string' ? r.raw.name : id);
      const styles = Object.fromEntries(Object.entries(r.game?.styles ?? {}).map(([s, v]) => [s, v.label]));
      const expansions = Object.fromEntries(Object.entries(r.game?.expansions ?? {}).map(([e, v]) => [e, v.label]));
      out.push({ id, name, description: r.game?.description, private: r.game?.private ?? false, styles, expansions, types, problems: r.problems });
    }
    return out;
  }

  /** Cards of a type's deck, in all and per set (a card's own `set`, else the type's). */
  private async cardCounts(game: string, type: GameType): Promise<{ cards: number; counts: Record<string, number> }> {
    const file = typeDeckFile(game, type.id);
    if (!(await this.workspace.has(file))) return { cards: 0, counts: {} };
    const doc = parseDeck(await this.workspace.readText(file));
    if (doc.errors.length) return { cards: 0, counts: {} };
    const counts: Record<string, number> = {};
    const n = cardIds(doc).length;
    for (let i = 0; i < n; i++) {
      const set = cardSet(type, cardRaw(doc, i));
      counts[set] = (counts[set] ?? 0) + 1;
    }
    return { cards: n, counts };
  }

  /** The game with the state of each type; stale derived templates are rebuilt first. */
  get(id: string): Promise<GameView> {
    return this.lock(() => this.view(id, true));
  }

  /** Installs the editable Bomba starter set, keeping any existing types and card data. */
  installSampleMission(): Promise<GameView> {
    const id = 'bomba';
    const typeId = 'missions';
    return this.lock(() => this.workspace.group(async () => {
      const { game, raw, text } = await this.readValid(id);
      const { lib } = await this.library();
      const sample = await loadDeck(lib, 'wire-coop-mission-sample');
      const defaultStyle = Object.keys(game.styles)[0]!;
      const diagramField = { id: 'diagram', label: 'Diagram przygotowania', kind: 'art' };
      const fields = [
        { id: 'number', label: 'Numer misji', kind: 'number', required: true, range: [1, 999] },
        { id: 'title', label: 'Tytuł', kind: 'text' },
        { id: 'story', label: 'Wprowadzenie fabularne', kind: 'text', required: true },
        { id: 'components', label: 'Potrzebne elementy', kind: 'richtext', required: true },
        { id: 'setup', label: 'Przygotowanie', kind: 'richtext', required: true },
        diagramField,
        { id: 'two_players', label: 'Zmiany dla dwóch osób', kind: 'richtext' },
        { id: 'rules', label: 'Zasady (rewers)', kind: 'richtext', required: true },
        { id: 'min_players', label: 'Silnik: minimum graczy', kind: 'number', required: true, range: [2, 5] },
        { id: 'max_players', label: 'Silnik: maksimum graczy', kind: 'number', required: true, range: [2, 5] },
        { id: 'wire_copies', label: 'Silnik: liczba kabli na wartość', kind: 'number', required: true, range: [1, 4] },
        { id: 'hazard_copies', label: 'Silnik: czerwone kable zagrożenia', kind: 'number', range: [0, 1] },
        { id: 'neutral_copies', label: 'Silnik: żółte kable neutralne', kind: 'number', range: [0, 2] },
        { id: 'failure_limit', label: 'Silnik: limit błędów', kind: 'number', required: true, range: [1, 999] },
      ];
      const migrated = migrateGameRaw(raw).raw;
      const base = isPlain(migrated) ? migrated : {};
      const types = Array.isArray(base.types) ? [...base.types] : [];
      const existing = types.find((type) => isPlain(type) && type.id === typeId);
      if (!existing) {
        types.push({
          id: typeId, name: 'Karty misji', back: 'wire-coop-mission-back', fields,
          designs: { [defaultStyle]: { design: 'wire-coop-mission-front', bind: {
            number: 'number', title: 'title', story: 'story', components: 'components', setup: 'setup', diagram: 'diagram', 'two-players': 'two_players',
          } } },
        });
      } else if (isPlain(existing) && Array.isArray(existing.fields) && isPlain(existing.designs)) {
        const bound = Object.entries(existing.designs).filter(([, value]) => designRef(value).design === 'wire-coop-mission-front');
        for (const id of ['hazard_copies', 'neutral_copies']) {
          const field = fields.find((candidate) => candidate.id === id)!;
          if (!existing.fields.some((candidate) => isPlain(candidate) && candidate.id === id)) existing.fields.push(field);
        }
        if (bound.length && !existing.fields.some((field) => isPlain(field) && field.id === diagramField.id)) {
          existing.fields.push(diagramField);
          for (const [style, value] of bound) {
            const design = designRef(value);
            existing.designs[style] = { design: design.design, bind: { ...design.bind, diagram: 'diagram' } };
          }
        }
      }
      if (!game.types.some((type) => type.id === 'wires')) types.push({
        id: 'wires', name: 'Kable numerowane',
        fields: [{ id: 'number', label: 'Numer kabla', kind: 'number', required: true, range: [1, 12] }],
        designs: { [defaultStyle]: { design: 'wire-coop-numbered-wire', bind: { number: 'number' } } },
      });
      const markerValues = Array.from({ length: 12 }, (_, index) => index + 1);
      if (!game.types.some((type) => type.id === 'markers')) types.push({
        id: 'markers', name: 'Żetony oznaczenia kabli', kind: 'tokens',
        fields: [{ id: 'number', label: 'Wartość', kind: 'number', required: true, range: [1, 12] }],
        designs: { [defaultStyle]: { design: 'wire-coop-mark-token', bind: { number: 'number' } } },
      });
      for (const component of BOMBA_PRINT_AIDS) {
        if (game.types.some((type) => type.id === component.id)) continue;
        types.push({
          id: component.id, name: component.name, kind: component.kind,
          fields: component.fields,
          designs: { [defaultStyle]: { design: component.design, bind: 'bind' in component ? component.bind : Object.fromEntries(component.fields.map(({ id: field }) => [field, field])) } },
        });
      }
      for (const component of BOMBA_COMPONENTS) {
        const present = types.find((type) => isPlain(type) && type.id === component.id);
        if (isPlain(present) && Array.isArray(present.fields) && isPlain(present.designs)) {
          const added = component.fields.filter((field) => !(present.fields as unknown[]).some((own) => isPlain(own) && own.id === field.id));
          present.fields.push(...added);
          for (const [style, value] of Object.entries(present.designs)) {
            const design = designRef(value);
            if (design.design !== component.design || !added.length) continue;
            present.designs[style] = { design: design.design, bind: { ...design.bind, ...Object.fromEntries(added.map(({ id: field }) => [field, field])) } };
          }
        }
        if (game.types.some((type) => type.id === component.id)) continue;
        types.push({
          id: component.id, name: component.name, fields: component.fields,
          ...('back' in component ? { back: component.back } : {}),
          designs: { [defaultStyle]: { design: component.design, bind: Object.fromEntries(component.fields.map(({ id: field }) => [field, field])) } },
        });
      }
      const next = { ...base, types };
      const parsed = parseGame(next);
      if (!parsed.ok) throw new StudioError(422, 'Nie da się dodać przykładowej misji.', parsed.problems);
      const problems = await this.checkDesigns(lib, parsed.game);
      if (problems.length) throw new StudioError(422, 'Przykładowa misja nie pasuje do wyglądu.', problems);
      const type = this.typeOf(parsed.game, id, typeId);
      const file = typeDeckFile(id, typeId);
      const saved = await this.deckDoc(id, type);
      const compatible = fields.filter((field) => 'required' in field && field.required)
        .every((field) => type.fields.some((own) => own.id === field.id && own.kind === field.kind));
      if (compatible && typeStyles(parsed.game, type).length) {
        const rows = sample.cards.map((card) => Object.fromEntries([
          ['id', card.id],
          ...type.fields.map(({ id: field }) => [field, card[field]]).filter(([, value]) => value !== undefined),
        ]));
        const doc = saved ?? parseDeck(typeDeckYaml(id, parsed.game, type, []));
        for (const row of rows) {
          const index = cardIds(doc).indexOf(String(row.id));
          if (index >= 0) {
            const previous = cardRaw(doc, index);
            for (const key of ['diagram', 'hazard_copies', 'neutral_copies'] as const) {
              if (row[key] !== undefined && previous[key] === undefined) setCardValue(doc, index, key, row[key]);
            }
            continue;
          }
          if (!cardIds(doc).some((_, i) => Number(cardRaw(doc, i).number) === row.number)) appendCard(doc, row);
        }
        for (const row of rows) {
          if (typeof row.diagram !== 'string') continue;
          const dest = `decks/${typeAssetId(id, typeId)}/${row.diagram}`;
          if (!(await this.workspace.has(dest))) await this.workspace.write(dest, await this.fileBytes(lib, `${sample.dir}/${row.diagram}`));
        }
        const deck = doc.toString();
        if (!saved || deck !== await this.workspace.readText(file)) await this.workspace.write(file, deck);
      }
      const wires = this.typeOf(parsed.game, id, 'wires');
      const wireFile = typeDeckFile(id, wires.id);
      const hasDesign = (type: GameType, design: string) =>
        Object.values(type.designs).some((value) => designRef(value).design === design);
      const wireDesign = hasDesign(wires, 'wire-coop-numbered-wire');
      if (wireDesign && !(await this.workspace.has(wireFile))) {
        const cards = Array.from({ length: 12 }, (_, i) => ({ id: `wire-${i + 1}`, number: i + 1, count: 4 }));
        await this.workspace.write(wireFile, typeDeckYaml(id, parsed.game, wires, cards));
      }
      const markers = this.typeOf(parsed.game, id, 'markers');
      const markerFile = typeDeckFile(id, markers.id);
      if (hasDesign(markers, 'wire-coop-mark-token') && !(await this.workspace.has(markerFile))) {
        await this.workspace.write(markerFile, typeDeckYaml(id, parsed.game, markers, markerValues.map((number) => ({
          id: `mark-${number}`, number, count: 2,
        }))));
      }
      for (const component of BOMBA_PRINT_AIDS) {
        const type = this.typeOf(parsed.game, id, component.id);
        if (!hasDesign(type, component.design)) continue;
        const file = typeDeckFile(id, type.id);
        if (await this.workspace.has(file)) continue;
        await this.workspace.write(file, typeDeckYaml(id, parsed.game, type, [...component.cards]));
      }
      for (const component of BOMBA_COMPONENTS) {
        const type = this.typeOf(parsed.game, id, component.id);
        if (!hasDesign(type, component.design)) continue;
        const file = typeDeckFile(id, type.id);
        if (await this.workspace.has(file) && !this.isLegacySeed(component.id, parseDeck(await this.workspace.readText(file)))) continue;
        for (const card of component.cards) {
          const asset = `decks/${typeAssetId(id, type.id)}/${card.art}`;
          if (!(await this.workspace.has(asset))) {
            await this.workspace.write(asset, await this.fileBytes(lib, `decks/wire-coop-component-art/${card.art}`));
          }
        }
        await this.workspace.write(file, typeDeckYaml(id, parsed.game, type, [...component.cards]));
      }
      await this.workspace.write(gameFile(id), gameYaml(next, text));
      return this.view(id, true);
    }));
  }

  private async view(id: string, refresh: boolean): Promise<GameView> {
    const r = await this.read(id);
    if (!r.game) return { id, game: null, text: r.text, problems: r.problems, types: [] };
    const statuses = await this.compileAll(id, r.game, { createDecks: false, write: refresh });
    const starterUpdate = id === 'bomba' ? await this.starterPending(r.game) : undefined;
    return { id, game: r.game, text: r.text, problems: statuses.flatMap((s) => s.problems.map((p) => `${s.id}: ${p}`)), types: statuses, ...(starterUpdate === undefined ? {} : { starterUpdate }) };
  }

  /** True when every card of a component deck is an unedited card of an earlier seed version. */
  private isLegacySeed(componentId: string, doc: DeckDocument): boolean {
    const ids = cardIds(doc);
    if (!ids.length) return false;
    return (BOMBA_LEGACY_SEEDS[componentId] ?? []).some((seed) => ids.every((_, i) => {
      const raw = cardRaw(doc, i);
      const keys = Object.keys(raw).filter((key) => raw[key] !== undefined);
      return seed.some((card) => keys.length === Object.keys(card).length && keys.every((key) => String(raw[key]) === String(card[key])));
    }));
  }

  /** Whether installSampleMission would add or refresh anything in the Bomba game. */
  private async starterPending(game: GameDef): Promise<boolean> {
    const id = 'bomba';
    try {
      const wanted = ['wires', 'markers', ...BOMBA_PRINT_AIDS.map((c) => c.id), ...BOMBA_COMPONENTS.map((c) => c.id)];
      if (wanted.some((type) => !game.types.some((own) => own.id === type))) return true;
      const missions = game.types.find((type) => type.id === 'missions');
      if (!missions) return true;
      if (!['diagram', 'hazard_copies', 'neutral_copies'].every((field) => missions.fields.some((own) => own.id === field))) return true;
      for (const component of BOMBA_COMPONENTS) {
        const type = game.types.find((own) => own.id === component.id)!;
        if (component.fields.some((field) => !type.fields.some((own) => own.id === field.id))) return true;
        const doc = await this.deckDoc(id, type);
        if (doc && this.isLegacySeed(component.id, doc)) return true;
      }
      const { lib } = await this.library();
      const sample = await loadDeck(lib, 'wire-coop-mission-sample');
      const doc = await this.deckDoc(id, missions);
      const numbers = new Set(doc ? cardIds(doc).map((_, i) => Number(cardRaw(doc, i).number)) : []);
      return sample.cards.some((card) => !numbers.has(Number(card.number)));
    } catch {
      return false;
    }
  }

  /* ---------------------------------------------------------------- designs */

  /** Loads a design for a type: the raw YAML and the engine's view. Throws StudioError (Polish). */
  private async design(lib: Library, id: string): Promise<DesignLike & { text: string }> {
    const file = `templates/${id}/template.yaml`;
    if (!lib.has(file)) throw new StudioError(422, `Nie ma wyglądu „${id}” (templates/${id}/).`);
    const text = await lib.text(file);
    if (text.startsWith(GENERATED_MARK)) throw new StudioError(422, `„${id}” to szablon zbudowany z typu karty, nie wygląd; wybierz wygląd.`);
    let loaded: LoadedTemplate;
    try {
      loaded = await loadTemplate(lib, id);
    } catch (err) {
      throw new StudioError(422, `Wygląd „${id}” ma błędy.`, problemsOf(err));
    }
    return { id, raw: parse(text) as Record<string, unknown>, loaded, text };
  }

  /** Designs the types can use: every template that is not a derived one, with its slots and zones. */
  async designs(): Promise<DesignInfo[]> {
    const { lib, studio } = await this.library();
    const out: DesignInfo[] = [];
    for (const id of lib.templateIds()) {
      const file = `templates/${id}/template.yaml`;
      try {
        const text = await lib.text(file);
        if (text.startsWith(GENERATED_MARK)) continue;
        const t = await loadTemplate(lib, id);
        const ref = t.def.reference === undefined ? null : typeof t.def.reference === 'string' ? t.def.reference : t.def.reference.src;
        const traced = t.def.layers.some((l) => l.type === 'image' && (l.src === ref || /(^|\/)reference\./i.test(l.src)));
        out.push({
          id,
          name: t.def.name,
          origin: studio.has(file) ? 'studio' : lib.origin(file) === 'public' ? 'public' : 'published',
          size: t.def.size,
          slots: designSlots(t),
          zones: designZones(t),
          vars: t.def.vars,
          traced,
        });
      } catch {
        // A broken template is not offered as a design (the template editor shows its errors).
      }
    }
    return out;
  }

  /**
   * Problems of a game against the library (Polish): designs exist, bindings name slots of
   * the design and fit their kind, backs exist. Unbound fields and slots are not problems.
   */
  private async checkDesigns(lib: Library, game: GameDef): Promise<string[]> {
    const problems: string[] = [];
    const multi = Object.keys(game.styles).length > 1;
    for (const [i, type] of game.types.entries()) {
      for (const [style, designId] of Object.entries(type.designs)) {
        const where = `types[${i}] (${type.id})${multi ? ` [${game.styles[style]?.label ?? style}]` : ''}`;
        try {
          const design = await this.design(lib, designId);
          for (const p of checkTypeAgainstDesign(type, design, type.bindings[style] ?? {})) problems.push(`${where}.designs.${style}: ${p}`);
        } catch (err) {
          problems.push(`${where}.designs.${style}: ${problemsOf(err).join('; ')}`);
        }
      }
      // An image back lives in the type's deck directory (checked when the deck loads); a template back must exist.
      if (type.back !== undefined && !/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(type.back) && !lib.has(`templates/${type.back}/template.yaml`)) {
        problems.push(`types[${i}] (${type.id}).back: nie ma szablonu „${type.back}”`);
      }
    }
    return problems;
  }

  /* ---------------------------------------------------------------- compile */

  /** Hash of everything a derived template is built from. */
  private async sourceHash(lib: Library, game: GameDef, type: GameType, style: { id: string; label: string }, design: { id: string; text: string }, bind: Record<string, Binding>): Promise<string> {
    const icons: string[] = [];
    for (const path of lib.paths(`templates/${design.id}/icons/`)) icons.push(`${path}:${sha256(await this.fileBytes(lib, path))}`);
    const variables = Object.fromEntries(type.fields.filter((f) => f.variable).map((f) => [f.variable, game.variables[f.variable!]]));
    // Amounts and effects fields render with the game's dictionaries and effect types.
    const structured = structuredSpec(game, type);
    // `kind` and `set` are display only, and the designs and bindings of other styles do not change this one.
    const { kind: _kind, set: _set, designs: _designs, bindings: _bindings, ...built } = type;
    return sha256(JSON.stringify({ v: COMPILER_VERSION, name: game.name, style, type: built, bind, variables, structured, design: { id: design.id, text: design.text }, icons }));
  }

  private async fileBytes(lib: Library, path: string): Promise<Buffer> {
    const url = lib.url(path);
    if (url.startsWith('file://')) return readFile(fileURLToPath(url));
    return Buffer.from(await lib.text(path), 'utf8');
  }

  private async compileAll(gameId: string, game: GameDef, opts: { createDecks: boolean; write: boolean; only?: string[] }): Promise<TypeStatus[]> {
    const { lib } = await this.library();
    const out: TypeStatus[] = [];
    for (const type of game.types) {
      if (opts.only && !opts.only.includes(type.id)) continue;
      out.push(await this.compileOne(lib, gameId, game, type, opts));
    }
    if (opts.write) await this.removeStale(gameId, game, opts.only);
    return out;
  }

  private async compileOne(lib: Library, gameId: string, game: GameDef, type: GameType, opts: { createDecks: boolean; write: boolean }): Promise<TypeStatus> {
    const status: TypeStatus = {
      id: type.id,
      name: type.name,
      kind: type.kind,
      set: type.set,
      designs: effectiveDesigns(game, type),
      deck: typeAssetId(gameId, type.id),
      ...(await this.cardCounts(gameId, type)),
      styles: [],
      compiled: false,
      problems: [],
      warnings: [],
    };
    const multi = Object.keys(game.styles).length > 1;
    for (const [style, { label }] of Object.entries(game.styles)) {
      const s = await this.compileStyle(lib, gameId, game, type, { id: style, label }, opts);
      status.styles.push(s);
      const tag = multi ? `[${label}] ` : '';
      status.problems.push(...s.problems.map((p) => tag + p));
      status.warnings.push(...s.warnings.map((p) => tag + p));
    }
    const withDesign = status.styles.filter((s) => s.design !== null);
    if (!withDesign.length) status.problems.push('typ nie ma jeszcze wyglądu (design)');
    status.compiled = withDesign.length > 0 && withDesign.every((s) => s.compiled);
    // The deck names every style whose derived template exists (a style with problems keeps its last one).
    const deckStyles: string[] = [];
    for (const s of withDesign) if (s.compiled || (await this.workspace.has(typeTemplateFile(gameId, type.id, s.style)))) deckStyles.push(s.style);
    if (opts.write && deckStyles.length) {
      if (opts.createDecks && !(await this.workspace.has(typeDeckFile(gameId, type.id)))) {
        await this.workspace.write(typeDeckFile(gameId, type.id), typeDeckYaml(gameId, game, type, [sampleTypeCard(game, type, `${type.id}-1`)], deckStyles));
        status.cards = 1;
        status.counts = { [type.set]: 1 };
      } else await this.syncDeckHeader(gameId, game, type, deckStyles);
    }
    return status;
  }

  /** Builds the derived template of a type in one style (when it has a design there). */
  private async compileStyle(lib: Library, gameId: string, game: GameDef, type: GameType, style: { id: string; label: string }, opts: { write: boolean }): Promise<StyleStatus> {
    const template = typeStyleAssetId(gameId, type.id, style.id);
    const sourceStyle = designStyle(game, type, style.id);
    const designId = type.designs[sourceStyle] ?? null;
    const status: StyleStatus = { style: style.id, label: style.label, design: designId, template, compiled: false, problems: [], warnings: [], dropped: [], bind: {}, autoBound: false, unbound: [] };
    if (designId === null) return status;
    let design;
    try {
      design = await this.design(lib, designId);
    } catch (err) {
      status.problems.push(...problemsOf(err));
      return status;
    }
    const { bind, auto } = bindingsOf(type, sourceStyle, design);
    status.bind = bind;
    status.autoBound = auto !== null;
    const problems = checkTypeAgainstDesign(type, design, bind);
    if (problems.length) {
      status.problems.push(...problems);
      return status;
    }
    const file = typeTemplateFile(gameId, type.id, style.id);
    const existing = (await this.workspace.has(file)) ? await this.workspace.readText(file) : null;
    if (existing !== null && !existing.startsWith(GENERATED_MARK)) {
      status.problems.push(`templates/${template}/ już istnieje i nie jest zbudowany z typu karty; zmień identyfikator typu, stylu albo gry`);
      return status;
    }
    const from = existing === null ? null : derivedOf(existing);
    if (from && (from.game !== gameId || from.type !== type.id || from.style !== style.id)) {
      status.problems.push(`szablon „${template}” jest zbudowany z innego typu (${from.game}/${from.type}/${from.style ?? '—'}); zmień identyfikator typu albo stylu`);
      return status;
    }
    if (lib.origin(file) === 'public') {
      status.problems.push(`szablon „${template}” jest w repozytorium; zmień identyfikator typu, stylu albo gry`);
      return status;
    }
    const compiled = compileType(gameId, game, type, design, style, bind);
    status.dropped = compiled.dropped;
    status.unbound = unboundFields(type, compiled.bindings);
    status.warnings = [
      ...(auto ? [`wygląd „${design.id}” nie ma jeszcze wiązań; studio przypisało miejsca samo (${Object.entries(bind).map(([s, b]) => `${s} ← ${bindingLabel(b)}`).join(', ') || 'żadnego'}); zapisz element, aby je zachować`] : []),
      ...compiled.warnings,
      ...droppedSlots(design, compiled).map((s) => `miejsce „${s}” nie ma pola: znika z kart w tym stylu`),
    ];
    const valid = TemplateSchema.safeParse(compiled.template);
    if (!valid.success) {
      status.problems.push(...valid.error.issues.map((i) => `szablon: ${i.path.join('.')}: ${i.message}`));
      return status;
    }
    // The whole text is compared (not only the hash), so a hand edit of the derived template is undone too.
    const hash = await this.sourceHash(lib, game, type, style, design, bind);
    const next = generatedHeader(gameId, type, style.id, design.id, hash) + new Document(compiled.template).toString({ lineWidth: 0 });
    if (existing === next) status.compiled = true;
    else if (opts.write) {
      await this.workspace.write(file, next, { history: false });
      await this.copyIcons(lib, design.id, template);
      status.compiled = true;
    }
    return status;
  }

  /**
   * Removes derived templates of the game's types that nothing uses any more: a style the game
   * no longer has (or the type has no design in), and the pre-style `templates/<game>-<type>/`.
   * Types removed from the game keep theirs (like their decks).
   */
  private async removeStale(gameId: string, game: GameDef, only?: string[]): Promise<void> {
    const types = new Map(game.types.filter((t) => !only || only.includes(t.id)).map((t) => [t.id, t]));
    const files = await this.workspace.list(['templates']);
    const stale = new Set<string>();
    for (const f of files) {
      const id = /^templates\/([^/]+)\/template\.yaml$/.exec(f.path)?.[1];
      if (!id?.startsWith(`${gameId}-`)) continue;
      const from = derivedOf(await this.workspace.readText(f.path));
      const type = from?.game === gameId ? types.get(from.type) : undefined;
      if (!from || !type) continue;
      if (from.style === null) {
        if (id === typeAssetId(gameId, type.id)) stale.add(id);
      } else if (id === typeStyleAssetId(gameId, type.id, from.style) && (!Object.hasOwn(game.styles, from.style) || type.designs[designStyle(game, type, from.style)] === undefined)) {
        stale.add(id);
      }
    }
    for (const f of files) {
      const id = /^templates\/([^/]+)\//.exec(f.path)?.[1];
      if (id !== undefined && stale.has(id)) await this.workspace.remove(f.path, { history: false });
    }
  }

  /** Copies the design's own icons into the derived template (the engine loads them from there). */
  private async copyIcons(lib: Library, design: string, assetId: string): Promise<void> {
    const from = `templates/${design}/icons/`;
    const to = `templates/${assetId}/icons/`;
    const wanted = new Set<string>();
    for (const path of lib.paths(from)) {
      const rel = path.slice(from.length);
      if (rel.includes('/')) continue;
      wanted.add(rel);
      await this.workspace.write(`${to}${rel}`, await this.fileBytes(lib, path), { history: false });
    }
    for (const f of await this.workspace.list([`templates/${assetId}/icons`].map((d) => d) )) {
      const rel = f.path.slice(to.length);
      if (!wanted.has(rel)) await this.workspace.remove(f.path, { history: false });
    }
  }

  /** Keeps the deck's `styles` (a derived template per style), `defaultStyle` and `back` in line with the type. */
  private async syncDeckHeader(gameId: string, game: GameDef, type: GameType, styles: readonly string[]): Promise<void> {
    const file = typeDeckFile(gameId, type.id);
    if (!(await this.workspace.has(file))) return;
    const text = await this.workspace.readText(file);
    const doc = parseDeck(text);
    if (doc.errors.length || !isMap(doc.contents)) return;
    setTopKey(doc, 'styles', deckStylesBlock(gameId, game, type, styles), ['template', 'name']);
    setTopKey(doc, 'defaultStyle', styles[0], ['styles']);
    // Before styles the deck named one derived template; every style now has its own.
    if (doc.has('template')) doc.delete('template');
    if (type.back === undefined) {
      if (doc.has('back')) doc.delete('back');
    } else if (doc.get('back') !== type.back) doc.set('back', type.back);
    const next = doc.toString();
    if (next !== text) await this.workspace.write(file, next);
  }

  /** Rebuilds the derived templates of a game (and creates missing decks with a sample card). */
  compile(id: string, only?: string[]): Promise<TypeStatus[]> {
    return this.lock(async () => {
      const { game } = await this.readValid(id);
      return this.compileAll(id, game, { createDecks: true, write: true, only });
    });
  }

  /**
   * After a workspace file changed (file API, undo): rebuilds the types whose design or game
   * it belongs to. Best effort; problems show up when the game is opened.
   */
  refreshAfter(path: string): Promise<void> {
    const m = /^(templates|games)\/([^/]+)\//.exec(path);
    if (!m) return Promise.resolve();
    return this.lock(async () => {
      for (const id of await this.ids()) {
        const r = await this.read(id).catch(() => null);
        if (!r?.game) continue;
        const affected = m[1] === 'games' ? (m[2] === id ? r.game.types.map((t) => t.id) : []) : r.game.types.filter((t) => Object.values(t.designs).includes(m[2]!)).map((t) => t.id);
        if (affected.length) await this.compileAll(id, r.game, { createDecks: false, write: true, only: affected }).catch(() => undefined);
      }
    });
  }

  /* ---------------------------------------------------------------- saving */

  /**
   * Validates a game input: the schema, then the designs. Returns the game and the YAML to
   * write; a game in the old format (`design` per type, no `styles`) is written in the new one.
   */
  private async prepare(input: SaveInput, previousText?: string): Promise<{ game: GameDef; text: string; autoBound: AutoBound[] }> {
    let raw: unknown;
    let text: string;
    let base: string | undefined;
    if (typeof input.text === 'string') {
      const doc = parseDocument(input.text, { uniqueKeys: true });
      if (doc.errors.length) throw new StudioError(422, 'game.yaml nie jest poprawnym YAML-em.', doc.errors.map((e) => e.message));
      const migrated = migrateGameRaw(doc.toJS());
      raw = migrated.raw;
      base = input.text;
      text = migrated.changed ? gameYaml(raw, input.text) : input.text;
    } else if (isPlain(input.game)) {
      raw = clean(migrateGameRaw(input.game).raw);
      base = previousText;
      text = gameYaml(raw, previousText);
    } else throw new StudioError(400, 'Podaj grę (game) albo tekst game.yaml (text).');
    let r = parseGame(raw);
    if (!r.ok) throw new StudioError(422, 'Gra ma błędy.', r.problems);
    const { lib } = await this.library();
    // A design attached without bindings gets proposed ones, saved with the game.
    const autoBound = await this.autoBindRaw(lib, raw as Record<string, unknown>, r.game);
    if (autoBound.some((a) => Object.keys(a.bind).length)) {
      r = parseGame(raw);
      if (!r.ok) throw new StudioError(422, 'Gra ma błędy.', r.problems);
      text = gameYaml(raw, base);
    }
    const problems = await this.checkDesigns(lib, r.game);
    if (problems.length) throw new StudioError(422, 'Typy kart nie pasują do wyglądów.', problems);
    return { game: r.game, text, autoBound };
  }

  /** Writes proposed bindings into `raw` for every design that has none (see autoBind); returns what it proposed. */
  private async autoBindRaw(lib: Library, raw: Record<string, unknown>, game: GameDef): Promise<AutoBound[]> {
    const out: AutoBound[] = [];
    const rawTypes = Array.isArray(raw.types) ? raw.types : [];
    for (const [i, type] of game.types.entries()) {
      const rawType = rawTypes[i];
      if (!isPlain(rawType) || !isPlain(rawType.designs)) continue;
      for (const [style, designId] of Object.entries(type.designs)) {
        if (Object.keys(type.bindings[style] ?? {}).length) continue;
        let design;
        try {
          design = await this.design(lib, designId);
        } catch {
          continue; // checkDesigns reports it
        }
        const { auto } = bindingsOf(type, style, design);
        if (!auto) continue;
        out.push({ type: type.id, style, design: designId, ...auto });
        if (!Object.keys(auto.bind).length) continue;
        const designs = isPlain(rawType.designs) ? rawType.designs : {};
        const prev = designs[style];
        rawType.designs = { ...designs, [style]: { ...(isPlain(prev) ? prev : {}), design: designId, bind: auto.bind } };
      }
    }
    return out;
  }

  create(input: SaveInput & { id?: string }): Promise<SaveResult> {
    return this.lock(async () => {
      const { game, text, autoBound } = await this.prepare(input);
      const id = input.id !== undefined ? checkId(input.id, 'gry') : slug(game.name, 40).replace(/^[^a-z]+/, '') || 'gra';
      checkId(id, 'gry');
      if (await this.workspace.has(gameFile(id))) throw new StudioError(409, `Gra „${id}” już istnieje.`);
      await this.workspace.write(gameFile(id), text);
      await this.compileAll(id, game, { createDecks: true, write: true });
      return { id, view: await this.view(id, false), renamed: {}, removed: {}, orphanDecks: [], autoBound };
    });
  }

  update(id: string, input: SaveInput): Promise<SaveResult> {
    return this.lock(async () => {
      checkId(id, 'gry');
      const before = await this.read(id);
      // A field renamed explicitly keeps its slots: the bindings follow the new id.
      if (input.renames && isPlain(input.game) && Array.isArray(input.game.types)) {
        const types = input.game.types.map((t) => (isPlain(t) ? { ...t } : t));
        for (const t of types) if (isPlain(t) && typeof t.id === 'string' && input.renames[t.id]) renameBindingsRaw(t, input.renames[t.id]!);
        input = { ...input, game: { ...input.game, types } };
      }
      const { game, text, autoBound } = await this.prepare(input, before.text);
      const old = before.game;
      const renamed: SaveResult['renamed'] = {};
      const removed: SaveResult['removed'] = {};
      const orphanDecks: string[] = [];
      const deckWrites: { path: string; text: string }[] = [];
      const removedWrites: { path: string; entry: Record<string, unknown> }[] = [];
      const blocked: string[] = [];

      for (const oldType of old?.types ?? []) {
        const newType = game.types.find((t) => t.id === oldType.id);
        const deckPath = typeDeckFile(id, oldType.id);
        const hasDeck = await this.workspace.has(deckPath);
        if (!newType) {
          if (hasDeck) orphanDecks.push(typeAssetId(id, oldType.id));
          continue;
        }
        const plan = fieldChanges(oldType, newType, input.renames?.[oldType.id]);
        if (plan.error) throw new StudioError(422, plan.error);
        if (Object.keys(plan.renames).length) renamed[oldType.id] = plan.renames;
        if (!hasDeck || (!Object.keys(plan.renames).length && !plan.removed.length)) continue;
        const deckText = await this.workspace.readText(deckPath);
        const doc = parseDeck(deckText);
        if (doc.errors.length) throw new StudioError(422, `Talia ${deckPath} nie jest poprawnym YAML-em; popraw ją, zanim zmienisz pola typu.`, doc.errors.map((e) => e.message));
        const { lost } = migrateDeck(doc, plan.renames, plan.removed);
        if (Object.keys(lost).length) {
          if (!input.confirmRemove) {
            for (const [field, cards] of Object.entries(lost)) {
              blocked.push(`${newType.name}: pole „${field}” ma wartości w ${Object.keys(cards).length} ${Object.keys(cards).length === 1 ? 'karcie' : 'kartach'} (${Object.keys(cards).join(', ')})`);
            }
            continue;
          }
          removed[oldType.id] = Object.fromEntries(Object.entries(lost).map(([f, cards]) => [f, Object.keys(cards)]));
          removedWrites.push({ path: removedFile(id, oldType.id), entry: { at: new Date(this.opts.now?.() ?? Date.now()).toISOString(), fields: lost } });
        }
        deckWrites.push({ path: deckPath, text: doc.toString() });
      }
      if (blocked.length) {
        throw new StudioError(
          409,
          'Usunięcie pól skasowałoby treść kart. Jeśli to zmiana nazwy pola, podaj ją w „renames”; jeśli pola mają zniknąć, potwierdź (confirmRemove) — wartości trafią do _removed.yaml w katalogu talii.',
          blocked,
        );
      }

      for (const w of removedWrites) {
        const prev = (await this.workspace.has(w.path)) ? await this.workspace.readText(w.path) : null;
        const doc = prev ? parseDocument(prev) : new Document({ removed: [] });
        if (!prev) doc.commentBefore = ' Wartości usuniętych pól typu karty (studio card-forge). Nic stąd nie trafia na karty ani do publikacji.';
        const seq = doc.get('removed', true);
        if (isSeq(seq)) seq.items.push(doc.createNode(w.entry));
        else doc.set('removed', [w.entry]);
        await this.workspace.write(w.path, doc.toString());
      }
      for (const w of deckWrites) await this.workspace.write(w.path, w.text);
      if (text !== before.text) await this.workspace.write(gameFile(id), text);
      await this.compileAll(id, game, { createDecks: true, write: true });
      return { id, view: await this.view(id, false), renamed, removed, orphanDecks, autoBound };
    });
  }

  /** Deletes the game, its derived templates and its decks (each file snapshotted: „Cofnij” brings them back). */
  remove(id: string): Promise<{ removed: string[] }> {
    return this.lock(async () => {
      checkId(id, 'gry');
      if (!(await this.workspace.has(gameFile(id)))) throw new StudioError(404, `Nie ma gry „${id}”.`);
      const r = await this.read(id);
      const typeIds = (r.game?.types ?? []).map((t) => t.id);
      const styles = Object.keys(r.game?.styles ?? {});
      const removed: string[] = [];
      for (const t of typeIds) {
        // Derived templates of every style, and the one from before styles.
        for (const tid of [typeAssetId(id, t), ...styles.map((s) => typeStyleAssetId(id, t, s))]) {
          const own = `templates/${tid}/template.yaml`;
          if ((await this.workspace.has(own)) && derivedOf(await this.workspace.readText(own))?.game !== id) continue;
          for (const f of await this.workspace.list([`templates/${tid}`])) await this.workspace.remove(f.path, { history: false });
        }
        for (const f of await this.workspace.list([`decks/${typeAssetId(id, t)}`])) {
          await this.workspace.remove(f.path);
          removed.push(f.path);
        }
      }
      await this.workspace.remove(gameFile(id));
      removed.push(gameFile(id));
      return { removed };
    });
  }

  /* ---------------------------------------------------------------- cards */

  private async deckDoc(gameId: string, type: GameType): Promise<DeckDocument | null> {
    const file = typeDeckFile(gameId, type.id);
    if (!(await this.workspace.has(file))) return null;
    const doc = parseDeck(await this.workspace.readText(file));
    if (doc.errors.length) throw new StudioError(422, `Talia ${file} nie jest poprawnym YAML-em.`, doc.errors.map((e) => e.message));
    return doc;
  }

  cards(gameId: string, typeId: string): Promise<CardsView> {
    return this.lock(async () => {
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const [status] = await this.compileAll(gameId, game, { createDecks: false, write: true, only: [type.id] });
      return this.cardsView(gameId, game, type, status!.styles.some((s) => s.compiled));
    });
  }

  private async cardsView(gameId: string, game: GameDef, type: GameType, checkDeck = true): Promise<CardsView> {
    const doc = await this.deckDoc(gameId, type);
    const assetId = typeAssetId(gameId, type.id);
    const templates = Object.fromEntries(typeStyles(game, type).map((s) => [s, typeStyleAssetId(gameId, type.id, s)]));
    const cards: CardView[] = [];
    if (doc) {
      for (let i = 0; i < cardIds(doc).length; i++) {
        const raw = cardRaw(doc, i);
        const check = checkTypeCard(game, type, raw);
        cards.push({ id: String(raw.id ?? `#${i + 1}`), count: typeof raw.count === 'number' ? raw.count : 1, set: cardSet(type, raw), values: raw, problems: check.problems, missing: check.missing });
      }
    }
    const deckProblems: string[] = [];
    if (doc && checkDeck) {
      try {
        // Every style of the deck: the cards are shared, each style has its template and art.
        const { lib } = await this.library();
        const deck = await loadDeck(lib, assetId);
        const byStyle = deck.styles.length ? await loadStyleTemplates(lib, deck) : new Map([['', await loadTemplate(lib, deck.template)]]);
        for (const p of validateDeck(lib, deck, deck.styles.length ? byStyle : byStyle.get('')!)) deckProblems.push(`${p.path}: ${p.message}`);
        for (const [style, template] of byStyle) {
          const tag = deck.styles.length > 1 ? `[${style}] ` : '';
          for (const card of (style ? withStyle(lib, deck, style) : deck).cards) {
            for (const icon of checkCard(template.layers, card, { varsBy: template.def.varsBy, structured: template.def.structured }).iconsUsed) {
              const note = `${tag}${card.id}: nieznana ikona „${icon}”`;
              if (!template.icons.has(icon) && !deckProblems.some((p) => p.includes(`"${icon}"`) || p === note)) deckProblems.push(note);
            }
          }
        }
      } catch (err) {
        deckProblems.push(...problemsOf(err));
      }
    }
    const choices: CardsView['choices'] = {};
    for (const f of type.fields) {
      if (f.kind !== 'choice') continue;
      choices[f.id] = Object.entries(game.variables[f.variable!]?.values ?? {}).map(([key, v]) => ({ key, label: v.label ?? key, ...(v.color ? { color: v.color } : {}) }));
    }
    const first = Object.values(templates)[0] ?? typeStyleAssetId(gameId, type.id, Object.keys(game.styles)[0]!);
    return { game: gameId, type, template: first, templates, deck: doc ? assetId : null, cards, deckProblems, choices };
  }

  /** Values of a request body as card values (`null` removes a value on update). */
  private static values(body: unknown): Record<string, unknown> {
    if (!isPlain(body)) throw new StudioError(400, 'Podaj wartości karty (values).');
    return body;
  }

  /**
   * Adds a card (id from the values when not given). Missing required values are reported, not
   * refused. `set`: the card's set (default: the type's); a set equal to the type's is not written.
   */
  addCard(gameId: string, typeId: string, input: { id?: unknown; values?: unknown; count?: unknown; after?: unknown; set?: unknown }): Promise<{ card: CardView; view: CardsView }> {
    return this.lock(async () => {
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const values = { ...Games.values(input.values ?? {}), ...(input.set !== undefined ? { set: input.set } : {}) };
      const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(values).filter(([k]) => k !== 'id')));
      if (check.problems.length) throw new StudioError(422, 'Karta ma niepoprawne wartości.', check.problems);
      let doc = await this.deckDoc(gameId, type);
      if (!doc) {
        const [status] = await this.compileAll(gameId, game, { createDecks: false, write: true, only: [type.id] });
        const built: string[] = [];
        for (const s of status!.styles) if (s.design !== null && (await this.workspace.has(typeTemplateFile(gameId, type.id, s.style)))) built.push(s.style);
        if (!built.length) {
          throw new StudioError(409, `Typ „${type.name}” nie ma jeszcze zbudowanego wyglądu; wybierz wygląd i miejsca pól, potem dodaj karty.`, status!.problems);
        }
        doc = parseDeck(typeDeckYaml(gameId, game, type, [], built));
      }
      const id = input.id !== undefined ? checkCardId(String(input.id)) : uniqueCardId(doc, cardIdBase(type, check.card));
      if (cardIds(doc).includes(id)) throw new StudioError(409, `Karta „${id}” już jest w talii.`);
      const card: Record<string, unknown> = { id };
      const set = ownSet(type, check.card.set);
      if (set !== undefined) card.set = set;
      for (const [k, v] of Object.entries(check.card)) if (k !== 'id' && k !== 'set' && !isEmpty(v)) card[k] = v;
      if (input.count !== undefined) card.count = cardCountValue(input.count);
      const index = appendCard(doc, card);
      if (typeof input.after === 'string') {
        const at = cardIds(doc).indexOf(input.after);
        if (at >= 0 && at < index - 1) moveCard(doc, index, at + 1);
      }
      await this.workspace.write(typeDeckFile(gameId, type.id), doc.toString());
      const view = await this.cardsView(gameId, game, type);
      return { card: view.cards.find((c) => c.id === id)!, view };
    });
  }

  /**
   * Changes a card: values (`null` removes one), `id` (rename), `count`, `set` (the card's set;
   * `null` or the type's set: the card follows its type).
   */
  updateCard(gameId: string, typeId: string, cardId: string, input: { id?: unknown; values?: unknown; count?: unknown; set?: unknown }): Promise<{ card: CardView; view: CardsView }> {
    return this.lock(async () => {
      checkCardId(cardId);
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const doc = await this.deckDoc(gameId, type);
      const index = doc ? cardIds(doc).indexOf(cardId) : -1;
      if (!doc || index < 0) throw new StudioError(404, `Nie ma karty „${cardId}”.`);
      const patch = { ...(input.values === undefined ? {} : Games.values(input.values)), ...(input.set !== undefined ? { set: input.set } : {}) };
      const merged: Record<string, unknown> = { ...cardRaw(doc, index) };
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'id') continue;
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      const check = checkTypeCard(game, type, merged);
      if (check.problems.length) throw new StudioError(422, 'Karta ma niepoprawne wartości.', check.problems);
      for (const k of Object.keys(patch)) {
        if (k === 'id') continue;
        const v = k === 'set' ? ownSet(type, check.card.set) : check.card[k];
        setCardValue(doc, index, k, isEmpty(v) ? undefined : v);
      }
      if (input.count !== undefined) setCardValue(doc, index, 'count', input.count === null ? undefined : cardCountValue(input.count));
      let id = cardId;
      if (input.id !== undefined && input.id !== cardId) {
        id = checkCardId(String(input.id));
        if (cardIds(doc).includes(id)) throw new StudioError(409, `Karta „${id}” już jest w talii.`);
        setCardValue(doc, index, 'id', id);
      }
      await this.workspace.write(typeDeckFile(gameId, type.id), doc.toString());
      const view = await this.cardsView(gameId, game, type);
      return { card: view.cards.find((c) => c.id === id)!, view };
    });
  }

  /** Deletes a card; deleting the last card deletes the deck file (an empty deck is not a deck). */
  deleteCard(gameId: string, typeId: string, cardId: string): Promise<CardsView> {
    return this.lock(async () => {
      checkCardId(cardId);
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const doc = await this.deckDoc(gameId, type);
      const index = doc ? cardIds(doc).indexOf(cardId) : -1;
      if (!doc || index < 0) throw new StudioError(404, `Nie ma karty „${cardId}”.`);
      if (cardIds(doc).length === 1) await this.workspace.remove(typeDeckFile(gameId, type.id));
      else {
        removeCardAt(doc, index);
        await this.workspace.write(typeDeckFile(gameId, type.id), doc.toString());
      }
      return this.cardsView(gameId, game, type);
    });
  }

  duplicateCard(gameId: string, typeId: string, cardId: string): Promise<{ card: CardView; view: CardsView }> {
    return this.lock(async () => {
      checkCardId(cardId);
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const doc = await this.deckDoc(gameId, type);
      const index = doc ? cardIds(doc).indexOf(cardId) : -1;
      if (!doc || index < 0) throw new StudioError(404, `Nie ma karty „${cardId}”.`);
      const at = duplicateCardAt(doc, index);
      await this.workspace.write(typeDeckFile(gameId, type.id), doc.toString());
      const view = await this.cardsView(gameId, game, type);
      return { card: view.cards[at]!, view };
    });
  }

  /** Where to look at and export a type's cards. */
  async exportLinks(gameId: string, typeId: string): Promise<Record<string, unknown>> {
    const { game } = await this.readValid(gameId);
    const type = this.typeOf(game, gameId, typeId);
    const deck = typeAssetId(gameId, type.id);
    const exists = await this.workspace.has(typeDeckFile(gameId, type.id));
    const published = this.opts.publishedDir !== null && existsSync(join(this.opts.publishedDir, 'decks', deck, 'deck.yaml'));
    const styles = typeStyles(game, type).map((s) => ({ id: s, label: game.styles[s]!.label, template: typeStyleAssetId(gameId, type.id, s) }));
    return {
      deck,
      exists,
      styles,
      studio: `/studio/#/game/${encodeURIComponent(gameId)}/element/${encodeURIComponent(type.id)}`,
      gallery: `/studio/#/game/${encodeURIComponent(gameId)}/gallery`,
      export: `/studio/#/game/${encodeURIComponent(gameId)}/export`,
      snap: { method: 'POST', url: '/studio/api/render/snap', body: { deck, ...(styles[0] ? { style: styles[0].id } : {}) } },
      published,
      note: 'Eksport PNG, arkuszy TTS i PDF: zakładka „Eksport” gry w studiu (działa bez publikowania), w wybranym stylu; render/snap przyjmuje style.',
    };
  }

  /**
   * A type compiled in memory in one style (nothing is written): `bind` instead of the style's
   * bindings (default: the saved ones, else proposed ones), `values` a card to fill it with.
   * Returns the template, the card as the layers see it and each bound slot with its box, so
   * the studio can draw the connections. Wrong bindings are refused (422, Polish).
   */
  async preview(gameId: string, typeId: string, input: { style?: unknown; bind?: unknown; values?: unknown }): Promise<TypePreview> {
    const { game } = await this.readValid(gameId);
    const type = this.typeOf(game, gameId, typeId);
    const style = input.style === undefined || input.style === null || input.style === '' ? Object.keys(game.styles)[0]! : input.style;
    if (typeof style !== 'string' || !Object.hasOwn(game.styles, style)) {
      throw new StudioError(400, `Gra nie ma stylu „${String(style)}” (style: ${Object.keys(game.styles).join(', ')}).`);
    }
    const sourceStyle = designStyle(game, type, style);
    const designId = type.designs[sourceStyle];
    if (designId === undefined) throw new StudioError(409, `Typ „${type.name}” nie ma wyglądu w stylu „${game.styles[style]!.label}”.`);
    const { lib } = await this.library();
    const design = await this.design(lib, designId);
    let bind: Record<string, Binding>;
    if (input.bind === undefined || input.bind === null) bind = bindingsOf(type, sourceStyle, design).bind;
    else {
      if (!isPlain(input.bind)) throw new StudioError(400, 'bind: podaj {miejsce: wiązanie}.');
      bind = {};
      const bad: string[] = [];
      for (const [slot, value] of Object.entries(input.bind)) {
        const r = parseBinding(value);
        if ('problem' in r) bad.push(`bind.${slot}: ${r.problem}`);
        else bind[slot] = r.binding;
      }
      if (bad.length) throw new StudioError(422, 'Wiązania mają błędy.', bad);
    }
    const problems = checkTypeAgainstDesign(type, design, bind);
    if (problems.length) throw new StudioError(422, 'Wiązania nie pasują do wyglądu.', problems);
    const compiled = compileType(gameId, game, type, design, { id: style, label: game.styles[style]!.label }, bind);
    const valid = TemplateSchema.safeParse(compiled.template);
    if (!valid.success) throw new StudioError(422, 'Zbudowany szablon ma błędy.', valid.error.issues.map((i) => `szablon: ${i.path.join('.')}: ${i.message}`));
    const values = input.values === undefined || input.values === null ? sampleTypeCard(game, type, 'podglad') : Games.values(input.values);
    const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(values).filter(([k]) => k !== 'id')));
    const given = { ...check.card, id: 'podglad', count: 1, vars: {} } as CardData;
    const card = flattenCard(valid.data.layers, valid.data.structured, given).card as Record<string, unknown>;
    return {
      style,
      design: designId,
      template: compiled.template,
      card,
      bindings: compiled.bindings.map((b) => ({ ...b, value: card[b.name] })),
      dropped: compiled.dropped,
      unbound: unboundFields(type, compiled.bindings),
      warnings: compiled.warnings,
      problems: check.problems,
      missing: check.missing,
    };
  }

  /* ---------------------------------------------------------------- bundle */

  /** The cards of every type's deck as written, by type id (none: no deck yet). */
  private async allCards(gameId: string, game: GameDef): Promise<Record<string, Record<string, unknown>[]>> {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const type of game.types) {
      const doc = await this.deckDoc(gameId, type);
      out[type.id] = doc ? cardIds(doc).map((_, i) => cardRaw(doc, i)) : [];
    }
    return out;
  }

  private async bundleOf(gameId: string, game: GameDef, sets: readonly GameSet[]): Promise<GameBundle> {
    return exportBundle(gameId, game, await this.allCards(gameId, game), sets);
  }

  /**
   * The game bundle (docs/studio.md, „Pakiet gry”) of the sets `sets` (`base,expansion:x`;
   * empty: every set), as an object and as the file text.
   */
  bundle(id: string, sets?: string | null): Promise<{ bundle: GameBundle; text: string }> {
    return this.lock(async () => {
      const { game } = await this.readValid(id);
      const bundle = await this.bundleOf(id, game, studioErrors(() => parseSets(game, sets), 400));
      return { bundle, text: bundleJson(bundle) };
    });
  }

  /** The JSON Schema of the game's bundle (sets as in `bundle`), as the file text. */
  schema(id: string, sets?: string | null): Promise<string> {
    return this.lock(async () => {
      const { game } = await this.readValid(id);
      return bundleJson(bundleSchema(id, game, studioErrors(() => parseSets(game, sets), 400)));
    });
  }

  /**
   * Imports a game bundle: checks it (Polish problems, 422), and returns what it changes. With
   * `apply`, writes it too: game.yaml (comments of unchanged parts kept; designs, colour zones
   * and backs of the elements kept), each changed deck, and removes elements the bundle drops
   * (in its sets). Every write is snapshotted in one group, so one „Cofnij” undoes the import.
   * `id`: import under another game id than the bundle's.
   */
  importBundle(input: unknown, opts: { apply?: boolean; id?: string } = {}): Promise<{ summary: ImportSummary; applied: boolean; view?: GameView }> {
    return this.lock(() =>
      this.workspace.group(async () => {
        const bundle = studioErrors(() => readBundle(input), 422);
        const id = checkId(opts.id ?? bundle.id, 'gry');
        let target: ImportTarget | null = null;
        let previous: string | undefined;
        if (await this.workspace.has(gameFile(id))) {
          const r = await this.read(id);
          if (!r.game) throw new StudioError(422, `Plik games/${id}/game.yaml ma błędy; popraw go przed importem.`, r.problems);
          previous = r.text;
          target = { raw: isPlain(r.raw) ? r.raw : {}, game: r.game, cards: await this.allCards(id, r.game) };
        }
        const plan = studioErrors(() => planImport(id, bundle, target), 422);
        const { lib } = await this.library();
        const problems = await this.checkDesigns(lib, plan.game);
        if (problems.length) throw new StudioError(422, 'Elementy z pakietu nie pasują do swoich wyglądów.', problems);
        if (!opts.apply) return { summary: plan.summary, applied: false };
        await this.applyImport(id, plan, target, previous);
        return { summary: plan.summary, applied: true, view: await this.view(id, false) };
      }),
    );
  }

  private async applyImport(id: string, plan: ImportPlan, target: ImportTarget | null, previous: string | undefined): Promise<void> {
    const { game } = plan;
    const text = gameYaml(plan.raw, previous);
    if (text !== previous) await this.workspace.write(gameFile(id), text);
    for (const ep of plan.elements) {
      if (!ep.dirty) continue;
      const type = game.types.find((t) => t.id === ep.id)!;
      const file = typeDeckFile(id, type.id);
      const doc = await this.deckDoc(id, type);
      if (!ep.cards.length) {
        if (doc) await this.workspace.remove(file);
        continue;
      }
      if (!doc) {
        const cards = ep.cards.map((c) => importedCard(type, c));
        const styles = typeStyles(game, type);
        await this.workspace.write(file, styles.length ? typeDeckYaml(id, game, type, cards, styles) : bareDeckYaml(id, game, type, cards));
        continue;
      }
      const seq = doc.get('cards', true);
      if (!isSeq(seq)) throw new StudioError(422, `Talia ${file} nie ma listy kart.`);
      const nodes = new Map<string, YamlNode>();
      for (const item of seq.items) if (isMap(item)) nodes.set(String(item.get('id')), item);
      seq.items = ep.cards.map((c) => {
        const node = nodes.get(c.id);
        if (c.from === 'kept' && isMap(node)) {
          // Outside the bundle: the card stays, in its set (its element may have moved), without removed fields.
          const own = ownSet(type, c.set);
          if (own === undefined) node.delete('set');
          else if (node.get('set') !== own) node.set('set', own);
          for (const f of ep.removedFields) node.delete(f);
          return node;
        }
        const value = importedCard(type, c, isMap(node) ? (node.toJSON() as Record<string, unknown>) : undefined);
        return node ? syncNode(doc, node, value) : (doc.createNode(value) as YamlNode);
      }) as typeof seq.items;
      await this.workspace.write(file, doc.toString());
    }
    // Elements the bundle removed: their decks (snapshotted) and derived templates (rebuilt by undo).
    const styles = new Set([...Object.keys(target?.game.styles ?? {}), ...Object.keys(game.styles)]);
    for (const t of plan.removed) {
      for (const tid of [typeAssetId(id, t), ...[...styles].map((s) => typeStyleAssetId(id, t, s))]) {
        const own = `templates/${tid}/template.yaml`;
        if (!(await this.workspace.has(own)) || derivedOf(await this.workspace.readText(own))?.game !== id) continue;
        for (const f of await this.workspace.list([`templates/${tid}`])) await this.workspace.remove(f.path, { history: false });
      }
      for (const f of await this.workspace.list([`decks/${typeAssetId(id, t)}`])) await this.workspace.remove(f.path);
    }
    await this.compileAll(id, game, { createDecks: false, write: true });
  }

  /* ---------------------------------------------------------------- publish */

  /**
   * Publishes every type's deck with the derived template and design of every style,
   * game.yaml, and the game bundle with its schema (games/<id>/bundle.json, schema.json): the
   * base game and the expansions, never the workshop. Types in the workshop are
   * left out (and their previously published deck removed), workshop cards of other types are
   * taken out of the published deck.yaml, workshop types out of the published game.yaml.
   */
  publish(id: string): Promise<{ game: string; decks: string[]; templates: string[]; files: string[]; drafts: { types: string[]; cards: number } }> {
    return this.lock(async () => {
      if (!this.opts.publishedDir) throw new StudioError(503, 'Publikowanie jest wyłączone: nie ustawiono CF_PUBLISHED_DIR.');
      const { game } = await this.readValid(id);
      if (game.private) {
        throw new StudioError(409, `Gra „${game.name}” jest prywatna (private: true, np. karty cudzej gry), więc zostaje w studiu. Nie publikuje się jej ani jej wyglądów.`);
      }
      const statuses = await this.compileAll(id, game, { createDecks: false, write: true });
      const drafts = { types: statuses.filter((s) => s.set === DRAFT_SET).map((s) => s.id), cards: 0 };
      const released = statuses.filter((s) => s.set !== DRAFT_SET);
      const broken = released.filter((s) => s.problems.length);
      if (broken.length) throw new StudioError(422, 'Nie wszystkie typy kart dają się zbudować.', broken.flatMap((s) => s.problems.map((p) => `${s.name}: ${p}`)));
      const { lib, studio } = await this.library();
      const pub = emptyPublication();
      const decks: string[] = [];
      for (const s of released) {
        const file = typeDeckFile(id, s.id);
        if (!studio.has(file)) continue;
        const type = game.types.find((t) => t.id === s.id)!;
        const only = deckWithoutDrafts(await this.workspace.readText(file), type, file);
        drafts.cards += only.dropped;
        if (!only.kept) continue;
        await collectDeck(pub, { workspace: this.workspace, lib, studio }, s.deck, only.dropped ? { deckText: only.text } : {});
        decks.push(s.deck);
      }
      if (!decks.length) throw new StudioError(422, drafts.types.length || drafts.cards ? 'Gra nie ma kart do opublikowania poza pracownią (karty w pracowni nie są publikowane).' : 'Gra nie ma jeszcze kart do opublikowania.');
      // A type moved to the workshop disappears from the published library.
      for (const t of drafts.types) pub.replace.add(`decks/${typeAssetId(id, t)}`);
      for (const s of released) if (!decks.includes(s.deck)) pub.replace.add(`decks/${s.deck}`);
      const gameText = await this.workspace.readText(gameFile(id));
      pub.copies.set(gameFile(id), async () => gameWithoutDrafts(gameText));
      // The game bundle and its schema for game engines (docs/studio.md, „Pakiet gry”), without the workshop.
      const sets = releasedSets(game);
      const bundle = bundleJson(await this.bundleOf(id, game, sets));
      const schema = bundleJson(bundleSchema(id, game, sets));
      pub.copies.set(`games/${id}/bundle.json`, async () => bundle);
      pub.copies.set(`games/${id}/schema.json`, async () => schema);
      pub.replace.add(`games/${id}`);
      const files = await writePublication(this.opts.publishedDir, pub);
      return { game: id, decks, templates: [...pub.templates].sort(), files, drafts };
    });
  }
}

/* ------------------------------------------------------------------ bindings */

/**
 * The bindings a type uses in a style: its own, else (none saved yet) the ones autoBind
 * proposes for the design (`auto`: that proposal, with what stays unbound).
 */
export function bindingsOf(type: GameType, style: string, design: DesignLike): { bind: Record<string, Binding>; auto: AutoBinding | null } {
  const own = type.bindings[style] ?? {};
  if (Object.keys(own).length) return { bind: own, auto: null };
  const auto = autoBind(type, designSlots(design.loaded));
  return { bind: auto.bind, auto };
}

/** Fields of the type no kept binding reads (data only in this style). */
function unboundFields(type: GameType, bindings: readonly CompiledBinding[]): string[] {
  return type.fields.filter((f) => !bindings.some((b) => b.field === f.id)).map((f) => f.id);
}

/** Slots of the design without a binding in the compiled template (they are left out). */
function droppedSlots(design: DesignLike, compiled: { bindings: readonly CompiledBinding[] }): string[] {
  return designSlots(design.loaded)
    .filter((s) => !compiled.bindings.some((b) => b.slot === s.slot))
    .map((s) => s.slot);
}

/**
 * Explicit field renames applied to the bindings of a raw type (game.yaml as written), so a
 * renamed field keeps its slots in every style. Only renames of fields the type no longer has.
 */
export function renameBindingsRaw(type: Record<string, unknown>, renames: Record<string, string>): void {
  const ids = new Set((Array.isArray(type.fields) ? type.fields : []).map((f) => (isPlain(f) ? f.id : undefined)));
  const map = Object.fromEntries(Object.entries(renames).filter(([from]) => !ids.has(from)));
  if (!Object.keys(map).length || !isPlain(type.designs)) return;
  const designs: Record<string, unknown> = {};
  for (const [style, value] of Object.entries(type.designs)) {
    const ref = designRef(value);
    if (!isPlain(value) || !ref.bind) {
      designs[style] = value;
      continue;
    }
    const bind = Object.fromEntries(
      Object.entries(ref.bind).map(([slot, b]) => {
        if (typeof b === 'string') {
          const [field, ...key] = b.split('.');
          return [slot, Object.hasOwn(map, field!) ? [map[field!], ...key].join('.') : b];
        }
        if (isPlain(b) && typeof b.field === 'string' && Object.hasOwn(map, b.field)) return [slot, { ...b, field: map[b.field] }];
        return [slot, b];
      }),
    );
    designs[style] = { ...value, bind };
  }
  type.designs = designs;
}

/* ------------------------------------------------------------------ sets */

/**
 * deck.yaml of a type without the workshop's cards (a card's own `set`, else the type's),
 * comments kept: what publishing writes. `kept`/`dropped`: cards left and taken out.
 */
export function deckWithoutDrafts(text: string, type: Pick<GameType, 'set'>, file = 'deck.yaml'): { text: string; kept: number; dropped: number } {
  const doc = parseDeck(text);
  if (doc.errors.length) throw new StudioError(422, `Talia ${file} nie jest poprawnym YAML-em; popraw ją przed publikacją.`, doc.errors.map((e) => e.message));
  const n = cardIds(doc).length;
  const drafts = Array.from({ length: n }, (_, i) => i).filter((i) => cardSet(type, cardRaw(doc, i)) === DRAFT_SET);
  // Nothing left to publish: the deck is skipped (a deck needs at least one card).
  if (drafts.length === n || !drafts.length) return { text, kept: n - drafts.length, dropped: drafts.length };
  for (const i of drafts.reverse()) removeCardAt(doc, i);
  return { text: doc.toString(), kept: n - drafts.length, dropped: drafts.length };
}

/** game.yaml without the workshop's types (`set: draft`), comments kept: what publishing writes. */
export function gameWithoutDrafts(text: string): string {
  const doc = parseDocument(text);
  const seq = doc.get('types', true);
  if (doc.errors.length || !isSeq(seq)) return text;
  const before = seq.items.length;
  seq.items = seq.items.filter((item) => !(isMap(item) && item.get('set') === DRAFT_SET));
  return seq.items.length === before ? text : doc.toString();
}

/* ------------------------------------------------------------------ migration */

/**
 * Field changes between two versions of a type: renames (explicit, or found because the new
 * field took the removed field's slot) and fields removed for good.
 */
export function fieldChanges(
  before: GameType,
  after: GameType,
  explicit: Record<string, string> = {},
): { renames: Record<string, string>; removed: string[]; error?: string } {
  const oldIds = new Set(before.fields.map((f) => f.id));
  const newIds = new Set(after.fields.map((f) => f.id));
  const renames: Record<string, string> = {};
  for (const [from, to] of Object.entries(explicit)) {
    if (!oldIds.has(from)) return { renames, removed: [], error: `Typ „${after.name}”: nie było pola „${from}”, więc nie można zmienić jego nazwy.` };
    if (!newIds.has(to)) return { renames, removed: [], error: `Typ „${after.name}”: nie ma pola „${to}” (nowa nazwa pola „${from}”).` };
    if (newIds.has(from)) return { renames, removed: [], error: `Typ „${after.name}”: pole „${from}” nadal istnieje; zmiana nazwy na „${to}” zdublowałaby dane.` };
    renames[from] = to;
  }
  const gone = before.fields.filter((f) => !newIds.has(f.id) && !Object.hasOwn(renames, f.id));
  const added = after.fields.filter((f) => !oldIds.has(f.id) && !Object.values(renames).includes(f.id));
  /** The new field took the old one's slot in some style. */
  const sameSlot = (from: string, to: string) =>
    Object.entries(before.bindings).some(([style, bind]) => Object.entries(bind).some(([slot, b]) => b === from && after.bindings[style]?.[slot] === to));
  const bound = (t: GameType, id: string) => Object.values(t.bindings).some((bind) => Object.values(bind).some((b) => bindingField(b).field === id));
  for (const f of gone) {
    // Same slot (or the only unbound choice of the same variable): the field was renamed.
    const match = added.filter((a) => sameSlot(f.id, a.id) || (f.slot !== undefined && a.slot === f.slot) || (!bound(before, f.id) && !bound(after, a.id) && a.kind === 'choice' && a.variable === f.variable && f.kind === 'choice'));
    if (match.length === 1 && !Object.values(renames).includes(match[0]!.id)) renames[f.id] = match[0]!.id;
  }
  const removed = before.fields.filter((f) => !newIds.has(f.id) && !Object.hasOwn(renames, f.id)).map((f) => f.id);
  return { renames, removed };
}

/**
 * Applies renames to every card (and the deck `defaults`) and takes the removed fields out.
 * Returns the non-empty values that were taken out: field -> card id -> value.
 */
export function migrateDeck(doc: DeckDocument, renames: Record<string, string>, removed: string[]): { lost: Record<string, Record<string, unknown>> } {
  const lost: Record<string, Record<string, unknown>> = {};
  const maps: { id: string; node: unknown }[] = [];
  const defaults = doc.get('defaults', true);
  if (isMap(defaults)) maps.push({ id: 'defaults', node: defaults });
  const seq = doc.get('cards', true);
  if (isSeq(seq)) for (const item of seq.items) if (isMap(item)) maps.push({ id: String(item.get('id') ?? '?'), node: item });
  for (const { id, node } of maps) {
    if (!isMap(node)) continue;
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      if (typeof key === 'string' && Object.hasOwn(renames, key)) {
        if (isScalar(pair.key)) pair.key.value = renames[key];
        else pair.key = doc.createNode(renames[key]);
      }
    }
    for (const field of removed) {
      if (!node.has(field)) continue;
      const value = (node.toJSON() as Record<string, unknown>)[field];
      if (!isEmpty(value)) (lost[field] ??= {})[id] = value;
      node.delete(field);
    }
  }
  return { lost };
}

/* ------------------------------------------------------------------ bundle */

/** Runs `fn`; a BundleError (Polish) becomes a StudioError with `status`. */
function studioErrors<T>(fn: () => T, status: StudioError['status']): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof BundleError) throw new StudioError(status, err.message, err.details);
    throw err;
  }
}

/**
 * A card of deck.yaml from an imported one: id, its own set (when not its type's), the values
 * in field order, the look of the card it replaces (`vars`, `back`) and the count (written
 * when it is not 1 or the card had one).
 */
function importedCard(type: GameType, card: PlannedCard, previous?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id: card.id };
  const own = ownSet(type, card.set);
  if (own !== undefined) out.set = own;
  Object.assign(out, card.values ?? {});
  if (previous?.vars !== undefined) out.vars = previous.vars;
  if (previous?.back !== undefined) out.back = previous.back;
  const count = card.count ?? 1;
  if (count !== 1 || (previous !== undefined && Object.hasOwn(previous, 'count'))) out.count = count;
  return out;
}

/**
 * deck.yaml of an element without a look yet (an imported one): its cards wait there; the
 * engine needs a template, which the deck gets (`styles`) once the element has a design.
 */
export function bareDeckYaml(gameId: string, game: GameDef, type: GameType, cards: Record<string, unknown>[]): string {
  const def: Record<string, unknown> = { name: `${game.name}: ${type.name}`, lang: 'pl' };
  if (type.back !== undefined) def.back = type.back;
  def.cards = cards;
  const doc = new Document(def);
  doc.commentBefore = ` Karty typu „${type.name}” gry „${game.name}” (games/${gameId}/game.yaml). Typ nie ma jeszcze wyglądu: wybierz go w studiu, a talia dostanie swoje style.`;
  return doc.toString();
}

/** The `set` a card writes: none when it is empty or the type's own set (the card follows its type). */
function ownSet(type: GameType, set: unknown): GameSet | undefined {
  return typeof set === 'string' && set !== '' && set !== type.set ? (set as GameSet) : undefined;
}

function cardCountValue(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 999) throw new StudioError(422, 'Liczba kopii karty musi być liczbą całkowitą od 0 do 999.');
  return n;
}

function moveCard(doc: DeckDocument, from: number, to: number): void {
  const seq = doc.get('cards', true);
  if (!isSeq(seq)) return;
  const [item] = seq.items.splice(from, 1);
  seq.items.splice(to, 0, item!);
}
