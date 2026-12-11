/**
 * Games and card types (studio/server/games.ts, game-compile.ts, games-api.ts, stage
 * game-setup): the game.yaml schema, compiling a type into a derived template the engine
 * loads (one per style), game styles and the migration of old game.yaml files, cards per
 * type, field rename migration, API guards, publishing and the game-setup intent on the fake
 * provider. No network, no cost.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { checkTypeCard, compileType, designSlots, GENERATED_MARK } from '../studio/server/game-compile.ts';
import { deckWithoutDrafts, derivedOf, fieldChanges, Games, gameWithoutDrafts, gameYaml, migrateDeck } from '../studio/server/games.ts';
import type { JobInfo, Plan } from '../studio/server/pipeline/assistant.ts';
import { pipelinePlugin } from '../studio/server/pipeline/plugin.ts';
import { fakeRoute, parseRouterAnswer } from '../studio/server/pipeline/router.ts';
import { fakeGameSetup } from '../studio/server/pipeline/stages/game-setup.ts';
import { studioLibrary } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { parseDeck } from '../studio/ui/deck-doc.ts';
import { addStyle, deleteStyle, rawGame, renameStyle } from '../studio/ui/game-model.ts';
import { loadDeck, loadDeckWithTemplate, loadTemplate } from '../src/loader.ts';
import { cardSet, isGameSet, migrateGameRaw, parseGame, selectedCards, type GameDef } from '../src/game-schema.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** An original test design: a frame with a recolourable band, a name plate, four text slots. */
const DESIGN = `# Wygląd testowy (komentarz)
name: Test design
size: { width: 63, height: 88 }
fonts:
  - { family: Oswald, weight: 600 }
  - { family: Source Sans 3, weight: 400 }
vars: { paper: "#efe9dd" }
styles:
  title: { font: Oswald, weight: 600, size: 10, color: "#ffffff" }
  body: { font: Source Sans 3, weight: 400, size: 8, color: "#222222" }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], fit: fill, zones: [{ mask: masks/band.svg, color: "#777777" }] }
  - { id: plate, type: image, src: plate.svg, box: [10, 4, 43, 10], fit: fill }
  - { id: title, type: text, field: title, style: title, box: [12, 5, 39, 8], align: center, valign: middle }
  - { id: value, type: text, field: value, style: title, box: [3, 4, 6, 8] }
  - { id: rules, type: richtext, field: rules, style: body, box: [6, 52, 51, 20], when: rules }
  - { id: cost-bg, type: image, src: plate.svg, box: [45, 75, 14, 9] }
  - { id: cost, type: text, field: cost, style: body, box: [46, 76, 12, 7] }
reference: { src: reference.svg, opacity: 0.5 }
`;

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#999"/></svg>';

/** The same slots in another look (a second style). */
const ANIME = DESIGN.replace('name: Test design', 'name: Anime design').replace('vars: { paper: "#efe9dd" }', 'vars: { paper: "#ffe0f0" }');

const GAME = {
  name: 'Bomb Busters',
  private: true,
  variables: {
    kolor: { label: 'Kolor', values: { niebieski: { label: 'Niebieski', color: '#1e5bb8' }, zolty: { label: 'Żółty', color: '#e6b800' }, czerwony: '#c62828' } },
  },
  types: [
    {
      id: 'kabel',
      name: 'Kabel',
      design: 'bb',
      fields: [
        { id: 'numer', label: 'Numer', kind: 'number', slot: 'title', required: true, range: [1, 12], grow: 'x' },
        { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true },
      ],
      colorBy: { band: 'kolor' },
    },
    {
      id: 'wyposazenie',
      name: 'Wyposażenie',
      design: 'bb',
      fields: [
        { id: 'nazwa', label: 'Nazwa', kind: 'text', slot: 'title', required: true, grow: 'x' },
        { id: 'numer', label: 'Numer', kind: 'number', slot: 'value', required: true },
        { id: 'efekt', label: 'Efekt', kind: 'richtext', slot: 'rules', grow: 'y' },
      ],
    },
  ],
};

let dir: string;
let ws: Workspace;
let config: StudioConfig;

