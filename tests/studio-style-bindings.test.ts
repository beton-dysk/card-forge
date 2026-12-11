/**
 * Per-style bindings (docs/studio.md, „Wiązania miejsc”): a type's fields are the data
 * columns of its cards, a design in each style binds its slots to any of them. Fields without
 * a binding are data, slots without one are left out. Covers the schema, the migration of the
 * legacy `fields[].slot`, compiling three designs with different slot names (one count and a
 * part of an amounts field included), auto-binding, the engine's views, the preview endpoint
 * (nothing written) and importing a bundle without designs. Neutral example content only.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { autoBind, designSlots } from '../studio/server/game-compile.ts';
import { Games } from '../studio/server/games.ts';
import { studioLibrary } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { checkCard } from '../src/fields.ts';
import { loadDeck, loadTemplate, withStyle } from '../src/loader.ts';
import { flattenCard } from '../src/structured.ts';
import { type CardData } from '../src/schema.ts';
import { migrateGameRaw, parseGame, type GameDef } from '../src/game-schema.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#999"/></svg>';

const head = (name: string) => `name: ${name}
size: { width: 63, height: 88 }
fonts:
  - { family: Source Sans 3, weight: 400 }
styles:
  body: { font: Source Sans 3, weight: 400, size: 8, color: "#222222" }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], fit: fill }
`;

/** Three looks of one element, each with its own slot names. */
const DESIGNS: Record<string, string> = {
  // Only title, cost and rules.
  'wzor-a': `${head('Wzór A')}  - { id: title, type: text, field: title, style: body, box: [5, 5, 53, 8] }
  - { id: cost, type: richtext, field: cost, style: body, box: [5, 15, 30, 6] }
  - { id: rules, type: richtext, field: rules, style: body, box: [5, 50, 53, 30] }
`,
  'wzor-b': `${head('Wzór B')}  - { id: header, type: text, field: heading, style: body, box: [5, 5, 53, 8] }
  - { id: price, type: richtext, field: price, style: body, box: [40, 75, 18, 8] }
  - { id: body, type: richtext, field: text, style: body, box: [5, 40, 53, 30] }
  - { id: vp, type: text, field: points, style: body, box: [5, 75, 8, 8] }
`,
  // One count of the cost in its own slot, the rest of the cost next to it.
  'wzor-c': `${head('Wzór C')}  - { id: nazwa, type: text, field: nazwa, style: body, box: [5, 5, 53, 8] }
  - { id: koszt-zloto, type: text, field: zloto, style: body, box: [5, 15, 8, 8] }
  - { id: koszt-reszta, type: richtext, field: reszta, style: body, box: [15, 15, 30, 8] }
  - { id: opis, type: richtext, field: opis, style: body, box: [5, 50, 53, 30] }
`,
};

const FIELDS = [
  { id: 'name', label: 'Nazwa', kind: 'text', required: true },
  { id: 'key', label: 'Klucz', kind: 'text' },
  { id: 'cost', label: 'Koszt', kind: 'amounts', variable: 'zasob' },
  { id: 'chain_to', label: 'Łańcuch do', kind: 'text' },
  { id: 'effects', label: 'Efekty', kind: 'effects' },
];

const BASE = {
  name: 'Cywilizacja testowa',
  styles: { a: { label: 'A' }, b: { label: 'B' }, c: { label: 'C' } },
  variables: { zasob: { label: 'Zasoby', values: { coin: { label: 'Moneta' }, wood: { label: 'Drewno' }, stone: { label: 'Kamień' } } } },
  effects: { produce: { label: 'Produkcja', params: [{ id: 'amount', label: 'Ilość', kind: 'amounts', variable: 'zasob' }], text: 'Produkuje {amount}.' } },
};

/** The element in three styles, each design bound its own way. */
function game(): Record<string, any> {
  return {
    ...structuredClone(BASE),
    types: [
      {
        id: 'budynek',
        name: 'Budynek',
        designs: {
          a: { design: 'wzor-a', bind: { title: 'name', cost: 'cost', rules: 'effects' } },
          b: { design: 'wzor-b', bind: { header: 'name', price: 'cost', body: 'effects' } },
          c: { design: 'wzor-c', bind: { nazwa: 'name', 'koszt-zloto': 'cost.coin', 'koszt-reszta': { field: 'cost', without: ['coin'] }, opis: 'effects' } },
        },
        fields: structuredClone(FIELDS),
      },
    ],
  };
}

const CARD = { name: 'Tartak', key: 'T1', cost: { coin: 2, wood: 1 }, chain_to: 'Huta', effects: [{ type: 'produce', amount: { wood: 2 } }] };

