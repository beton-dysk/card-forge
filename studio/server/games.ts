/**
 * Games and card types in the studio workspace (docs/studio.md, "Gry i typy kart"):
 *
 *   games/<game>/game.yaml              the game: variables and card types (edited by the user)
 *   templates/<game>-<type>/            derived template of a type (generated, never edited)
 *   decks/<game>-<type>/deck.yaml       the type's cards (edited per card)
 *   decks/<game>-<type>/_removed.yaml   values of removed fields, kept when the user confirms
 *
 * A derived template carries a hash of its sources (design files, the type, the game's
 * variables). It is rebuilt whenever that hash changes: on every save of the game, after a
 * file of the design changes through the file API or undo, and lazily before the game or its
 * cards are read. Derived templates are written without history snapshots (they come from
 * their sources), so „Cofnij” undoes the user's own changes, not a rebuild.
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
import { loadDeck, loadTemplate, validateDeck, type LoadedTemplate } from '../../src/loader.ts';
import { GameIdSchema, parseGame, TemplateSchema, typeAssetId, type GameDef, type GameType, type GameTypeKind } from '../../src/schema.ts';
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
import {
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
  type DesignLike,
  type DesignSlot,
  type DesignZone,
} from './game-compile.ts';
import { StudioError } from './paths.ts';
import { collectDeck, emptyPublication, studioLibrary, writePublication } from './publish.ts';
import type { Workspace } from './workspace.ts';

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export const gameFile = (game: string) => `games/${game}/game.yaml`;
export const typeTemplateFile = (game: string, type: string) => `templates/${typeAssetId(game, type)}/template.yaml`;
export const typeDeckFile = (game: string, type: string) => `decks/${typeAssetId(game, type)}/deck.yaml`;
export const removedFile = (game: string, type: string) => `decks/${typeAssetId(game, type)}/_removed.yaml`;

export interface GamesOptions {
  workspace: Workspace;
  repoRoot: string;
  publishedDir: string | null;
  now?: () => number;
}

export interface TypeStatus {
  id: string;
  name: string;
  /** Element kind (display only). */
  kind: GameTypeKind;
  design: string | null;
  /** Derived template and deck id: `<game>-<type>`. */
  template: string;
  deck: string;
  /** Cards in the type's deck (0 when the deck does not exist yet). */
  cards: number;
  /** The derived template is up to date with its design and the type. */
  compiled: boolean;
  /** Why the type cannot be compiled (Polish). */
  problems: string[];
  warnings: string[];
  /** Design layers the type leaves out (no field for them). */
  dropped: string[];
}