function writeDesign(id = 'bb', text = DESIGN): void {
  const d = join(ws.root, 'templates', id);
  mkdirSync(join(d, 'masks'), { recursive: true });
  mkdirSync(join(d, 'icons'), { recursive: true });
  writeFileSync(join(d, 'template.yaml'), text);
  for (const f of ['frame.svg', 'plate.svg', 'reference.svg', 'masks/band.svg']) writeFileSync(join(d, f), SVG);
  writeFileSync(join(d, 'icons/gear.svg'), SVG);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-games-'));
  mkdirSync(join(dir, 'published'));
  config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published'), STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  await ws.init();
  writeDesign();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const games = () => new Games({ workspace: ws, repoRoot: ROOT, publishedDir: config.publishedDir });
const lib = async () => (await studioLibrary(ws, ROOT, null)).lib;
const yamlOf = (path: string) => readFileSync(join(ws.root, path), 'utf8');

/* ------------------------------------------------------------------ schema */

describe('game.yaml schema', () => {
  it('accepts the Bomb Busters game, with the colour shorthand', () => {
    const r = parseGame(GAME);
    expect(r.ok).toBe(true);
    const game = (r as { game: GameDef }).game;
    expect(game.variables.kolor!.values.czerwony).toEqual({ color: '#c62828' });
    expect(game.types[0]!.fields[0]).toMatchObject({ id: 'numer', kind: 'number', range: [1, 12], grow: 'x', required: true });
    expect(game.types[1]!.fields[2]!.required).toBe(false);
  });

  it('gives every type (element) a kind, cards by default', () => {
    const game = (parseGame(GAME) as { game: GameDef }).game;
    expect(game.types.map((t) => t.kind)).toEqual(['cards', 'cards']);
    const tokens = structuredClone(GAME) as Record<string, any>;
    tokens.types[0].kind = 'tokens';
    expect((parseGame(tokens) as { game: GameDef }).game.types[0]!.kind).toBe('tokens');
    tokens.types[0].kind = 'kostki';
    const r = parseGame(tokens);
    expect(r.ok ? [] : r.problems).toEqual([expect.stringMatching(/^types\.0\.kind: rodzaj elementu: jeden z cards, tokens, board, other/)]);
  });

  it('reports problems in Polish', () => {
    const problems = (raw: unknown) => {
      const r = parseGame(raw);
      return r.ok ? [] : r.problems;
    };
    // Field and type errors first (zod checks the whole game once its parts are valid).
    const bad = structuredClone(GAME) as Record<string, any>;
    bad.types[1].fields.push({ id: 'koszt', label: 'Koszt', kind: 'liczba', slot: 'x' });
    bad.types.push({ id: 'Zły', name: 'X', fields: [] });
    const all = problems(bad).join('\n');
    expect(all).toMatch(/types\.1\.fields\.3\.kind: rodzaj pola: jeden z/);
    expect(all).toMatch(/types\.2\.id: identyfikator: małe litery/);
    expect(all).toMatch(/co najmniej jednego pola/);
    const twice = structuredClone(GAME) as Record<string, any>;
    twice.types[1].fields.push({ id: 'nazwa', label: 'Druga', kind: 'text', slot: 'cost' });
    expect(problems(twice).join()).toMatch(/pole „nazwa” występuje dwa razy/);
    const unknownVar = structuredClone(GAME) as Record<string, any>;
    unknownVar.types[0].fields[1].variable = 'barwa';
    unknownVar.types[0].colorBy = {};
    expect(problems(unknownVar)).toEqual(['types.0.fields.1.variable: nie ma zmiennej „barwa” (zmienne: kolor)']);
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', fields: [{ id: 'k', label: 'K', kind: 'choice' }] }] }).join()).toMatch(/potrzebuje zmiennej gry/);
    // A field without a slot is data only, never a problem.
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', design: 'bb', fields: [{ id: 't', label: 'T', kind: 'text' }] }] })).toEqual([]);
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', fields: [{ id: 't', label: 'T', kind: 'text', slot: 's' }, { id: 'u', label: 'U', kind: 'text', slot: 's' }] }] }).join()).toMatch(/miejsce „s” ma już pole „t”/);
    // zod's built-in messages are Polish too.
    expect(problems({ name: 5 }).join()).toMatch(/musi być tekstem/);
    expect(problems({ name: 'X', private: 'tak' }).join()).toMatch(/Nieprawidłowe dane wejściowe/);
  });
});

describe('game styles in game.yaml', () => {
  it('parses styles; the old `design` belongs to the default style', () => {
    const game = (parseGame(GAME) as { game: GameDef }).game;
    expect(game.styles).toEqual({ podstawowy: { label: 'Podstawowy' } });
    expect(game.types[0]!.designs).toEqual({ podstawowy: 'bb' });
    expect('design' in game.types[0]!).toBe(false);
    const { design: _d, ...kabel } = GAME.types[0]!;
    const styled = parseGame({ ...GAME, styles: { klasyczny: {}, anime: { label: 'Anime' } }, types: [{ ...kabel, designs: { anime: 'bb' } }] });
    expect(styled.ok && styled.game.styles).toEqual({ klasyczny: { label: 'klasyczny' }, anime: { label: 'Anime' } });
    // An old `design` next to `styles` belongs to the first style.
    const both = parseGame({ ...GAME, styles: { klasyczny: {}, anime: {} }, types: [{ ...GAME.types[0], designs: { anime: 'bb2' } }] });
    expect(both.ok && both.game.types[0]!.designs).toEqual({ klasyczny: 'bb', anime: 'bb2' });
  });

  it('reports style problems in Polish', () => {
    const problems = (raw: unknown) => {
      const r = parseGame(raw);
      return r.ok ? [] : r.problems;
    };
    const { design: _d, ...kabel } = GAME.types[0]!;
    expect(problems({ ...GAME, types: [{ ...kabel, designs: { inny: 'bb' } }] })).toEqual(['types.0.designs.inny: gra nie ma stylu „inny” (style: podstawowy)']);
    expect(problems({ ...GAME, styles: {} }).join()).toMatch(/co najmniej jednego stylu/);
    expect(problems({ ...GAME, styles: { Zly: {} } }).join()).toMatch(/^styles.Zly: /);
    // Fields need no slot; bindings must name fields of the type, parts only of amounts fields.
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', designs: { podstawowy: 'bb' }, fields: [{ id: 't', label: 'T', kind: 'text' }] }] })).toEqual([]);
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', designs: { podstawowy: { design: 'bb', bind: { title: 'brak', value: 't.x' } } }, fields: [{ id: 't', label: 'T', kind: 'text' }] }] })).toEqual([
      'types.0.designs.podstawowy.bind.title: wiązanie do pola „brak”, którego typ nie ma (pola: t)',
      expect.stringMatching(/^types\.0\.designs\.podstawowy\.bind\.value: „t\.x”: część pola .* ma tylko pole kosztu/),
    ]);
    // A design id that is not one says what was given and what is expected.
    expect(problems({ name: 'X', types: [{ id: 'a', name: 'A', designs: { podstawowy: 'templates/bb/template.yaml' }, fields: [{ id: 't', label: 'T', kind: 'text' }] }] })).toEqual([
      expect.stringMatching(/^types\.0\.designs\.podstawowy\.design: wygląd „templates\/bb\/template\.yaml” nie jest identyfikatorem szablonu; podaj nazwę katalogu w templates\//),
    ]);
  });

  it('migrateGameRaw writes the old format in the new one, keys in place', () => {
    const { raw, changed } = migrateGameRaw({ name: 'X', private: true, variables: {}, types: [{ id: 'a', name: 'A', design: 'bb', fields: [] }, { id: 'b', name: 'B', fields: [] }] });
    expect(changed).toBe(true);
    expect(raw).toEqual({ name: 'X', private: true, styles: { podstawowy: { label: 'Podstawowy' } }, variables: {}, types: [{ id: 'a', name: 'A', designs: { podstawowy: 'bb' }, fields: [] }, { id: 'b', name: 'B', fields: [] }] });
    expect(Object.keys(raw as object)).toEqual(['name', 'private', 'styles', 'variables', 'types']);
    expect(migrateGameRaw(raw).changed).toBe(false);
  });
});

/* ------------------------------------------------------------------ compile */

