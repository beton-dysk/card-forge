/**
 * The game bundle (docs/studio.md, "Game bundle"; studio/server/game-bundle.ts): export of a
 * game's data without looks, its JSON Schema, import with a summary (added / changed /
 * removed) that keeps designs, the byte-identical round trip export -> import -> export,
 * one „Cofnij” for a whole import, and publishing bundle.json + schema.json without the
 * workshop. Neutral example content only.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { BUNDLE_FORMAT, bundleJson, mergeOrder, type GameBundle, type ImportSummary } from '../studio/server/game-bundle.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { importSummaryLines } from '../studio/ui/game-import.ts';

const ROOT = resolve(import.meta.dirname, '..');

const DESIGN = `name: Osada
size: { width: 63, height: 88 }
fonts:
  - { family: Source Sans 3, weight: 400 }
vars: { paper: "#efe9dd" }
styles:
  body: { font: Source Sans 3, weight: 400, size: 8, color: "#222222" }
layers:
  - { id: title, type: text, field: title, style: body, box: [5, 5, 53, 8] }
  - { id: cost, type: row, field: cost, box: [5, 15, 30, 6], when: cost }
  - { id: rules, type: richtext, field: rules, style: body, box: [5, 50, 53, 30], when: rules }
`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#999"/></svg>';

/** An original neutral game: a dictionary, effect types, an expansion, a look for one element. */
const GAME = {
  name: 'Osada testowa',
  description: 'Gra do testów pakietu.',
  styles: { podstawowy: { label: 'Podstawowy' } },
  expansions: { zima: { label: 'Zima' } },
  variables: {
    zasob: {
      label: 'Zasoby',
      values: {
        coin: { label: 'Moneta', color: '#e6b800' },
        wood: { label: 'Drewno', icon: 'wood' },
        stone: '#888888',
      },
    },
  },
  effects: {
    produce: { label: 'Produkcja', params: [{ id: 'options', label: 'Warianty', kind: 'options', variable: 'zasob' }], text: 'Produkuje {options}.' },
    points: { label: 'Punkty', params: [{ id: 'points', label: 'Punkty', kind: 'number', default: 1 }] },
  },
  types: [
    {
      id: 'budynek',
      name: 'Budynek',
      designs: { podstawowy: 'osada' },
      fields: [
        // A comment-free field list; slots are the look, never part of the bundle.
        { id: 'nazwa', label: 'Nazwa', kind: 'text', slot: 'title', required: true, grow: 'x' },
        { id: 'cost', label: 'Koszt', kind: 'amounts', variable: 'zasob', slot: 'cost' },
        { id: 'effects', label: 'Efekty', kind: 'effects', slot: 'rules' },
      ],
    },
    {
      id: 'postac',
      name: 'Postać',
      kind: 'tokens',
      set: 'expansion:zima',
      fields: [
        { id: 'imie', label: 'Imię', kind: 'text', required: true },
        { id: 'sila', label: 'Siła', kind: 'number', range: [1, 6] },
      ],
    },
    {
      id: 'szkic',
      name: 'Szkic',
      set: 'draft',
      fields: [{ id: 'tekst', label: 'Tekst', kind: 'text' }],
    },
  ],
};

let dir: string;
let ws: Workspace;
let config: StudioConfig;
let app: ReturnType<typeof createStudioApp>;
let cookie: string;

function setup(name: string): void {
  dir = mkdtempSync(join(tmpdir(), `cf-bundle-${name}-`));
  mkdirSync(join(dir, 'published'));
  config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published'), STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
  app = createStudioApp({ config, workspace: ws });
}

async function writeDesign(): Promise<void> {
  await ws.init();
  const d = join(ws.root, 'templates', 'osada');
  mkdirSync(join(d, 'icons'), { recursive: true });
  writeFileSync(join(d, 'template.yaml'), DESIGN);
  for (const icon of ['coin', 'wood', 'stone']) writeFileSync(join(d, `icons/${icon}.svg`), SVG);
}