let dir: string;
let ws: Workspace;
let config: StudioConfig;

function writeDesign(id: string, text: string): void {
  const d = join(ws.root, 'templates', id);
  mkdirSync(join(d, 'icons'), { recursive: true });
  writeFileSync(join(d, 'template.yaml'), text);
  writeFileSync(join(d, 'frame.svg'), SVG);
  for (const icon of ['coin', 'wood', 'stone']) writeFileSync(join(d, `icons/${icon}.svg`), SVG);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-bind-'));
  mkdirSync(join(dir, 'published'));
  config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published'), STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  await ws.init();
  for (const [id, text] of Object.entries(DESIGNS)) writeDesign(id, text);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const games = () => new Games({ workspace: ws, repoRoot: ROOT, publishedDir: config.publishedDir });
const lib = async () => (await studioLibrary(ws, ROOT, null)).lib;
const yamlOf = (path: string) => readFileSync(join(ws.root, path), 'utf8');
const problemsOf = (raw: unknown) => {
  const r = parseGame(raw);
  return r.ok ? [] : r.problems;
};

/* ------------------------------------------------------------------ schema */

describe('bindings in game.yaml', () => {
  it('fields need no slot: a design with only title, cost and rules validates with zero errors', async () => {
    const raw = { ...structuredClone(BASE), types: [{ id: 'budynek', name: 'Budynek', designs: { a: { design: 'wzor-a', bind: { title: 'name', cost: 'cost', rules: 'effects' } } }, fields: structuredClone(FIELDS) }] };
    expect(problemsOf(raw)).toEqual([]);
    const created = await games().create({ id: 'civ', game: raw });
    expect(created.view.problems).toEqual([]);
    const [a] = created.view.types[0]!.styles;
    expect(a).toMatchObject({ style: 'a', compiled: true, problems: [], unbound: ['key', 'chain_to'], bind: { title: 'name', cost: 'cost', rules: 'effects' } });
  });

  it('parses designs as an id or {design, bind}; bindings per style', () => {
    const r = parseGame(game());
    if (!r.ok) throw new Error(r.problems.join('\n'));
    const t = r.game.types[0]!;
    expect(t.designs).toEqual({ a: 'wzor-a', b: 'wzor-b', c: 'wzor-c' });
    expect(t.bindings.c).toEqual({ nazwa: 'name', 'koszt-zloto': 'cost.coin', 'koszt-reszta': { field: 'cost', without: ['coin'] }, opis: 'effects' });
  });

  it('reports wrong bindings in Polish: unknown field, a part of a field that is not amounts, unknown keys', () => {
    const bad = game();
    bad.types[0].designs.a.bind = { x: { field: 'cost', only: ['coin'], without: ['wood'] } };
    expect(problemsOf(bad)).toEqual(['types.0.designs.a.bind.x: wiązanie pola „cost”: podaj only albo without, nie oba']);
    bad.types[0].designs.a.bind = { title: 'nazwa', cost: 'name.coin' };
    expect(problemsOf(bad)).toEqual([
      'types.0.designs.a.bind.title: wiązanie do pola „nazwa”, którego typ nie ma (pola: name, key, cost, chain_to, effects)',
      expect.stringMatching(/^types\.0\.designs\.a\.bind\.cost: „name\.coin”: część pola/),
    ]);
    bad.types[0].designs.a.bind = { rules: { field: 'cost', only: ['gold'] }, cost: 'cost.wood' };
    expect(problemsOf(bad)).toEqual(['types.0.designs.a.bind.rules: pole „cost” nie ma wartości „gold” (słownik: coin, wood, stone)']);
  });

  it('accepts every template id the studio lists as a design; says what it got otherwise', () => {
    const ok = game();
    ok.types[0].designs.a = 'Ramka (wersja 2).v1';
    expect(problemsOf(ok)).toEqual([]);
    const bad = game();
    bad.types[0].designs.a = { design: '../wzor-a' };
    expect(problemsOf(bad)).toEqual([expect.stringMatching(/^types\.0\.designs\.a\.design: wygląd „\.\.\/wzor-a” nie jest identyfikatorem szablonu; podaj nazwę katalogu w templates\//)]);
    bad.types[0].designs.a = 5;
    expect(problemsOf(bad).join()).toMatch(/types\.0\.designs\.a: wygląd: podaj identyfikator szablonu albo \{design/);
  });

  it('migrates legacy fields[].slot into the bind of every style with a design', () => {
    const legacy = {
      ...structuredClone(BASE),
      types: [
        {
          id: 'budynek',
          name: 'Budynek',
          designs: { a: 'wzor-a', b: { design: 'wzor-b', bind: { header: 'name' } } },
          fields: [
            { id: 'name', label: 'Nazwa', kind: 'text', slot: 'title' },
            { id: 'cost', label: 'Koszt', kind: 'amounts', variable: 'zasob', slot: 'cost' },
          ],
        },
        // No design yet: the slot waits on the field.
        { id: 'zeton', name: 'Żeton', fields: [{ id: 'n', label: 'N', kind: 'number', slot: 'value' }] },
      ],
    };
    // Parsing alone already reads the legacy slots as bindings.
    const parsed = parseGame(legacy) as { ok: true; game: GameDef };
    expect(parsed.game.types[0]!.bindings).toEqual({ a: { title: 'name', cost: 'cost' }, b: { header: 'name', title: 'name', cost: 'cost' } });
    const { raw, changed } = migrateGameRaw(legacy);
    expect(changed).toBe(true);
    const types = (raw as { types: Record<string, any>[] }).types;
    expect(types[0]!.designs).toEqual({ a: { design: 'wzor-a', bind: { title: 'name', cost: 'cost' } }, b: { design: 'wzor-b', bind: { header: 'name', title: 'name', cost: 'cost' } } });
    expect(types[0]!.fields.some((f: Record<string, unknown>) => 'slot' in f)).toBe(false);
    expect(types[1]!.fields[0].slot).toBe('value');
    expect(migrateGameRaw(raw).changed).toBe(false);
  });
});

/* ------------------------------------------------------------------ compile */

describe('three designs with different slot names', () => {
  it('each style compiles and shows the same card', async () => {
    const created = await games().create({ id: 'civ', game: game() });
    expect(created.view.problems).toEqual([]);
    const status = created.view.types[0]!;
    expect(status.styles.map((s) => [s.style, s.compiled, s.problems])).toEqual([
      ['a', true, []],
      ['b', true, []],
      ['c', true, []],
    ]);
    // Wzór B's points slot has no field: it is left out, with a warning.
    expect(status.styles[1]!.dropped).toEqual(['vp']);
    expect(status.styles[1]!.warnings).toContain('miejsce „vp” nie ma pola: znika z kart w tym stylu');

    // The card, as each style's layers see it.
    await games().addCard('civ', 'budynek', { id: 'tartak', values: CARD });
    const l = await lib();
    const deck = await loadDeck(l, 'civ-budynek');
    const shown: Record<string, Record<string, unknown>> = {};
    for (const style of ['a', 'b', 'c']) {
      const t = await loadTemplate(l, `civ-budynek-${style}`);
      const card = withStyle(l, deck, style).cards.find((c) => c.id === 'tartak')!;
      const check = checkCard(t.layers, card, { varsBy: t.def.varsBy, structured: t.def.structured });
      expect([style, check.missingFields, check.unknownFields, check.invalidFields]).toEqual([style, [], [], []]);
      const flat = flattenCard(t.layers, t.def.structured, card).card;
      shown[style] = Object.fromEntries(t.layers.filter((x) => x.type === 'text' || x.type === 'richtext').map((x) => [x.id, flat[(x as { field: string }).field]]));
    }
    expect(shown).toEqual({
      a: { title: 'Tartak', cost: ':coin|2: :wood:', rules: 'Produkuje :wood|2:.' },
      b: { header: 'Tartak', price: ':coin|2: :wood:', body: 'Produkuje :wood|2:.' },
      c: { nazwa: 'Tartak', 'koszt-zloto': 2, 'koszt-reszta': ':wood:', opis: 'Produkuje :wood|2:.' },
    });
    // The engine finds nothing wrong in any style (unbound fields are data, not unknown fields).
    expect((await games().cards('civ', 'budynek')).deckProblems).toEqual([]);

    // A count of 0 hides its slot (the view is absent, `when` drops the layer).
    const c = parse(yamlOf('templates/civ-budynek-c/template.yaml')) as { layers: Record<string, any>[]; structured: Record<string, unknown> };
    expect(c.layers.find((x) => x.id === 'koszt-zloto')).toMatchObject({ field: 'cost__coin', when: 'cost__coin' });
    expect(c.structured).toMatchObject({ cost__coin: { kind: 'count', from: 'cost', key: 'coin' }, 'cost__koszt-reszta': { kind: 'amounts', from: 'cost', without: ['coin'] }, key: { kind: 'data' }, chain_to: { kind: 'data' } });
  });

  it('binding errors say which kinds fit; an unbound slot or field is not an error', async () => {
    const bad = game();
    bad.types[0].designs.a.bind = { title: 'cost', nope: 'name' };
    const err = await games().create({ id: 'civ', game: bad }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422 });
    expect((err as { details: string[] }).details).toEqual([
      'types[0] (budynek) [A].designs.a: miejsce „title” (text) nie przyjmie pola typu „koszt / ilości” (pole „cost”; przyjmuje: tekst, liczba, wartość, wybór)',
      expect.stringMatching(/^types\[0\] \(budynek\) \[A\]\.designs\.a: wygląd „wzor-a” nie ma miejsca „nope” \(wiązanie do „name”; miejsca: title, cost, rules\)/),
    ]);
  });
});

/* ------------------------------------------------------------------ auto-bind */

describe('auto-binding', () => {
  it('proposes bindings by slot role and field kind', async () => {
    const t = await loadTemplate(await lib(), 'wzor-b');
    const type = (parseGame(game()) as { game: GameDef }).game.types[0]!;
    expect(autoBind(type, designSlots(t))).toEqual({
      bind: { header: 'name', price: 'cost', body: 'effects' },
      unboundSlots: ['vp'],
      unboundFields: ['key', 'chain_to'],
    });
  });

  it('a design attached without bindings gets them on save, and the save reports what stayed unbound', async () => {
    const raw = game();
    raw.types[0].designs = { a: 'wzor-a', b: 'wzor-b', c: { design: 'wzor-c' } };
    const created = await games().create({ id: 'civ', game: raw });
    expect(created.view.problems).toEqual([]);
    expect(created.autoBound.map((a) => [a.style, a.bind, a.unboundSlots, a.unboundFields])).toEqual([
      ['a', { title: 'name', cost: 'cost', rules: 'effects' }, [], ['key', 'chain_to']],
      ['b', { header: 'name', price: 'cost', body: 'effects' }, ['vp'], ['key', 'chain_to']],
      ['c', { nazwa: 'name', 'koszt-reszta': 'cost', opis: 'effects' }, ['koszt-zloto'], ['key', 'chain_to']],
    ]);
    const saved = parse(yamlOf('games/civ/game.yaml')) as { types: { designs: Record<string, unknown> }[] };
    expect(saved.types[0]!.designs.a).toEqual({ design: 'wzor-a', bind: { title: 'name', cost: 'cost', rules: 'effects' } });
    expect(created.view.types[0]!.styles.every((s) => s.compiled && !s.autoBound)).toBe(true);
  });
});

/* ------------------------------------------------------------------ engine */

describe('engine views of a field', () => {
  it('count and part of amounts; data fields and view sources are known fields', () => {
    const structured = {
      cost: { kind: 'amounts' as const, icons: {} },
      cost__coin: { kind: 'count' as const, from: 'cost', key: 'coin' },
      cost__rest: { kind: 'amounts' as const, icons: { wood: 'drewno' }, from: 'cost', without: ['coin'] },
      key: { kind: 'data' as const },
    };
    const layers = [
      { id: 'a', type: 'text', field: 'cost__coin', when: 'cost__coin' },
      { id: 'b', type: 'richtext', field: 'cost__rest', when: 'cost__rest' },
    ] as unknown as Parameters<typeof flattenCard>[0];
    const card = { id: 'x', count: 1, vars: {}, cost: { coin: 3, wood: 2 }, key: 'K' } as CardData;
    expect(flattenCard(layers, structured, card).card).toMatchObject({ cost__coin: 3, cost__rest: ':drewno|2:', key: 'K' });
    const none = flattenCard(layers, structured, { ...card, cost: { wood: 1 } }).card;
    expect(none.cost__coin).toBeUndefined();
    expect(checkCard(layers, card, { structured }).unknownFields).toEqual([]);
    expect(checkCard(layers, { ...card, extra: 1 } as CardData, { structured }).unknownFields).toEqual(['extra']);
  });
});

/* ------------------------------------------------------------------ HTTP */

describe('preview endpoint and bundles', () => {
  let app: ReturnType<typeof createStudioApp>;
  let cookie: string;
  beforeEach(() => {
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    app = createStudioApp({ config, workspace: ws });
  });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', cookie, 'x-cf-studio': '1' } });

  it('compiles in memory and returns bindings with boxes; nothing is written', async () => {
    expect((await send('POST', '/studio/api/games', { id: 'civ', game: game() })).status).toBe(201);
    const files = async () => (await ws.list(['games', 'templates', 'decks'])).map((f) => `${f.path}:${f.size}:${f.mtime}`).sort();
    const before = await files();
    const history = (await ws.history()).length;

    const res = await send('POST', '/studio/api/games/civ/types/budynek/preview', { style: 'c', values: CARD });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { template: { layers: { id: string }[] }; card: Record<string, unknown>; bindings: Record<string, unknown>[]; unbound: string[]; dropped: string[] };
    expect(body.bindings).toEqual([
      { slot: 'nazwa', layer: 'nazwa', box: [5, 5, 53, 8], kind: 'text', binding: 'name', field: 'name', name: 'name', value: 'Tartak' },
      { slot: 'koszt-zloto', layer: 'koszt-zloto', box: [5, 15, 8, 8], kind: 'number', binding: 'cost.coin', field: 'cost', name: 'cost__coin', value: 2 },
      { slot: 'koszt-reszta', layer: 'koszt-reszta', box: [15, 15, 30, 8], kind: 'amounts', binding: { field: 'cost', without: ['coin'] }, field: 'cost', name: 'cost__koszt-reszta', value: ':wood:' },
      { slot: 'opis', layer: 'opis', box: [5, 50, 53, 30], kind: 'effects', binding: 'effects', field: 'effects', name: 'effects', value: 'Produkuje :wood|2:.' },
    ]);
    expect(body.unbound).toEqual(['key', 'chain_to']);
    expect(body.card).toMatchObject({ name: 'Tartak', chain_to: 'Huta' });

    // Other bindings than the saved ones: a try-out, refused when they do not fit.
    const other = (await (await send('POST', '/studio/api/games/civ/types/budynek/preview', { style: 'a', bind: { title: 'key' }, values: CARD })).json()) as { bindings: { slot: string; value: unknown }[]; dropped: string[] };
    expect(other.bindings).toEqual([expect.objectContaining({ slot: 'title', value: 'T1' })]);
    expect(other.dropped).toEqual(['cost', 'rules']);
    const wrong = await send('POST', '/studio/api/games/civ/types/budynek/preview', { style: 'a', bind: { title: 'cost' } });
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as { details: string[] }).details[0]).toMatch(/nie przyjmie pola typu „koszt \/ ilości”/);
    expect((await send('POST', '/studio/api/games/civ/types/budynek/preview', { style: 'zly' })).status).toBe(400);

    expect(await files()).toEqual(before);
    expect((await ws.history()).length).toBe(history);
  });

  it('a bundle without designs imports with zero errors; designs then bind any subset of its fields', async () => {
    const bundle = {
      format: 'card-forge-game/1',
      id: 'civ',
      game: { name: BASE.name, styles: BASE.styles, variables: BASE.variables, effects: BASE.effects },
      elements: [{ id: 'budynek', name: 'Budynek', fields: FIELDS, cards: [{ id: 'tartak', count: 1, values: CARD }] }],
    };
    const res = await send('POST', '/studio/api/games/import', { bundle, apply: true });
    const body = (await res.json()) as { applied: boolean; view: { problems: string[] } };
    // No error: the element only waits for a look.
    expect([res.status, body.applied, body.view.problems]).toEqual([200, true, ['budynek: typ nie ma jeszcze wyglądu (design)']]);
    // Picking a design per style (as the studio does: the template id) needs nothing else.
    const raw = parse(yamlOf('games/civ/game.yaml')) as Record<string, any>;
    raw.types[0].designs = { a: 'wzor-a', b: 'wzor-b', c: 'wzor-c' };
    const saved = await send('PUT', '/studio/api/games/civ', { game: raw });
    expect(saved.status).toBe(200);
    const view = ((await saved.json()) as { view: { problems: string[]; types: { styles: { compiled: boolean }[] }[] } }).view;
    expect(view.problems).toEqual([]);
    expect(view.types[0]!.styles.map((s) => s.compiled)).toEqual([true, true, true]);
    // The bundle's fields changing later drops the bindings of a removed field (no error).
    const fewer = { ...bundle, elements: [{ ...bundle.elements[0]!, fields: FIELDS.filter((f) => f.id !== 'effects'), cards: [{ id: 'tartak', count: 1, values: { name: 'Tartak' } }] }] };
    const again = await send('POST', '/studio/api/games/import', { bundle: fewer, apply: true });
    expect(again.status).toBe(200);
    const after = parse(yamlOf('games/civ/game.yaml')) as Record<string, any>;
    expect(after.types[0].designs.a.bind).toEqual({ title: 'name', cost: 'cost' });
  });
});