describe('compiling a card type', () => {
  it('lists the slots a design offers', async () => {
    const t = await loadTemplate(await lib(), 'bb');
    expect(designSlots(t).map((s) => `${s.slot}:${s.type}`)).toEqual(['title:text', 'value:text', 'rules:richtext', 'cost:text']);
  });

  it('builds a derived template that loads, with varsBy colours, when on optional fields, grow and plates', async () => {
    const g = games();
    const result = await g.create({ id: 'bomb-busters', game: GAME });
    expect(result.view.problems).toEqual([]);
    expect(result.view.types.map((t) => [t.id, t.compiled, t.cards])).toEqual([
      ['kabel', true, 1],
      ['wyposazenie', true, 1],
    ]);

    // GAME is in the old format (`design` per type): it compiles into the default style.
    const text = yamlOf('templates/bomb-busters-kabel-podstawowy/template.yaml');
    expect(text.startsWith(GENERATED_MARK)).toBe(true);
    expect(text).toMatch(/Nie edytuj tego pliku/);
    const kabel = parse(text) as Record<string, any>;
    // The band zone takes the card's colour through a var.
    expect(kabel.vars.band).toBe('#777777');
    expect(kabel.varsBy.kolor).toEqual({ niebieski: { band: '#1e5bb8' }, zolty: { band: '#e6b800' }, czerwony: { band: '#c62828' } });
    const byId = Object.fromEntries((kabel.layers as Record<string, any>[]).map((l) => [l.id, l]));
    expect(byId.frame.zones[0]).toMatchObject({ mask: '/templates/bb/masks/band.svg', color: 'var(--band)' });
    expect(byId.frame.src).toBe('/templates/bb/frame.svg');
    expect(byId.title).toMatchObject({ field: 'numer', grow: { axis: 'x', max: 57 } });
    expect(byId.title.when).toBeUndefined();
    // The plate behind the number grows with it; the slots Kabel has no field for are left out, with the cost plate.
    expect(byId.plate.follow).toEqual({ layer: 'title', edges: ['left', 'right'] });
    expect(Object.keys(byId)).toEqual(['frame', 'plate', 'title']);
    expect(result.view.types[0]!.styles[0]!.dropped).toEqual(['value', 'rules', 'cost-bg', 'cost']);
    // Icons are copied (the engine loads template icons from the template's directory).
    expect(existsSync(join(ws.root, 'templates/bomb-busters-kabel-podstawowy/icons/gear.svg'))).toBe(true);

    const wyp = parse(yamlOf('templates/bomb-busters-wyposazenie-podstawowy/template.yaml')) as Record<string, any>;
    const wl = Object.fromEntries((wyp.layers as Record<string, any>[]).map((l) => [l.id, l]));
    expect(wl.rules).toMatchObject({ field: 'efekt', when: 'efekt', grow: { axis: 'y' } });
    expect(wl.value).toMatchObject({ field: 'numer' });
    expect(wl.title.field).toBe('nazwa');

    // The engine loads both, and the sample decks validate.
    const l = await lib();
    for (const id of ['bomb-busters-kabel', 'bomb-busters-wyposazenie']) {
      const t = await loadTemplate(l, `${id}-podstawowy`);
      expect(t.layers.length).toBeGreaterThan(0);
      await expect(loadDeckWithTemplate(l, id)).resolves.toBeTruthy();
    }
    const deck = parse(yamlOf('decks/bomb-busters-kabel/deck.yaml'));
    expect(deck).toMatchObject({
      styles: { podstawowy: { template: 'bomb-busters-kabel-podstawowy', label: 'Podstawowy' } },
      defaultStyle: 'podstawowy',
      cards: [{ id: 'kabel-1', numer: 1, kolor: 'niebieski' }],
    });
    expect(deck.template).toBeUndefined();
  });

  it('rejects types that do not fit the design, with Polish messages', async () => {
    const bad = structuredClone(GAME) as Record<string, any>;
    bad.types[0].fields[0].slot = 'nope';
    bad.types[1].fields[2].kind = 'art';
    delete bad.types[1].fields[2].grow;
    const err = await games().create({ id: 'bb2', game: bad }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422 });
    const details = (err as { details: string[] }).details.join('\n');
    expect(details).toMatch(/types\[0\] \(kabel\)\.designs\.podstawowy: wygląd „bb” nie ma miejsca „nope”/);
    expect(details).toMatch(/miejsce „rules” \(richtext\) nie przyjmie pola typu „ilustracja” \(pole „efekt”; przyjmuje: tekst z formatowaniem, tekst/);
    // A colour zone the design does not have is a warning (another style's design may have it).
    const zone = structuredClone(GAME) as Record<string, any>;
    zone.types[0].colorBy = { brak: 'kolor' };
    const made = await games().create({ id: 'bb4', game: zone });
    expect(made.view.types[0]!.problems).toEqual([]);
    expect(made.view.types[0]!.warnings.join('\n')).toMatch(/colorBy\.brak: wygląd „bb” nie ma takiej strefy ani zmiennej/);
    const missing = { ...GAME, types: [{ ...GAME.types[0], design: 'nie-ma' }] };
    await expect(games().create({ id: 'bb3', game: missing })).rejects.toMatchObject({ status: 422, details: [expect.stringMatching(/Nie ma wyglądu „nie-ma”/)] });
  });

  it('rebuilds a derived template when its design changes', async () => {
    const g = games();
    await g.create({ id: 'bomb-busters', game: GAME });
    const before = yamlOf('templates/bomb-busters-kabel-podstawowy/template.yaml');
    writeFileSync(join(ws.root, 'templates/bb/template.yaml'), DESIGN.replace('size: 10, color: "#ffffff"', 'size: 11, color: "#ffffff"'));
    const view = await g.get('bomb-busters');
    expect(view.types[0]!.compiled).toBe(true);
    const after = yamlOf('templates/bomb-busters-kabel-podstawowy/template.yaml');
    expect(after).not.toBe(before);
    expect(after).toMatch(/size: 11/);
    // Rebuilds are not undo steps.
    expect((await ws.history()).some((h) => h.path.startsWith('templates/bomb-busters-'))).toBe(false);
  });

  it('compileType is pure and keeps the design untouched', async () => {
    const l = await lib();
    const design = await loadTemplate(l, 'bb');
    const raw = parse(DESIGN) as Record<string, unknown>;
    const game = (parseGame(GAME) as { game: GameDef }).game;
    const out = compileType('g', game, game.types[1]!, { id: 'bb', raw, loaded: design });
    expect(out.dropped).toEqual(['cost-bg', 'cost']);
    expect(raw).toEqual(parse(DESIGN));
  });
});

/* ------------------------------------------------------------------ styles */

/** GAME with two styles: Kabel has a look in both, Wyposażenie only in the default one. */
function styledGame(): Record<string, any> {
  const g = structuredClone(GAME) as Record<string, any>;
  g.private = false;
  g.styles = { podstawowy: { label: 'Podstawowy' }, anime: { label: 'Anime' } };
  delete g.types[0].design;
  g.types[0].designs = { podstawowy: 'bb', anime: 'bb-anime' };
  delete g.types[1].design;
  g.types[1].designs = { podstawowy: 'bb' };
  return g;
}