beforeEach(async () => {
  setup('a');
  await writeDesign();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', cookie, 'x-cf-studio': '1' } });
const text = async (path: string) => {
  const res = await send('GET', path);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.text();
};
const yamlOf = (path: string) => readFileSync(join(ws.root, path), 'utf8');

/** The game with cards in every set: base, the expansion and the workshop. */
async function createGame(): Promise<void> {
  expect((await send('POST', '/studio/api/games', { id: 'osada', game: GAME })).status).toBe(201);
  const budynek = '/studio/api/games/osada/types/budynek/cards';
  // The sample card of the element with a look is replaced by real ones.
  expect((await send('DELETE', `${budynek}/budynek-1`)).status).toBe(200);
  for (const values of [
    { nazwa: 'Tartak', cost: { coin: 1, wood: 2 }, effects: [{ type: 'produce', options: [{ stone: 1 }, { wood: 1 }] }] },
    { nazwa: 'Kamieniołom', cost: { coin: 2 } },
    { nazwa: 'Pomnik', effects: [{ type: 'points', points: 3 }] },
  ]) {
    expect((await send('POST', budynek, { values })).status).toBe(201);
  }
  expect((await send('POST', budynek, { values: { nazwa: 'Chata zimowa', cost: { wood: 1 } }, set: 'expansion:zima' })).status).toBe(201);
  expect((await send('POST', budynek, { values: { nazwa: 'Pomysł' }, set: 'draft', count: 2 })).status).toBe(201);
  // A card's look (vars) is kept by an import.
  expect((await send('PUT', `${budynek}/pomnik`, { values: { vars: { paper: '#ffffff' } } })).status).toBe(200);
  expect(yamlOf('decks/osada-budynek/deck.yaml')).toMatch(/paper/);
}

describe('game bundle export', () => {
  it('carries the data of every set without looks, in a stable form', async () => {
    await createGame();
    const bundle = JSON.parse(await text('/studio/api/games/osada/bundle')) as GameBundle;
    expect(bundle).toMatchObject({ format: BUNDLE_FORMAT, id: 'osada', sets: ['base', 'expansion:zima', 'draft'] });
    expect(Object.keys(bundle)).toEqual(['format', 'id', 'sets', 'game', 'elements']);
    expect(Object.keys(bundle.game)).toEqual(['name', 'description', 'variables', 'effects', 'styles', 'expansions']);
    // The colour shorthand is written out; styles and expansions carry their labels.
    expect(bundle.game.variables.zasob!.values.stone).toEqual({ color: '#888888' });
    expect(bundle.game.styles).toEqual({ podstawowy: { label: 'Podstawowy' } });
    expect(bundle.elements.map((e) => [e.id, e.kind, e.set])).toEqual([
      ['budynek', 'cards', 'base'],
      ['postac', 'tokens', 'expansion:zima'],
      ['szkic', 'cards', 'draft'],
    ]);
    const budynek = bundle.elements[0]!;
    expect(budynek.fields[0]).toEqual({ id: 'nazwa', label: 'Nazwa', kind: 'text', required: true });
    expect(JSON.stringify(bundle)).not.toMatch(/"(slot|designs|grow|colorBy|vars|osada-budynek)"/);
    expect(budynek.cards.map((c) => [c.id, c.count, c.set])).toEqual([
      ['tartak', 1, undefined],
      ['kamieniolom', 1, undefined],
      ['pomnik', 1, undefined],
      ['chata-zimowa', 1, 'expansion:zima'],
      ['pomysl', 2, 'draft'],
    ]);
    expect(budynek.cards[0]!.values).toEqual({ nazwa: 'Tartak', cost: { coin: 1, wood: 2 }, effects: [{ type: 'produce', options: [{ stone: 1 }, { wood: 1 }] }] });
    // The postać element has no deck yet: no cards.
    expect(bundle.elements[1]!.cards).toEqual([]);
  });

  it('filters by sets like the gallery; the workshop is a draft as a whole', async () => {
    await createGame();
    const base = JSON.parse(await text('/studio/api/games/osada/bundle?sets=base')) as GameBundle;
    expect(base.sets).toEqual(['base']);
    expect(base.elements.map((e) => e.id)).toEqual(['budynek']);
    expect(base.elements[0]!.cards.map((c) => c.id)).toEqual(['tartak', 'kamieniolom', 'pomnik']);
    const winter = JSON.parse(await text('/studio/api/games/osada/bundle?sets=expansion:zima,base')) as GameBundle;
    expect(winter.sets).toEqual(['base', 'expansion:zima']);
    expect(winter.elements.map((e) => e.id)).toEqual(['budynek', 'postac']);
    const bad = await send('GET', '/studio/api/games/osada/bundle?sets=expansion:lato');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/Nieznany zestaw: expansion:lato/);
    expect((await send('GET', '/studio/api/games/brak/bundle')).status).toBe(404);
  });

  it('generates a JSON Schema (draft 2020-12) from the fields, dictionaries and effect types', async () => {
    await createGame();
    const schema = JSON.parse(await text('/studio/api/games/osada/schema')) as Record<string, any>;
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.properties.format).toEqual({ const: BUNDLE_FORMAT });
    expect(schema.$defs.set).toEqual({ enum: ['base', 'expansion:zima', 'draft'] });
    expect(schema.$defs['variable-zasob']).toEqual({ title: 'Zasoby', enum: ['coin', 'wood', 'stone'] });
    expect(schema.$defs['amounts-zasob'].propertyNames).toEqual({ $ref: '#/$defs/variable-zasob' });
    expect(schema.$defs['effect-produce']).toMatchObject({
      properties: { type: { const: 'produce' }, options: { type: 'array', items: { $ref: '#/$defs/amounts-zasob' } } },
      required: ['type', 'options'],
      additionalProperties: false,
    });
    expect(schema.$defs['effect-points']).toMatchObject({ properties: { points: { type: 'number', default: 1 } }, required: ['type'] });
    expect(schema.$defs['values-budynek']).toMatchObject({
      properties: { nazwa: { type: ['string', 'number'] }, cost: { $ref: '#/$defs/amounts-zasob' }, effects: { type: 'array', items: { $ref: '#/$defs/effect' } } },
      required: ['nazwa'],
      additionalProperties: false,
    });
    expect(schema.$defs['values-postac'].properties.sila).toMatchObject({ type: 'number', minimum: 1, maximum: 6 });
    expect(schema.properties.elements.items.oneOf).toHaveLength(3);
    // Every $ref points at a definition.
    for (const ref of JSON.stringify(schema).matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g)) expect(schema.$defs).toHaveProperty([ref[1]!]);
    const released = JSON.parse(await text('/studio/api/games/osada/schema?sets=base,expansion:zima')) as Record<string, any>;
    expect(released.$defs.set.enum).toEqual(['base', 'expansion:zima']);
    expect(released.$defs).not.toHaveProperty('element-szkic');
  });
});