export interface GameSummary {
  id: string;
  name: string;
  description?: string;
  private: boolean;
  types: { id: string; name: string; kind: GameTypeKind; design: string | null; deck: string; cards: number }[];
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

export interface SaveResult {
  id: string;
  view: GameView;
  /** Field renames applied to cards, per type (explicit and found by slot). */
  renamed: Record<string, Record<string, string>>;
  /** Values moved to _removed.yaml: type -> field -> card ids. */
  removed: Record<string, Record<string, string[]>>;
  /** Decks of types removed from the game: they stay in decks/ (nothing is deleted). */
  orphanDecks: string[];
}

export interface CardView {
  id: string;
  count: number;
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
  template: string;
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
    for (const [k, v] of Object.entries(value)) {
      const child = node.get(k, true);
      node.set(k, child === undefined ? doc.createNode(v) : syncNode(doc, child, v));
    }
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

/** game.yaml text for a game object, keeping what it can of `previous` (comments, order, styles). */
export function gameYaml(value: unknown, previous?: string): string {
  const doc = previous ? parseDocument(previous) : new Document();
  if (!previous || doc.errors.length || !isMap(doc.contents)) {
    const fresh = new Document(value);
    fresh.commentBefore = ' Gra w studiu card-forge (docs/studio.md, „Gry i typy kart”).';
    return fresh.toString();
  }
  doc.contents = syncNode(doc, doc.contents, value) as typeof doc.contents;
  return doc.toString();
}

/** deck.yaml text of a card type's deck. */
export function typeDeckYaml(gameId: string, game: GameDef, type: GameType, cards: Record<string, unknown>[]): string {
  const def: Record<string, unknown> = { name: `${game.name}: ${type.name}`, template: typeAssetId(gameId, type.id), lang: 'pl' };
  if (type.back !== undefined) def.back = type.back;
  def.cards = cards;
  const doc = new Document(def);
  doc.commentBefore = ` Karty typu „${type.name}” gry „${game.name}” (games/${gameId}/game.yaml). Edytuj je w studiu.`;
  return doc.toString();
}

/** The header of a derived template. */
function generatedHeader(game: string, type: GameType, hash: string): string {
  return [
    GENERATED_MARK,
    `# Zbudowany z games/${game}/game.yaml (typ „${type.id}”) i wyglądu templates/${type.design}/.`,
    '# Nie edytuj tego pliku: zmień wygląd albo typ karty, a studio zbuduje go od nowa.',
    `# source: ${hash}`,
    '',
  ].join('\n');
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
        types.push({ id: t.id, name: t.name, kind: t.kind, design: t.design ?? null, deck: typeAssetId(id, t.id), cards: await this.cardCount(id, t.id) });
      }
      const name = r.game?.name ?? (isPlain(r.raw) && typeof r.raw.name === 'string' ? r.raw.name : id);
      out.push({ id, name, description: r.game?.description, private: r.game?.private ?? false, types, problems: r.problems });
    }
    return out;
  }

  private async cardCount(game: string, type: string): Promise<number> {
    const file = typeDeckFile(game, type);
    if (!(await this.workspace.has(file))) return 0;
    const doc = parseDeck(await this.workspace.readText(file));
    return doc.errors.length ? 0 : cardIds(doc).length;
  }

  /** The game with the state of each type; stale derived templates are rebuilt first. */
  get(id: string): Promise<GameView> {
    return this.lock(() => this.view(id, true));
  }

  private async view(id: string, refresh: boolean): Promise<GameView> {
    const r = await this.read(id);
    if (!r.game) return { id, game: null, text: r.text, problems: r.problems, types: [] };
    const statuses = await this.compileAll(id, r.game, { createDecks: false, write: refresh });
    return { id, game: r.game, text: r.text, problems: statuses.flatMap((s) => s.problems.map((p) => `${s.id}: ${p}`)), types: statuses };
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

  /** Problems of a game against the library: designs exist, slots fit, backs exist (Polish). */
  private async checkDesigns(lib: Library, game: GameDef): Promise<string[]> {
    const problems: string[] = [];
    for (const [i, type] of game.types.entries()) {
      if (type.design !== undefined) {
        try {
          const design = await this.design(lib, type.design);
          for (const p of checkTypeAgainstDesign(type, design)) problems.push(`types[${i}] (${type.id}): ${p}`);
        } catch (err) {
          problems.push(`types[${i}] (${type.id}).design: ${problemsOf(err).join('; ')}`);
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
  private async sourceHash(lib: Library, game: GameDef, type: GameType, design: { id: string; text: string }): Promise<string> {
    const icons: string[] = [];
    for (const path of lib.paths(`templates/${design.id}/icons/`)) icons.push(`${path}:${sha256(await this.fileBytes(lib, path))}`);
    const variables = Object.fromEntries(type.fields.filter((f) => f.variable).map((f) => [f.variable, game.variables[f.variable!]]));
    // `kind` is display only: changing it never rebuilds the template.
    const { kind: _kind, ...built } = type;
    return sha256(JSON.stringify({ v: COMPILER_VERSION, name: game.name, type: built, variables, design: design.text, icons }));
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
    return out;
  }

  private async compileOne(lib: Library, gameId: string, game: GameDef, type: GameType, opts: { createDecks: boolean; write: boolean }): Promise<TypeStatus> {
    const assetId = typeAssetId(gameId, type.id);
    const status: TypeStatus = {
      id: type.id,
      name: type.name,
      kind: type.kind,
      design: type.design ?? null,
      template: assetId,
      deck: assetId,
      cards: await this.cardCount(gameId, type.id),
      compiled: false,
      problems: [],
      warnings: [],
      dropped: [],
    };
    if (type.design === undefined) {
      status.problems.push('typ nie ma jeszcze wyglądu (design)');
      return status;
    }
    let design;
    try {
      design = await this.design(lib, type.design);
    } catch (err) {
      status.problems.push(...problemsOf(err));
      return status;
    }
    const problems = checkTypeAgainstDesign(type, design);
    if (problems.length) {
      status.problems.push(...problems);
      return status;
    }
    const file = typeTemplateFile(gameId, type.id);
    const existing = (await this.workspace.has(file)) ? await this.workspace.readText(file) : null;
    if (existing !== null && !existing.startsWith(GENERATED_MARK)) {
      status.problems.push(`templates/${assetId}/ już istnieje i nie jest zbudowany z typu karty; zmień identyfikator typu albo gry`);
      return status;
    }
    if (lib.origin(file) === 'public') {
      status.problems.push(`szablon „${assetId}” jest w repozytorium; zmień identyfikator typu albo gry`);
      return status;
    }
    const compiled = compileType(gameId, game, type, design);
    status.warnings = compiled.warnings;
    status.dropped = compiled.dropped;
    const valid = TemplateSchema.safeParse(compiled.template);
    if (!valid.success) {
      status.problems.push(...valid.error.issues.map((i) => `szablon: ${i.path.join('.')}: ${i.message}`));
      return status;
    }
    // The whole text is compared (not only the hash), so a hand edit of the derived template is undone too.
    const hash = await this.sourceHash(lib, game, type, design);
    const next = generatedHeader(gameId, type, hash) + new Document(compiled.template).toString({ lineWidth: 0 });
    if (existing === next) status.compiled = true;
    else if (opts.write) {
      await this.workspace.write(file, next, { history: false });
      await this.copyIcons(lib, design.id, assetId);
      status.compiled = true;
    }
    if (opts.createDecks && opts.write && !(await this.workspace.has(typeDeckFile(gameId, type.id)))) {
      await this.workspace.write(typeDeckFile(gameId, type.id), typeDeckYaml(gameId, game, type, [sampleTypeCard(game, type, `${type.id}-1`)]));
      status.cards = 1;
    } else if (opts.write) {
      await this.syncDeckHeader(gameId, game, type);
    }
    return status;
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

  /** Keeps the deck's `template` and `back` in line with the type. */
  private async syncDeckHeader(gameId: string, _game: GameDef, type: GameType): Promise<void> {
    const file = typeDeckFile(gameId, type.id);
    if (!(await this.workspace.has(file))) return;
    const text = await this.workspace.readText(file);
    const doc = parseDeck(text);
    if (doc.errors.length) return;
    const template = typeAssetId(gameId, type.id);
    if (doc.get('template') !== template) doc.set('template', template);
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
        const affected = m[1] === 'games' ? (m[2] === id ? r.game.types.map((t) => t.id) : []) : r.game.types.filter((t) => t.design === m[2]).map((t) => t.id);
        if (affected.length) await this.compileAll(id, r.game, { createDecks: false, write: true, only: affected }).catch(() => undefined);
      }
    });
  }

  /* ---------------------------------------------------------------- saving */

  /** Validates a game input: the schema, then the designs. Returns the game and the YAML to write. */
  private async prepare(input: SaveInput, previousText?: string): Promise<{ game: GameDef; text: string }> {
    let raw: unknown;
    let text: string;
    if (typeof input.text === 'string') {
      const doc = parseDocument(input.text, { uniqueKeys: true });
      if (doc.errors.length) throw new StudioError(422, 'game.yaml nie jest poprawnym YAML-em.', doc.errors.map((e) => e.message));
      raw = doc.toJS();
      text = input.text;
    } else if (isPlain(input.game)) {
      raw = clean(input.game);
      text = gameYaml(raw, previousText);
    } else throw new StudioError(400, 'Podaj grę (game) albo tekst game.yaml (text).');
    const r = parseGame(raw);
    if (!r.ok) throw new StudioError(422, 'Gra ma błędy.', r.problems);
    const { lib } = await this.library();
    const problems = await this.checkDesigns(lib, r.game);
    if (problems.length) throw new StudioError(422, 'Typy kart nie pasują do wyglądów.', problems);
    return { game: r.game, text };
  }

  create(input: SaveInput & { id?: string }): Promise<SaveResult> {
    return this.lock(async () => {
      const { game, text } = await this.prepare(input);
      const id = input.id !== undefined ? checkId(input.id, 'gry') : slug(game.name, 40).replace(/^[^a-z]+/, '') || 'gra';
      checkId(id, 'gry');
      if (await this.workspace.has(gameFile(id))) throw new StudioError(409, `Gra „${id}” już istnieje.`);
      await this.workspace.write(gameFile(id), text);
      await this.compileAll(id, game, { createDecks: true, write: true });
      return { id, view: await this.view(id, false), renamed: {}, removed: {}, orphanDecks: [] };
    });
  }

  update(id: string, input: SaveInput): Promise<SaveResult> {
    return this.lock(async () => {
      checkId(id, 'gry');
      const before = await this.read(id);
      const { game, text } = await this.prepare(input, before.text);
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
      return { id, view: await this.view(id, false), renamed, removed, orphanDecks };
    });
  }

  /** Deletes the game, its derived templates and its decks (each file snapshotted: „Cofnij” brings them back). */
  remove(id: string): Promise<{ removed: string[] }> {
    return this.lock(async () => {
      checkId(id, 'gry');
      if (!(await this.workspace.has(gameFile(id)))) throw new StudioError(404, `Nie ma gry „${id}”.`);
      const r = await this.read(id);
      const typeIds = (r.game?.types ?? []).map((t) => t.id);
      const removed: string[] = [];
      for (const t of typeIds) {
        for (const f of await this.workspace.list([`templates/${typeAssetId(id, t)}`])) {
          const text = f.path.endsWith('/template.yaml') ? await this.workspace.readText(f.path) : null;
          if (text !== null && !text.startsWith(GENERATED_MARK)) continue;
          await this.workspace.remove(f.path, { history: false });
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
      return this.cardsView(gameId, game, type, !status!.problems.length);
    });
  }

  private async cardsView(gameId: string, game: GameDef, type: GameType, checkDeck = true): Promise<CardsView> {
    const doc = await this.deckDoc(gameId, type);
    const assetId = typeAssetId(gameId, type.id);
    const cards: CardView[] = [];
    if (doc) {
      for (let i = 0; i < cardIds(doc).length; i++) {
        const raw = cardRaw(doc, i);
        const check = checkTypeCard(game, type, raw);
        cards.push({ id: String(raw.id ?? `#${i + 1}`), count: typeof raw.count === 'number' ? raw.count : 1, values: raw, problems: check.problems, missing: check.missing });
      }
    }
    const deckProblems: string[] = [];
    if (doc && checkDeck && (await this.workspace.has(typeTemplateFile(gameId, type.id)))) {
      try {
        const { lib } = await this.library();
        const deck = await loadDeck(lib, assetId);
        const template = await loadTemplate(lib, assetId);
        for (const p of validateDeck(lib, deck, template)) deckProblems.push(`${p.path}: ${p.message}`);
        for (const card of deck.cards) {
          for (const icon of checkCard(template.layers, card, { varsBy: template.def.varsBy }).iconsUsed) {
            if (!template.icons.has(icon) && !deckProblems.some((p) => p.includes(`"${icon}"`))) deckProblems.push(`${card.id}: nieznana ikona „${icon}”`);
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
    return { game: gameId, type, template: assetId, deck: doc ? assetId : null, cards, deckProblems, choices };
  }

  /** Values of a request body as card values (`null` removes a value on update). */
  private static values(body: unknown): Record<string, unknown> {
    if (!isPlain(body)) throw new StudioError(400, 'Podaj wartości karty (values).');
    return body;
  }

  /** Adds a card (id from the values when not given). Missing required values are reported, not refused. */
  addCard(gameId: string, typeId: string, input: { id?: unknown; values?: unknown; count?: unknown; after?: unknown }): Promise<{ card: CardView; view: CardsView }> {
    return this.lock(async () => {
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const values = Games.values(input.values ?? {});
      const check = checkTypeCard(game, type, Object.fromEntries(Object.entries(values).filter(([k]) => k !== 'id')));
      if (check.problems.length) throw new StudioError(422, 'Karta ma niepoprawne wartości.', check.problems);
      let doc = await this.deckDoc(gameId, type);
      if (!doc) {
        const [status] = await this.compileAll(gameId, game, { createDecks: false, write: true, only: [type.id] });
        if (status!.problems.length && !(await this.workspace.has(typeTemplateFile(gameId, type.id)))) {
          throw new StudioError(409, `Typ „${type.name}” nie ma jeszcze zbudowanego wyglądu; wybierz wygląd i miejsca pól, potem dodaj karty.`, status!.problems);
        }
        doc = parseDeck(typeDeckYaml(gameId, game, type, []));
      }
      const id = input.id !== undefined ? checkCardId(String(input.id)) : uniqueCardId(doc, cardIdBase(type, check.card));
      if (cardIds(doc).includes(id)) throw new StudioError(409, `Karta „${id}” już jest w talii.`);
      const card: Record<string, unknown> = { id };
      for (const [k, v] of Object.entries(check.card)) if (k !== 'id' && !isEmpty(v)) card[k] = v;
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

  /** Changes a card: values (`null` removes one), `id` (rename), `count`. */
  updateCard(gameId: string, typeId: string, cardId: string, input: { id?: unknown; values?: unknown; count?: unknown }): Promise<{ card: CardView; view: CardsView }> {
    return this.lock(async () => {
      checkCardId(cardId);
      const { game } = await this.readValid(gameId);
      const type = this.typeOf(game, gameId, typeId);
      const doc = await this.deckDoc(gameId, type);
      const index = doc ? cardIds(doc).indexOf(cardId) : -1;
      if (!doc || index < 0) throw new StudioError(404, `Nie ma karty „${cardId}”.`);
      const patch = input.values === undefined ? {} : Games.values(input.values);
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
        const v = check.card[k];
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
    return {
      deck,
      exists,
      studio: `/studio/#/game/${encodeURIComponent(gameId)}/element/${encodeURIComponent(type.id)}`,
      gallery: `/studio/#/game/${encodeURIComponent(gameId)}/gallery`,
      export: `/studio/#/game/${encodeURIComponent(gameId)}/export`,
      snap: { method: 'POST', url: '/studio/api/render/snap', body: { deck } },
      published,
      note: 'Eksport PNG, arkuszy TTS i PDF: zakładka „Eksport” gry w studiu (działa bez publikowania).',
    };
  }

  /* ---------------------------------------------------------------- publish */

  /** Publishes every type's deck with its derived template and design, and game.yaml. */
  publish(id: string): Promise<{ game: string; decks: string[]; templates: string[]; files: string[] }> {
    return this.lock(async () => {
      if (!this.opts.publishedDir) throw new StudioError(503, 'Publikowanie jest wyłączone: nie ustawiono CF_PUBLISHED_DIR.');
      const { game } = await this.readValid(id);
      if (game.private) {
        throw new StudioError(409, `Gra „${game.name}” jest prywatna (private: true, np. karty cudzej gry), więc zostaje w studiu. Nie publikuje się jej ani jej wyglądów.`);
      }
      const statuses = await this.compileAll(id, game, { createDecks: false, write: true });
      const broken = statuses.filter((s) => s.problems.length);
      if (broken.length) throw new StudioError(422, 'Nie wszystkie typy kart dają się zbudować.', broken.flatMap((s) => s.problems.map((p) => `${s.name}: ${p}`)));
      const { lib, studio } = await this.library();
      const pub = emptyPublication();
      const decks: string[] = [];
      for (const s of statuses) {
        if (!studio.has(typeDeckFile(id, s.id))) continue;
        await collectDeck(pub, { workspace: this.workspace, lib, studio }, s.deck);
        decks.push(s.deck);
      }
      if (!decks.length) throw new StudioError(422, 'Gra nie ma jeszcze kart do opublikowania.');
      pub.copies.set(gameFile(id), () => this.workspace.readText(gameFile(id)));
      pub.replace.add(`games/${id}`);
      const files = await writePublication(this.opts.publishedDir, pub);
      return { game: id, decks, templates: [...pub.templates].sort(), files };
    });
  }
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
  for (const f of gone) {
    // Same slot (or the only choice of the same variable): the field was renamed.
    const match = added.filter((a) => (f.slot !== undefined && a.slot === f.slot) || (f.slot === undefined && a.slot === undefined && a.kind === 'choice' && a.variable === f.variable && f.kind === 'choice'));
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