describe('game styles', () => {
  beforeEach(() => writeDesign('bb-anime', ANIME));

  it('compiles one derived template per type and style; the deck names them in its styles block', async () => {
    const result = await games().create({ id: 'gra', game: styledGame() });
    expect(result.view.problems).toEqual([]);
    const [kabel, wyp] = result.view.types;
    expect(kabel!.styles.map((s) => [s.style, s.label, s.design, s.template, s.compiled])).toEqual([
      ['podstawowy', 'Podstawowy', 'bb', 'gra-kabel-podstawowy', true],
      ['anime', 'Anime', 'bb-anime', 'gra-kabel-anime', true],
    ]);
    expect(wyp!.styles.map((s) => [s.style, s.design, s.compiled])).toEqual([
      ['podstawowy', 'bb', true],
      ['anime', 'bb', true],
    ]);
    // Without its own design, the element uses the default design and bindings.
    expect([kabel!.compiled, wyp!.compiled, wyp!.problems]).toEqual([true, true, []]);
    expect(parse(yamlOf('templates/gra-wyposazenie-anime/template.yaml')).layers)
      .toEqual(parse(yamlOf('templates/gra-wyposazenie-podstawowy/template.yaml')).layers);

    const anime = yamlOf('templates/gra-kabel-anime/template.yaml');
    expect(derivedOf(anime)).toEqual({ game: 'gra', type: 'kabel', style: 'anime' });
    const def = parse(anime) as Record<string, any>;
    expect(def.name).toBe('Bomb Busters: Kabel (Anime)');
    expect(def.vars.paper).toBe('#ffe0f0');
    expect(def.layers[0].src).toBe('/templates/bb-anime/frame.svg');
    expect(parse(yamlOf('templates/gra-kabel-podstawowy/template.yaml')).vars.paper).toBe('#efe9dd');

    expect(parse(yamlOf('decks/gra-kabel/deck.yaml'))).toMatchObject({
      styles: { podstawowy: { template: 'gra-kabel-podstawowy', label: 'Podstawowy' }, anime: { template: 'gra-kabel-anime', label: 'Anime' } },
      defaultStyle: 'podstawowy',
    });
    expect(Object.keys(parse(yamlOf('decks/gra-wyposazenie/deck.yaml')).styles)).toEqual(['podstawowy', 'anime']);
    // The engine validates every style; each style opens with its own template.
    const l = await lib();
    await expect(loadDeckWithTemplate(l, 'gra-kabel')).resolves.toBeTruthy();
    expect((await loadDeck(l, 'gra-kabel', { style: 'anime' })).template).toBe('gra-kabel-anime');

    // The card view and export links name every style.
    const cards = await games().cards('gra', 'kabel');
    expect(cards.templates).toEqual({ podstawowy: 'gra-kabel-podstawowy', anime: 'gra-kabel-anime' });
    expect(cards.deckProblems).toEqual([]);
    expect((await games().exportLinks('gra', 'kabel')).styles).toEqual([
      { id: 'podstawowy', label: 'Podstawowy', template: 'gra-kabel-podstawowy' },
      { id: 'anime', label: 'Anime', template: 'gra-kabel-anime' },
    ]);
  });

  it('a design change in one style rebuilds only that style', async () => {
    const g = games();
    await g.create({ id: 'gra', game: styledGame() });
    const basic = yamlOf('templates/gra-kabel-podstawowy/template.yaml');
    writeFileSync(join(ws.root, 'templates/bb-anime/template.yaml'), ANIME.replace('size: 10, color: "#ffffff"', 'size: 12, color: "#ffffff"'));
    await g.refreshAfter('templates/bb-anime/template.yaml');
    expect(yamlOf('templates/gra-kabel-anime/template.yaml')).toMatch(/size: 12/);
    expect(yamlOf('templates/gra-kabel-podstawowy/template.yaml')).toBe(basic);
  });

  it('new, renamed and deleted styles follow in templates and decks', async () => {
    const g = games();
    await g.create({ id: 'gra', game: GAME });
    const save = async (change: (raw: ReturnType<typeof rawGame>) => void) => {
      const raw = rawGame(parse(yamlOf('games/gra/game.yaml')));
      change(raw);
      return g.update('gra', { game: raw });
    };
    // A new style inherits the default layout without copying it into the game definition.
    await save((raw) => void addStyle(raw, 'Anime', null));
    expect(existsSync(join(ws.root, 'templates/gra-kabel-anime/template.yaml'))).toBe(true);
    expect(parse(yamlOf('decks/gra-kabel/deck.yaml')).styles.anime).toEqual({ template: 'gra-kabel-anime', label: 'Anime' });
    expect(parse(yamlOf('games/gra/game.yaml')).types[0].designs.anime).toBeUndefined();
    // Its own design for one element.
    await save((raw) => void (raw.types![0]!.designs!.anime = 'bb-anime'));
    expect(yamlOf('templates/gra-kabel-anime/template.yaml')).toMatch(/\/templates\/bb-anime\/frame\.svg/);

    // A rename changes the label (the id stays: it names the templates and {style} folders).
    await save((raw) => renameStyle(raw, 'anime', 'Anime 2'));
    expect(parse(yamlOf('decks/gra-kabel/deck.yaml')).styles.anime.label).toBe('Anime 2');
    expect(parse(yamlOf('templates/gra-kabel-anime/template.yaml')).name).toBe('Bomb Busters: Kabel (Anime 2)');

    // Deleting the default style: its templates go, the other style becomes the default.
    const result = await save((raw) => deleteStyle(raw, 'podstawowy'));
    expect(result.view.types.map((t) => t.styles.map((s) => s.style))).toEqual([['anime'], ['anime']]);
    expect(existsSync(join(ws.root, 'templates/gra-kabel-podstawowy/template.yaml'))).toBe(false);
    expect(existsSync(join(ws.root, 'templates/gra-wyposazenie-podstawowy/template.yaml'))).toBe(false);
    const deck = parse(yamlOf('decks/gra-kabel/deck.yaml'));
    expect([Object.keys(deck.styles), deck.defaultStyle]).toEqual([['anime'], 'anime']);
    // The cards stay (shared by every style).
    expect(deck.cards).toEqual([{ id: 'kabel-1', numer: 1, kolor: 'niebieski' }]);
    const text = yamlOf('games/gra/game.yaml');
    expect(text).toMatch(/^styles:\n {2}anime:\n {4}label: Anime 2$/m);
    expect(text).not.toMatch(/^ {4}design:/m);
  });

  it('an old game.yaml loads, compiles into the default style and is migrated on save', async () => {
    const old = { ...GAME, types: [GAME.types[1]] };
    mkdirSync(join(ws.root, 'games/stara'), { recursive: true });
    writeFileSync(join(ws.root, 'games/stara/game.yaml'), `# Stara gra\n${stringify(old)}`.replace('name: Bomb Busters', 'name: Bomb Busters # tytuł'));
    // What the studio wrote before styles: one derived template, a deck that names it.
    mkdirSync(join(ws.root, 'templates/stara-wyposazenie'), { recursive: true });
    writeFileSync(
      join(ws.root, 'templates/stara-wyposazenie/template.yaml'),
      `${GENERATED_MARK}\n# Zbudowany z games/stara/game.yaml (typ „wyposazenie”) i wyglądu templates/bb/.\n# source: x\nlayers: []\n`,
    );
    mkdirSync(join(ws.root, 'decks/stara-wyposazenie'), { recursive: true });
    writeFileSync(join(ws.root, 'decks/stara-wyposazenie/deck.yaml'), 'name: Stara\ntemplate: stara-wyposazenie\nlang: pl\ncards:\n  # moja karta\n  - id: noz\n    nazwa: Nóż\n    numer: 2\n');

    const g = games();
    const view = await g.get('stara');
    expect(view.problems).toEqual([]);
    expect(view.types[0]).toMatchObject({ designs: { podstawowy: 'bb' }, compiled: true });
    expect(existsSync(join(ws.root, 'templates/stara-wyposazenie/template.yaml'))).toBe(false);
    expect(existsSync(join(ws.root, 'templates/stara-wyposazenie-podstawowy/template.yaml'))).toBe(true);
    expect(yamlOf('decks/stara-wyposazenie/deck.yaml')).toBe(
      'name: Stara\nstyles:\n  podstawowy:\n    template: stara-wyposazenie-podstawowy\n    label: Podstawowy\ndefaultStyle: podstawowy\nlang: pl\ncards:\n  # moja karta\n  - id: noz\n    nazwa: Nóż\n    numer: 2\n',
    );
    await expect(loadDeckWithTemplate(await lib(), 'stara-wyposazenie')).resolves.toBeTruthy();
    // Reading does not rewrite game.yaml; saving does, keeping its comments.
    expect(yamlOf('games/stara/game.yaml')).toMatch(/^ {4}design: bb$/m);
    await g.update('stara', { text: yamlOf('games/stara/game.yaml') });
    const text = yamlOf('games/stara/game.yaml');
    expect(text).toContain('# Stara gra');
    expect(text).toContain('name: Bomb Busters # tytuł');
    expect(text).toMatch(/^styles:\n {2}podstawowy:\n {4}label: Podstawowy\nvariables:/m);
    // The legacy slots of the fields are the bindings of the style now.
    expect(text).toMatch(/^ {4}name: Wyposażenie\n {4}designs:\n {6}podstawowy:\n {8}design: bb\n {8}bind:\n {10}title: nazwa\n {10}value: numer\n {10}rules: efekt\n {4}fields:/m);
    expect(text).not.toMatch(/^ {4}design:/m);
    expect(text).not.toMatch(/slot:/);
  });
});

/* ------------------------------------------------------------------ cards and migration */

describe('cards of a type', () => {
  it('checks values against the type', () => {
    const game = (parseGame(GAME) as { game: GameDef }).game;
    const kabel = game.types[0]!;
    expect(checkTypeCard(game, kabel, { id: 'a', numer: '7', kolor: 'zolty' })).toEqual({ card: { id: 'a', numer: 7, kolor: 'zolty' }, problems: [], missing: [] });
    const bad = checkTypeCard(game, kabel, { numer: 13, kolor: 'fioletowy', nazwa: 'x' });
    expect(bad.problems.join('\n')).toMatch(/Numer \(numer\): musi być od 1 do 12/);
    expect(bad.problems.join('\n')).toMatch(/wybierz jedną z wartości: niebieski, zolty, czerwony/);
    expect(bad.problems.join('\n')).toMatch(/nieznane pole „nazwa”/);
    expect(checkTypeCard(game, kabel, {}).missing).toHaveLength(2);
  });

  it('finds renames by slot and reports removed fields', () => {
    const game = (parseGame(GAME) as { game: GameDef }).game;
    const before = game.types[1]!;
    const after = { ...before, fields: [{ ...before.fields[0]!, id: 'tytul' }, before.fields[1]!] };
    expect(fieldChanges(before, after)).toEqual({ renames: { nazwa: 'tytul' }, removed: ['efekt'] });
    expect(fieldChanges(before, after, { efekt: 'nazwa' }).error).toMatch(/nie ma pola „nazwa”/);
    const doc = parseDeck('# talia\ncards:\n  - id: a # pierwsza\n    nazwa: Nożyce\n    efekt: Tnij.\n  - id: b\n    nazwa: Lina\n');
    const { lost } = migrateDeck(doc, { nazwa: 'tytul' }, ['efekt']);
    expect(lost).toEqual({ efekt: { a: 'Tnij.' } });
    expect(doc.toString()).toBe('# talia\ncards:\n  - id: a # pierwsza\n    tytul: Nożyce\n  - id: b\n    tytul: Lina\n');
  });
});