describe('game bundle import', () => {
  const importBundle = async (bundle: unknown, apply = false, id?: string) => {
    const res = await send('POST', '/studio/api/games/import', { bundle, apply, ...(id ? { id } : {}) });
    return { status: res.status, body: (await res.json()) as { summary: ImportSummary; applied: boolean; error?: string; details?: string[] } };
  };

  it('export -> import -> export is byte-identical, into a new studio and into the same game', async () => {
    await createGame();
    const first = await text('/studio/api/games/osada/bundle');

    // The same game: nothing changes, nothing is written.
    const history = (await ws.history()).length;
    const same = await importBundle(JSON.parse(first), true);
    expect(same.status).toBe(200);
    expect(same.body.summary).toMatchObject({ exists: true, game: [], totals: { elements: { added: 0, changed: 0, removed: 0, unchanged: 3 }, cards: { added: 0, changed: 0, removed: 0, unchanged: 5 } } });
    expect((await ws.history()).length).toBe(history);
    expect(await text('/studio/api/games/osada/bundle')).toBe(first);

    // A fresh studio: the game is created, elements land without a look, cards wait in their decks.
    rmSync(dir, { recursive: true, force: true });
    setup('b');
    await ws.init();
    const created = await importBundle(JSON.parse(first), true);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.summary).toMatchObject({ exists: false, totals: { elements: { added: 3 }, cards: { added: 5 } } });
    expect(created.body.summary.warnings).toContainEqual(expect.stringMatching(/Budynek \(budynek\): element nie ma jeszcze wyglądu/));
    expect(await text('/studio/api/games/osada/bundle')).toBe(first);
    expect(yamlOf('decks/osada-budynek/deck.yaml')).toMatch(/nie ma jeszcze wyglądu/);
    const view = (await (await send('GET', '/studio/api/games/osada')).json()) as { types: { id: string; designs: object; cards: number }[] };
    expect(view.types.map((t) => [t.id, t.designs, t.cards])).toEqual([
      ['budynek', {}, 5],
      ['postac', {}, 0],
      ['szkic', {}, 0],
    ]);
    // Once the element gets a look, its deck gets its styles and loads.
    await writeDesign();
    const raw = parse(yamlOf('games/osada/game.yaml')) as Record<string, any>;
    raw.types[0].designs = { podstawowy: 'osada' };
    raw.types[0].fields = raw.types[0].fields.map((f: Record<string, unknown>) => ({ ...f, slot: { nazwa: 'title', cost: 'cost', effects: 'rules' }[f.id as string] }));
    expect((await send('PUT', '/studio/api/games/osada', { game: raw })).status).toBe(200);
    expect(parse(yamlOf('decks/osada-budynek/deck.yaml'))).toMatchObject({ styles: { podstawowy: { template: 'osada-budynek-podstawowy' } }, defaultStyle: 'podstawowy' });
    const cards = (await (await send('GET', '/studio/api/games/osada/types/budynek/cards')).json()) as { cards: unknown[]; deckProblems: string[] };
    expect(cards.cards).toHaveLength(5);
    expect(cards.deckProblems).toEqual([]);
    expect(await text('/studio/api/games/osada/bundle')).toBe(first);
  });

  it('shows what an import changes in an existing game and keeps designs, slots and card looks', async () => {
    await createGame();
    const before = yamlOf('games/osada/game.yaml');
    const bundle = JSON.parse(await text('/studio/api/games/osada/bundle')) as GameBundle;
    const budynek = bundle.elements[0]!;
    budynek.fields[0]!.label = 'Nazwa budynku';
    budynek.cards[0]!.values.cost = { coin: 3 };
    budynek.cards[2]!.count = 2;
    budynek.cards.splice(1, 1); // kamieniolom removed
    budynek.cards.splice(2, 0, { id: 'studnia', count: 1, values: { nazwa: 'Studnia' } });
    bundle.elements.splice(2, 1); // szkic removed
    bundle.elements.push({ id: 'zdarzenie', name: 'Zdarzenie', kind: 'cards', set: 'expansion:zima', fields: [{ id: 'opis', label: 'Opis', kind: 'richtext', required: false }], cards: [{ id: 'burza', count: 1, values: { opis: 'Burza **śnieżna**.' } }] });
    bundle.game.variables.zasob!.values.ore = { label: 'Ruda' };

    const preview = await importBundle(bundle);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.applied).toBe(false);
    // Nothing is written before the confirmation.
    expect(yamlOf('games/osada/game.yaml')).toBe(before);
    const s = preview.body.summary;
    expect(s).toMatchObject({ id: 'osada', exists: true, game: ['słowniki'] });
    expect(s.elements.map((e) => [e.id, e.status])).toEqual([
      ['budynek', 'changed'],
      ['postac', 'unchanged'],
      ['zdarzenie', 'added'],
      ['szkic', 'removed'],
    ]);
    expect(s.elements[0]!.cards).toEqual({ added: ['studnia'], changed: ['tartak', 'pomnik'], removed: ['kamieniolom'], unchanged: 2 });
    expect(s.totals.cards).toEqual({ added: 2, changed: 2, removed: 1, unchanged: 2 });
    expect(importSummaryLines(s).join('\n')).toMatch(/Elementy: 1 nowy, 1 zmieniony, 1 usunięty, 1 bez zmian/);

    const applied = await importBundle(bundle, true);
    expect(applied.status).toBe(200);
    expect(applied.body.applied).toBe(true);
    // Designs, slots and growth stay; the label changes; the new element has no look.
    const game = parse(yamlOf('games/osada/game.yaml')) as Record<string, any>;
    expect(game.types.map((t: { id: string }) => t.id)).toEqual(['budynek', 'postac', 'zdarzenie']);
    // (The legacy `slot` of each field is a binding of the style since the game was created.)
    expect(game.types[0].designs).toEqual({ podstawowy: { design: 'osada', bind: { title: 'nazwa', cost: 'cost', rules: 'effects' } } });
    expect(game.types[0].fields[0]).toEqual({ id: 'nazwa', label: 'Nazwa budynku', kind: 'text', required: true, grow: 'x' });
    expect(game.types[2]).not.toHaveProperty('designs');
    expect(existsSync(join(ws.root, 'decks/osada-szkic'))).toBe(false);
    // The card's own look stays; the deck still loads in its style.
    const deck = parse(yamlOf('decks/osada-budynek/deck.yaml')) as { styles: object; cards: Record<string, unknown>[] };
    expect(deck.styles).toHaveProperty('podstawowy');
    expect(deck.cards.map((c) => c.id)).toEqual(['tartak', 'pomnik', 'studnia', 'chata-zimowa', 'pomysl']);
    expect(deck.cards[1]).toMatchObject({ id: 'pomnik', vars: { paper: '#ffffff' }, count: 2 });
    const cards = (await (await send('GET', '/studio/api/games/osada/types/budynek/cards')).json()) as { deckProblems: string[] };
    expect(cards.deckProblems).toEqual([]);
    // The export is the imported bundle, byte for byte.
    expect(await text('/studio/api/games/osada/bundle')).toBe(bundleJson(bundle));

    // One „Cofnij” undoes the whole import.
    const undo = await send('POST', '/studio/api/undo');
    expect(undo.status).toBe(200);
    expect(((await undo.json()) as { undone: { paths: string[] } }).undone.paths.length).toBeGreaterThan(2);
    expect(yamlOf('games/osada/game.yaml')).toBe(before);
    expect(existsSync(join(ws.root, 'decks/osada-szkic/deck.yaml'))).toBe(false); // szkic never had cards
    expect(existsSync(join(ws.root, 'decks/osada-zdarzenie/deck.yaml'))).toBe(false);
    expect((parse(yamlOf('decks/osada-budynek/deck.yaml')) as { cards: { id: string }[] }).cards.map((c) => c.id)).toEqual(['tartak', 'kamieniolom', 'pomnik', 'chata-zimowa', 'pomysl']);
  });

  it('a bundle of some sets leaves the other sets alone', async () => {
    await createGame();
    const base = JSON.parse(await text('/studio/api/games/osada/bundle?sets=base')) as GameBundle;
    base.elements[0]!.cards = base.elements[0]!.cards.filter((c) => c.id !== 'pomnik');
    const r = await importBundle(base, true);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.summary.elements.map((e) => [e.id, e.status])).toEqual([
      ['budynek', 'changed'],
      ['postac', 'unchanged'],
      ['szkic', 'unchanged'],
    ]);
    const deck = parse(yamlOf('decks/osada-budynek/deck.yaml')) as { cards: { id: string; set?: string }[] };
    expect(deck.cards.map((c) => [c.id, c.set])).toEqual([
      ['tartak', undefined],
      ['kamieniolom', undefined],
      ['chata-zimowa', 'expansion:zima'],
      ['pomysl', 'draft'],
    ]);
  });

  it('refuses a wrong bundle with Polish problems', async () => {
    await createGame();
    const good = JSON.parse(await text('/studio/api/games/osada/bundle')) as GameBundle;
    const notBundle = await importBundle({ format: 'inny', id: 'x' });
    expect(notBundle.status).toBe(422);
    expect(notBundle.body.error).toMatch(/To nie jest pakiet gry card-forge/);

    const broken = structuredClone(good) as Record<string, any>;
    broken.elements[0].cards[0].values.cost = { gold: 1 };
    broken.elements[0].cards[1].values.extra = 'x';
    broken.elements[1].cards.push({ id: 'a', count: 1, values: { imie: 'A' } }, { id: 'a', count: 1, values: { imie: 'B' } });
    const dup = await importBundle(broken);
    expect(dup.status).toBe(422);
    expect(dup.body.details).toEqual([expect.stringMatching(/^elements\.1\.cards\.1\.id: karta „a” występuje dwa razy/)]);
    broken.elements[1].cards.pop();
    const values = await importBundle(broken);
    expect(values.status).toBe(422);
    expect(values.body.error).toBe('Karty w pakiecie mają niepoprawne wartości.');
    expect(values.body.details).toEqual([
      expect.stringMatching(/Budynek \(budynek\), karta „tartak”: Koszt \(cost\): nieznana wartość „gold”/),
      expect.stringMatching(/karta „kamieniolom”: nieznane pole „extra”/),
    ]);

    // A new field of an element with a look needs no slot: it is data until a style binds it.
    const field = structuredClone(good);
    field.elements[0]!.fields.push({ id: 'opis', label: 'Opis', kind: 'text', required: false });
    expect((await importBundle(field)).status).toBe(200);

    const structure = await importBundle({ format: BUNDLE_FORMAT, id: 'Zle', game: { name: 'X', private: true }, elements: {} });
    expect(structure.status).toBe(422);
    expect(structure.body.details!.join('\n')).toMatch(/^id: identyfikator/m);
    expect(structure.body.details!.join('\n')).toMatch(/elements: elementy: lista/);
    expect((await send('POST', '/studio/api/games/import', {})).status).toBe(400);
  });

  it('imports under another id', async () => {
    await createGame();
    const bundle = JSON.parse(await text('/studio/api/games/osada/bundle')) as GameBundle;
    const r = await importBundle(bundle, true, 'kopia');
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ id: 'kopia', exists: false });
    const copy = JSON.parse(await text('/studio/api/games/kopia/bundle')) as GameBundle;
    expect(copy).toEqual({ ...bundle, id: 'kopia' });
  });
});