/* ------------------------------------------------------------------ HTTP */

describe('games API', () => {
  let app: ReturnType<typeof createStudioApp>;
  let cookie: string;

  beforeEach(() => {
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    app = createStudioApp({ config, workspace: ws });
  });

  const call = (path: string, init: RequestInit = {}, headers: Record<string, string> = { cookie, 'x-cf-studio': '1' }) =>
    app.request(path, { ...init, headers: { 'content-type': 'application/json', ...headers } });
  const send = (method: string, path: string, body?: unknown) => call(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

  it('needs a session and the studio header; guards ids', async () => {
    expect((await call('/studio/api/games', {}, {})).status).toBe(401);
    expect((await call('/studio/api/games', { method: 'POST', body: JSON.stringify({ game: GAME }) }, { cookie })).status).toBe(403);
    expect((await send('POST', '/studio/api/games', { id: '../etc', game: GAME })).status).toBe(400);
    expect((await send('POST', '/studio/api/games', { id: 'Duze', game: GAME })).status).toBe(400);
    expect((await send('GET', '/studio/api/games/..%2F..%2Fetc')).status).toBe(400);
    expect((await send('GET', '/studio/api/games/brak')).status).toBe(404);
    expect((await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME })).status).toBe(201);
    expect((await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME })).status).toBe(409);
    expect((await send('GET', '/studio/api/games/bomb-busters/types/..%2Fx/cards')).status).toBe(400);
    expect((await send('GET', '/studio/api/games/bomb-busters/types/brak/cards')).status).toBe(404);
    expect((await send('PUT', '/studio/api/games/bomb-busters/types/kabel/cards/..', { values: {} })).status).toBe(404);
    expect((await send('PUT', '/studio/api/games/bomb-busters/types/kabel/cards/a%2Fb', { values: {} })).status).toBe(400);
  });

  it('lists games and designs; the studio index includes games', async () => {
    await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME });
    const list = (await (await send('GET', '/studio/api/games')).json()) as { games: { id: string; name: string; types: { id: string; cards: number }[] }[] };
    expect(list.games).toMatchObject([{ id: 'bomb-busters', name: 'Bomb Busters', types: [{ id: 'kabel', cards: 1 }, { id: 'wyposazenie', cards: 1 }] }]);
    const designs = (await (await send('GET', '/studio/api/designs')).json()) as { designs: { id: string; origin: string; zones: { name: string }[] }[] };
    expect(designs.designs.map((d) => d.id)).toContain('bb');
    expect(designs.designs.map((d) => d.id)).not.toContain('bomb-busters-kabel');
    expect(designs.designs.find((d) => d.id === 'bb')).toMatchObject({ origin: 'studio', zones: [{ name: 'band' }] });
    const index = (await (await send('GET', '/studio/files/index.json')).json()) as { files: { path: string }[] };
    expect(index.files.map((f) => f.path)).toContain('games/bomb-busters/game.yaml');
  });

  it('adds, changes, duplicates and deletes cards; comments survive', async () => {
    await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME });
    const base = '/studio/api/games/bomb-busters/types/wyposazenie/cards';
    const added = await send('POST', base, { values: { nazwa: 'Nożyce', numer: '3', efekt: 'Przetnij **kabel**.' } });
    expect(added.status).toBe(201);
    const a = (await added.json()) as { card: { id: string; values: Record<string, unknown>; missing: string[] } };
    expect(a.card).toMatchObject({ id: 'nozyce', values: { nazwa: 'Nożyce', numer: 3 }, missing: [] });

    const deckPath = 'decks/bomb-busters-wyposazenie/deck.yaml';
    writeFileSync(join(ws.root, deckPath), yamlOf(deckPath).replace('  - id: nozyce', '  # Moja ulubiona\n  - id: nozyce'));

    const changed = await send('PUT', `${base}/nozyce`, { values: { efekt: null, numer: 4 }, id: 'nozyce-2' });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { card: { id: string; values: Record<string, unknown> } }).card).toMatchObject({ id: 'nozyce-2', values: { nazwa: 'Nożyce', numer: 4 } });
    expect(yamlOf(deckPath)).toContain('# Moja ulubiona');
    expect(yamlOf(deckPath)).not.toContain('efekt');

    const wrong = await send('PUT', `${base}/nozyce-2`, { values: { numer: 'dużo', kolor: 'x' } });
    expect(wrong.status).toBe(422);
    const body = (await wrong.json()) as { error: string; details: string[] };
    expect(body.details.join('\n')).toMatch(/musi być liczbą/);
    expect(body.details.join('\n')).toMatch(/nieznane pole „kolor”/);

    const dup = (await (await send('POST', `${base}/nozyce-2/duplicate`)).json()) as { card: { id: string } };
    expect(dup.card.id).toBe('nozyce-2-kopia');
    const view = (await (await send('GET', base)).json()) as { cards: { id: string }[]; deckProblems: string[]; choices: Record<string, unknown> };
    expect(view.cards.map((c) => c.id)).toEqual(['wyposazenie-1', 'nozyce-2', 'nozyce-2-kopia']);
    expect(view.deckProblems).toEqual([]);

    // A Kabel: the id comes from the number and the colour.
    const kabel = (await (await send('POST', '/studio/api/games/bomb-busters/types/kabel/cards', { values: { numer: 5, kolor: 'czerwony' } })).json()) as { card: { id: string } };
    expect(kabel.card.id).toBe('kabel-5-czerwony');
    const kv = (await (await send('GET', '/studio/api/games/bomb-busters/types/kabel/cards')).json()) as { choices: Record<string, { key: string; color?: string }[]> };
    expect(kv.choices.kolor!.map((c) => c.key)).toEqual(['niebieski', 'zolty', 'czerwony']);

    for (const id of ['wyposazenie-1', 'nozyce-2', 'nozyce-2-kopia']) expect((await send('DELETE', `${base}/${id}`)).status).toBe(200);
    // The last card takes the deck file with it; the type stays.
    expect(existsSync(join(ws.root, deckPath))).toBe(false);
    expect(((await (await send('GET', base)).json()) as { deck: string | null }).deck).toBeNull();
    expect((await ws.history()).some((h) => h.path === deckPath && h.action === 'delete')).toBe(true);

    const links = (await (await send('GET', '/studio/api/games/bomb-busters/types/kabel/export')).json()) as Record<string, unknown>;
    expect(links).toMatchObject({
      deck: 'bomb-busters-kabel',
      exists: true,
      studio: '/studio/#/game/bomb-busters/element/kabel',
      gallery: '/studio/#/game/bomb-busters/gallery',
      export: '/studio/#/game/bomb-busters/export',
    });
  });

  it('a field rename never loses card content', async () => {
    await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME });
    const base = '/studio/api/games/bomb-busters/types/wyposazenie/cards';
    await send('POST', base, { values: { nazwa: 'Nożyce', numer: 3, efekt: 'Przetnij kabel.' } });
    const renamed = structuredClone(GAME) as Record<string, any>;
    renamed.types[1].fields[0].id = 'tytul';
    renamed.types[1].fields[2].id = 'opis';
    // Renames: explicit for the effect, found by slot for the name.
    const res = await send('PUT', '/studio/api/games/bomb-busters', { game: renamed, renames: { wyposazenie: { efekt: 'opis' } } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { renamed: unknown }).renamed).toEqual({ wyposazenie: { efekt: 'opis', nazwa: 'tytul' } });
    const deck = parse(yamlOf('decks/bomb-busters-wyposazenie/deck.yaml')) as { cards: Record<string, unknown>[] };
    expect(deck.cards[1]).toEqual({ id: 'nozyce', tytul: 'Nożyce', numer: 3, opis: 'Przetnij kabel.' });
    expect(parse(yamlOf('templates/bomb-busters-wyposazenie-podstawowy/template.yaml')).layers.find((l: { id: string }) => l.id === 'rules').field).toBe('opis');

    // Removing a field with values is refused until confirmed; then the values are kept in _removed.yaml.
    const removed = structuredClone(renamed);
    removed.types[1].fields.splice(2, 1);
    const refused = await send('PUT', '/studio/api/games/bomb-busters', { game: removed });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { details: string[] }).details).toEqual(['Wyposażenie: pole „opis” ma wartości w 1 karcie (nozyce)']);
    expect(parse(yamlOf('decks/bomb-busters-wyposazenie/deck.yaml')).cards[1].opis).toBe('Przetnij kabel.');
    const ok = await send('PUT', '/studio/api/games/bomb-busters', { game: removed, confirmRemove: true });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { removed: unknown }).removed).toEqual({ wyposazenie: { opis: ['nozyce'] } });
    expect(parse(yamlOf('decks/bomb-busters-wyposazenie/deck.yaml')).cards[1].opis).toBeUndefined();
    expect(parse(yamlOf('decks/bomb-busters-wyposazenie/_removed.yaml')).removed[0].fields).toEqual({ opis: { nozyce: 'Przetnij kabel.' } });
  });

  it('keeps comments of game.yaml on save and deletes the game with undo', async () => {
    await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME });
    writeFileSync(join(ws.root, 'games/bomb-busters/game.yaml'), `# Moja gra\n${yamlOf('games/bomb-busters/game.yaml')}`.replace('name: Bomb Busters', 'name: Bomb Busters # tytuł'));
    const next = { ...GAME, description: 'Kooperacja.' };
    expect((await send('PUT', '/studio/api/games/bomb-busters', { game: next })).status).toBe(200);
    const text = yamlOf('games/bomb-busters/game.yaml');
    expect(text).toContain('# Moja gra');
    expect(text).toContain('name: Bomb Busters # tytuł');
    expect(text).toContain('description: Kooperacja.');
    expect(gameYaml({ name: 'A' }, 'name: B # c\n')).toBe('name: A # c\n');

    const del = await send('DELETE', '/studio/api/games/bomb-busters');
    expect(del.status).toBe(200);
    expect(existsSync(join(ws.root, 'games/bomb-busters/game.yaml'))).toBe(false);
    expect(existsSync(join(ws.root, 'templates/bomb-busters-kabel-podstawowy/template.yaml'))).toBe(false);
    expect(existsSync(join(ws.root, 'decks/bomb-busters-kabel/deck.yaml'))).toBe(false);
    // Undo brings the game back; its templates are rebuilt.
    for (let i = 0; i < 3; i++) expect((await send('POST', '/studio/api/undo')).status).toBe(200);
    expect(existsSync(join(ws.root, 'games/bomb-busters/game.yaml'))).toBe(true);
    expect(existsSync(join(ws.root, 'templates/bomb-busters-kabel-podstawowy/template.yaml'))).toBe(true);
  });

  it('publishes a game with its decks and designs, in every style; refuses a private game', async () => {
    writeDesign('bb-anime', ANIME);
    await send('POST', '/studio/api/games', { id: 'bomb-busters', game: GAME });
    const refused = await send('POST', '/studio/api/games/bomb-busters/publish');
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/prywatna/);
    expect(existsSync(join(dir, 'published/decks'))).toBe(false);

    await send('POST', '/studio/api/games', { id: 'wlasna', game: { ...GAME, name: 'Własna gra', private: false } });
    const res = await send('POST', '/studio/api/games/wlasna/publish');
    expect(res.status).toBe(200);
    const out = (await res.json()) as { decks: string[]; templates: string[]; files: string[] };
    expect(out.decks).toEqual(['wlasna-kabel', 'wlasna-wyposazenie']);
    expect(out.templates).toEqual(['bb', 'wlasna-kabel-podstawowy', 'wlasna-wyposazenie-podstawowy']);
    expect(out.files).toContain('games/wlasna/game.yaml');
    expect(out.files).toContain('templates/bb/frame.svg');
    expect(out.files.some((f) => /reference/.test(f))).toBe(false);
    expect(readFileSync(join(dir, 'published/templates/bb/template.yaml'), 'utf8')).not.toMatch(/^reference:/m);

    // Every style is published: both looks, each style's derived template, a deck with the styles block.
    await send('POST', '/studio/api/games', { id: 'style', game: { ...styledGame(), name: 'Gra w stylach' } });
    const styled = (await (await send('POST', '/studio/api/games/style/publish')).json()) as { decks: string[]; templates: string[] };
    expect(styled.templates).toEqual(['bb', 'bb-anime', 'style-kabel-anime', 'style-kabel-podstawowy', 'style-wyposazenie-anime', 'style-wyposazenie-podstawowy']);
    expect(parse(readFileSync(join(dir, 'published/decks/style-kabel/deck.yaml'), 'utf8')).styles).toEqual({
      podstawowy: { template: 'style-kabel-podstawowy', label: 'Podstawowy' },
      anime: { template: 'style-kabel-anime', label: 'Anime' },
    });

    // A traced design stays private.
    writeFileSync(join(ws.root, 'templates/bb/template.yaml'), DESIGN.replace('src: frame.svg', 'src: reference.svg'));
    const traced = await send('POST', '/studio/api/games/wlasna/publish');
    expect(traced.status).toBe(409);
    expect(((await traced.json()) as { error: string }).error).toMatch(/odrysowany/);
  });
});

/* ------------------------------------------------------------------ sets */

describe('game sets (base game, expansions, workshop)', () => {
  it('shows only the last selected variant of a base card, without losing unrelated expansion cards', () => {
    const element = { id: 'missions', set: 'base' } as const;
    const game = { expansions: {
      first: { label: 'First', variants: [{ element: 'missions', base: 'original', card: 'card-a' }] },
      second: { label: 'Second', variants: [{ element: 'missions', base: 'original', card: 'card-b' }] },
    } };
    const cards = [
      { id: 'original' }, { id: 'card-a', set: 'expansion:first' },
      { id: 'card-b', set: 'expansion:second' }, { id: 'bonus', set: 'expansion:first' },
    ];
    const shown = (...sets: string[]) => selectedCards(game, element, cards, new Set(sets)).map(({ id }) => id);
    expect(shown('base')).toEqual(['original']);
    expect(shown('base', 'expansion:first')).toEqual(['card-a', 'bonus']);
    expect(shown('base', 'expansion:second', 'expansion:first')).toEqual(['card-b', 'bonus']);
  });

  it('parses expansions and type sets; old files default to the base game', () => {
    const old = parseGame(GAME);
    expect(old.ok && old.game.expansions).toEqual({});
    expect(old.ok && old.game.types.map((t) => t.set)).toEqual(['base', 'base']);
    const r = parseGame({ ...GAME, expansions: { zima: { label: 'Zima' }, lato: {} }, types: [{ ...GAME.types[0], set: 'expansion:zima' }, { ...GAME.types[1], set: 'draft' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.game.expansions).toEqual({ zima: { label: 'Zima' }, lato: { label: 'lato' } });
    expect(r.game.types.map((t) => t.set)).toEqual(['expansion:zima', 'draft']);
    expect(isGameSet(r.game, 'expansion:lato')).toBe(true);
    expect(isGameSet(r.game, 'expansion:wiosna')).toBe(false);
    expect(isGameSet(r.game, 'dodatek')).toBe(false);
    expect(cardSet(r.game.types[0]!, {})).toBe('expansion:zima');
    expect(cardSet(r.game.types[0]!, { set: 'draft' })).toBe('draft');
  });

  it('reports set problems in Polish', () => {
    const unknown = parseGame({ ...GAME, types: [{ ...GAME.types[0], set: 'expansion:zima' }] });
    expect(!unknown.ok && unknown.problems.join('\n')).toMatch(/types\.0\.set: gra nie ma dodatku „zima”/);
    const bad = parseGame({ ...GAME, types: [{ ...GAME.types[0], set: 'dodatek' }] });
    expect(!bad.ok && bad.problems.join('\n')).toMatch(/types\.0\.set: zestaw: base/);
    const id = parseGame({ ...GAME, expansions: { Zima: {} } });
    expect(!id.ok && id.problems.join('\n')).toMatch(/expansions\.Zima/);
  });

  it('checks a card set against the game', () => {
    const r = parseGame({ ...GAME, expansions: { zima: {} } });
    if (!r.ok) throw new Error(r.problems.join('\n'));
    const kabel = r.game.types[0]!;
    expect(checkTypeCard(r.game, kabel, { numer: 1, kolor: 'zolty', set: 'expansion:zima' })).toMatchObject({ card: { set: 'expansion:zima' }, problems: [] });
    expect(checkTypeCard(r.game, kabel, { numer: 1, kolor: 'zolty', set: 'expansion:lato' }).problems.join()).toMatch(/zestaw karty: nie ma zestawu „expansion:lato”/);
    expect(checkTypeCard(r.game, kabel, { numer: 1, kolor: 'zolty', set: null }).card).not.toHaveProperty('set');
  });

  it('takes the workshop out of published deck.yaml and game.yaml, comments kept', () => {
    const deck = ['# Talia', 'name: T', 'template: x', 'cards:', '  - id: a # gotowa', '    n: 1', '  - id: b', '    set: draft', '  - id: c', '    set: expansion:zima', ''].join('\n');
    const ids = (text: string) => (parse(text) as { cards: { id: string }[] }).cards.map((c) => c.id);
    const base = deckWithoutDrafts(deck, { set: 'base' });
    expect(base).toMatchObject({ kept: 2, dropped: 1 });
    expect(base.text).toContain('# gotowa');
    expect(ids(base.text)).toEqual(['a', 'c']);
    // A workshop element: only the cards moved out of the workshop are kept.
    expect(ids(deckWithoutDrafts(deck, { set: 'draft' }).text)).toEqual(['c']);
    expect(deckWithoutDrafts(deck.replace(/ {4}set: [^\n]+\n/g, ''), { set: 'draft' })).toMatchObject({ kept: 0, dropped: 3 });
    expect(deckWithoutDrafts(deck.replace('    set: draft\n', ''), { set: 'base' })).toMatchObject({ kept: 3, dropped: 0 });
    // A broken deck is refused, never skipped quietly (its published copy would disappear).
    expect(() => deckWithoutDrafts('cards: [\n  - id: a\n', { set: 'base' }, 'decks/x/deck.yaml')).toThrow(/decks\/x\/deck\.yaml nie jest poprawnym YAML-em/);

    const game = gameYaml({ ...GAME, types: [GAME.types[0], { ...GAME.types[1], set: 'draft' }] });
    const out = gameWithoutDrafts(`# Moja gra\n${game}`);
    expect(out).toContain('# Moja gra');
    expect((parse(out) as { types: { id: string }[] }).types.map((t) => t.id)).toEqual(['kabel']);
    const kept = game.replace('set: draft', 'set: base');
    expect(gameWithoutDrafts(kept)).toBe(kept);
  });

  describe('through the API', () => {
    let app: ReturnType<typeof createStudioApp>;
    let cookie: string;
    beforeEach(() => {
      cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
      app = createStudioApp({ config, workspace: ws });
    });
    const send = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', cookie, 'x-cf-studio': '1' } });
    const SETS_GAME = { ...GAME, name: 'Zestawy', private: false, expansions: { zima: { label: 'Zima' } } };
    const deckCards = (type: string) => (parse(yamlOf(`decks/zestawy-${type}/deck.yaml`)) as { cards: Record<string, unknown>[] }).cards;
    type Status = { id: string; set: string; counts: Record<string, number> };

    it('cards keep their own set in deck.yaml; a set equal to the type is not written; counts per set', async () => {
      expect((await send('POST', '/studio/api/games', { id: 'zestawy', game: SETS_GAME })).status).toBe(201);
      const cards = '/studio/api/games/zestawy/types/wyposazenie/cards';
      const draft = (await (await send('POST', cards, { values: { nazwa: 'Szkic', numer: 1 }, set: 'draft' })).json()) as { card: { id: string; set: string } };
      expect(draft.card).toMatchObject({ id: 'szkic', set: 'draft' });
      const same = (await (await send('POST', cards, { values: { nazwa: 'Zwykła', numer: 2 }, set: 'base' })).json()) as { card: { set: string } };
      expect(same.card.set).toBe('base');
      expect((await send('POST', cards, { values: { nazwa: 'Zła', numer: 3 }, set: 'expansion:lato' })).status).toBe(422);
      expect(deckCards('wyposazenie').map((c) => [c.id, c.set])).toEqual([
        ['wyposazenie-1', undefined],
        ['szkic', 'draft'],
        ['zwykla', undefined],
      ]);
      // Moving a card: into an expansion, then back to its element's set (the key goes away).
      expect((await send('PUT', `${cards}/zwykla`, { set: 'expansion:zima' })).status).toBe(200);
      expect(deckCards('wyposazenie').find((c) => c.id === 'zwykla')!.set).toBe('expansion:zima');
      const view = (await (await send('GET', '/studio/api/games/zestawy')).json()) as { types: Status[] };
      expect(view.types.find((t) => t.id === 'wyposazenie')).toMatchObject({ set: 'base', counts: { base: 1, draft: 1, 'expansion:zima': 1 } });
      expect((await send('PUT', `${cards}/zwykla`, { set: null })).status).toBe(200);
      expect(deckCards('wyposazenie').find((c) => c.id === 'zwykla')).not.toHaveProperty('set');
      const list = (await (await send('GET', '/studio/api/games')).json()) as { games: { expansions: Record<string, string>; types: Status[] }[] };
      expect(list.games[0]!.expansions).toEqual({ zima: 'Zima' });
      expect(list.games[0]!.types.find((t) => t.id === 'wyposazenie')!.counts).toEqual({ base: 2, draft: 1 });

      // Moving the element writes its set into game.yaml; its own cards follow, overrides stay.
      const raw = parse(yamlOf('games/zestawy/game.yaml')) as { types: Record<string, unknown>[] };
      raw.types[1]!.set = 'expansion:zima';
      expect((await send('PUT', '/studio/api/games/zestawy', { game: raw })).status).toBe(200);
      expect(yamlOf('games/zestawy/game.yaml')).toMatch(/set: expansion:zima/);
      const moved = (await (await send('GET', '/studio/api/games/zestawy')).json()) as { types: Status[] };
      expect(moved.types.find((t) => t.id === 'wyposazenie')).toMatchObject({ set: 'expansion:zima', counts: { 'expansion:zima': 2, draft: 1 } });
    });

    it('publishes the base game and expansions, never the workshop', async () => {
      const game = { ...SETS_GAME, types: [{ ...GAME.types[0], set: 'draft' }, { ...GAME.types[1], set: 'expansion:zima' }] };
      expect((await send('POST', '/studio/api/games', { id: 'zestawy', game })).status).toBe(201);
      const cards = '/studio/api/games/zestawy/types/wyposazenie/cards';
      // A workshop card may be incomplete (no number): it does not block publishing.
      expect((await send('POST', cards, { values: { nazwa: 'Szkic' }, set: 'draft' })).status).toBe(201);
      const res = await send('POST', '/studio/api/games/zestawy/publish');
      expect(res.status).toBe(200);
      const out = (await res.json()) as { decks: string[]; files: string[]; drafts: { types: string[]; cards: number } };
      expect(out.decks).toEqual(['zestawy-wyposazenie']);
      expect(out.drafts).toEqual({ types: ['kabel'], cards: 1 });
      expect(out.files.some((f) => f.startsWith('decks/zestawy-kabel/'))).toBe(false);
      expect(out.files.some((f) => f.startsWith('templates/zestawy-kabel-'))).toBe(false);
      const published = parse(readFileSync(join(dir, 'published/decks/zestawy-wyposazenie/deck.yaml'), 'utf8')) as { cards: { id: string }[] };
      expect(published.cards.map((c) => c.id)).toEqual(['wyposazenie-1']);
      expect(yamlOf('decks/zestawy-wyposazenie/deck.yaml')).toMatch(/szkic/);
      const pubGame = parse(readFileSync(join(dir, 'published/games/zestawy/game.yaml'), 'utf8')) as { types: { id: string }[]; expansions: unknown };
      expect(pubGame.types.map((t) => t.id)).toEqual(['wyposazenie']);
      expect(pubGame.expansions).toEqual({ zima: { label: 'Zima' } });

      // Everything in the workshop: nothing to publish.
      const raw = parse(yamlOf('games/zestawy/game.yaml')) as { types: Record<string, unknown>[] };
      raw.types[1]!.set = 'draft';
      expect((await send('PUT', '/studio/api/games/zestawy', { game: raw })).status).toBe(200);
      const none = await send('POST', '/studio/api/games/zestawy/publish');
      expect(none.status).toBe(422);
      expect(((await none.json()) as { error: string }).error).toMatch(/pracowni/);
    });
  });
});

/* ------------------------------------------------------------------ assistant */

describe('assistant in games (fake provider)', () => {
  let app: ReturnType<typeof createStudioApp>;
  let cookie: string;

  beforeEach(() => {
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    writeFileSync(
      join(config.studioDir, 'pipeline.yaml'),
      stringify({
        router: { provider: 'fake', model: 'fake-router', effort: 'low', fallback: null },
        intents: {
          'add-cards': { stages: [{ stage: 'deck-edit', provider: 'fake', model: 'fake-model' }] },
          'game-setup': { stages: [{ stage: 'game-setup', provider: 'fake', model: 'fake-model', effort: 'high' }] },
        },
        jobs: { previews: false },
      }),
    );
    app = createStudioApp({ config, workspace: ws, plugins: [pipelinePlugin({ env: {}, tmpRoot: join(dir, 'tmp') })] });
  });

  const call = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', 'content-type': 'application/json' } });
  const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  async function planAndRun(prompt: string, context: Record<string, string> = {}): Promise<{ plan: Plan; job: JobInfo }> {
    const plan = (await (await post('/studio/api/assistant/plan', { prompt, context })).json()) as Plan;
    const started = (await (await post('/studio/api/assistant/run', { plan: plan.id })).json()) as JobInfo;
    await (await call(`/studio/api/assistant/jobs/${started.id}/events`)).text();
    return { plan, job: (await (await call(`/studio/api/assistant/jobs/${started.id}`)).json()) as JobInfo };
  }

  it('game-setup drafts a game for „Zachowaj”', async () => {
    const { plan, job } = await planAndRun('gra Bomb Busters ma karty kabli 1-12 w trzech kolorach i karty wyposażenia z nazwą, numerem i efektem');
    expect(plan).toMatchObject({ intent: 'game-setup', params: { name: 'Bomb Busters' }, stages: [{ stage: 'game-setup', effort: 'high' }] });
    expect(job.status).toBe('done');
    expect(job.result!.files.map((f) => f.path)).toEqual(['games/bomb-busters/game.yaml']);
    expect(existsSync(join(ws.root, 'games/bomb-busters/game.yaml'))).toBe(false);
    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(200);
    const game = (parseGame(parse(yamlOf('games/bomb-busters/game.yaml'))) as { game: GameDef }).game;
    expect(game.name).toBe('Bomb Busters');
    expect(Object.keys(game.variables.kolor!.values)).toEqual(['niebieski', 'zolty', 'czerwony']);
    expect(game.types.map((t) => [t.id, t.fields.map((f) => `${f.id}:${f.kind}`)])).toEqual([
      ['kabli', ['numer:number', 'kolor:choice']],
      ['wyposazenia', ['nazwa:text', 'numer:number', 'efekt:richtext']],
    ]);
    expect(game.types[0]!.fields[0]!.range).toEqual([1, 12]);
    // Without a design the types wait for one; the game is listed.
    const view = await games().get('bomb-busters');
    expect(view.types[0]!.problems).toEqual(['typ nie ma jeszcze wyglądu (design)']);
  });

  it('add-cards in a card type works on the type deck, creating it when empty', async () => {
    await games().create({ id: 'bomb-busters', game: GAME });
    rmSync(join(ws.root, 'decks/bomb-busters-wyposazenie'), { recursive: true });
    const { plan, job } = await planAndRun('dodaj 2 karty wyposażenia', { view: 'game', game: 'bomb-busters' });
    expect(plan).toMatchObject({ intent: 'add-cards', target: { deck: 'bomb-busters-wyposazenie', game: 'bomb-busters', type: 'wyposazenie' } });
    expect(job.status).toBe('done');
    expect(job.result!.files[0]).toMatchObject({ path: 'decks/bomb-busters-wyposazenie/deck.yaml', action: 'create' });
    expect((await post(`/studio/api/assistant/jobs/${job.id}/accept`)).status).toBe(200);
    const deck = parse(yamlOf('decks/bomb-busters-wyposazenie/deck.yaml')) as { styles: Record<string, { template: string }>; cards: Record<string, unknown>[] };
    expect(deck.styles).toEqual({ podstawowy: { template: 'bomb-busters-wyposazenie-podstawowy', label: 'Podstawowy' } });
    expect(deck.cards).toHaveLength(2);
    expect(deck.cards[0]).toMatchObject({ nazwa: 'Nazwa 1', numer: 1 });
    await expect(loadDeckWithTemplate(await lib(), 'bomb-busters-wyposazenie')).resolves.toBeTruthy();
  });

  it('the router maps a type in context to its deck', () => {
    const known = { decks: [], templates: [], games: [{ id: 'bb', name: 'BB', types: [{ id: 'kabel', name: 'Kabel' }] }] };
    const req = { prompt: 'dodaj kartę', attachments: [], context: { game: 'bb', type: 'kabel' } };
    expect(parseRouterAnswer(fakeRoute(req.prompt, req.context), req, known)).toMatchObject({ intent: 'add-cards', target: { deck: 'bb-kabel', game: 'bb', type: 'kabel' } });
    expect(fakeGameSetup('gra X ma karty potworów z nazwą')).toMatchObject({ game: { name: 'X', types: [{ id: 'potworow', fields: [{ id: 'nazwa' }] }] } });
  });
});