describe('publishing a game', () => {
  it('writes bundle.json and schema.json of the base game and expansions, never the workshop', async () => {
    await createGame();
    const raw = parse(yamlOf('games/osada/game.yaml')) as Record<string, any>;
    // Publishing needs every released element to have a look.
    raw.types = raw.types.filter((t: { id: string }) => t.id !== 'postac');
    expect((await send('PUT', '/studio/api/games/osada', { game: raw })).status).toBe(200);
    const res = await send('POST', '/studio/api/games/osada/publish');
    expect(res.status, await res.clone().text()).toBe(200);
    const out = (await res.json()) as { files: string[] };
    expect(out.files).toEqual(expect.arrayContaining(['games/osada/bundle.json', 'games/osada/schema.json', 'games/osada/game.yaml']));
    const published = readFileSync(join(dir, 'published/games/osada/bundle.json'), 'utf8');
    const bundle = JSON.parse(published) as GameBundle;
    expect(bundle.sets).toEqual(['base', 'expansion:zima']);
    expect(bundle.elements.map((e) => e.id)).toEqual(['budynek']);
    expect(bundle.elements[0]!.cards.map((c) => c.id)).toEqual(['tartak', 'kamieniolom', 'pomnik', 'chata-zimowa']);
    expect(published).not.toMatch(/pomysl|szkic|"draft"/);
    // The same bytes as the studio's export of those sets.
    expect(published).toBe(await text('/studio/api/games/osada/bundle?sets=base,expansion:zima'));
    const schema = JSON.parse(readFileSync(join(dir, 'published/games/osada/schema.json'), 'utf8')) as Record<string, any>;
    expect(schema.$defs.set.enum).toEqual(['base', 'expansion:zima']);
    expect(schema.$defs).not.toHaveProperty('element-szkic');
  });
});

describe('pure helpers', () => {
  it('mergeOrder keeps the places of cards outside the bundle', () => {
    expect(mergeOrder(['a', 'b', 'c'], new Set(), ['c', 'a', 'b'])).toEqual(['c', 'a', 'b']);
    expect(mergeOrder(['a', 'X', 'b'], new Set(['X']), ['b', 'a', 'n'])).toEqual(['b', 'X', 'a', 'n']);
    expect(mergeOrder(['X', 'a', 'Y'], new Set(['X', 'Y']), [])).toEqual(['X', 'Y']);
    expect(mergeOrder(['X'], new Set(['X']), ['n'])).toEqual(['X', 'n']);
    expect(mergeOrder(['a', 'b', 'X'], new Set(['X']), ['n'])).toEqual(['n', 'X']);
  });

  it('a workspace group is undone at once', async () => {
    await ws.write('decks/x/deck.yaml', 'a');
    await ws.group(async () => {
      await ws.write('decks/x/deck.yaml', 'b');
      await ws.write('decks/y/deck.yaml', 'c');
      await ws.group(() => ws.remove('decks/x/deck.yaml'));
    });
    const undone = await ws.undo();
    expect(undone?.paths.sort()).toEqual(['decks/x/deck.yaml', 'decks/x/deck.yaml', 'decks/y/deck.yaml']);
    expect(yamlOf('decks/x/deck.yaml')).toBe('a');
    expect(existsSync(join(ws.root, 'decks/y/deck.yaml'))).toBe(false);
    expect((await ws.undo())?.paths).toEqual(['decks/x/deck.yaml']);
  });
});
