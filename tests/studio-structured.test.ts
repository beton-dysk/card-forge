/**
 * Structured card values (docs/studio.md, „Słowniki, koszty i efekty”): dictionaries with icons
 * and attributes, `amounts` fields (`cost: {coin: 1, wood: 2}`), game effect types and
 * `effects` fields (`[{type: produce, options: [{stone: 1}, {wood: 1}]}]`): the game.yaml schema
 * with Polish problems, card checks, the engine's flattening into row items and markup, the
 * compiled template, the games API writing deck.yaml in exactly the card's shape, and the pure
 * helpers of the studio UI. Neutral example content only.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkCard } from '../src/fields.ts';
import { loadDeckWithTemplate } from '../src/loader.ts';
import { amountsValue, effectsValue, parseGame, type GameDef } from '../src/schema.ts';
import { amountItems, amountMarkup, effectsMarkup, flattenCard, rowAmountItems } from '../src/structured.ts';
import { loadConfig } from '../studio/server/config.ts';
import { checkTypeCard, structuredSpec, variableIcons } from '../studio/server/game-compile.ts';
import { Games } from '../studio/server/games.ts';
import { studioLibrary } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';
import {
  addEffectType,
  amountsToText,
  attributesFromText,
  attributesToText,
  cleanEffects,
  kindsForSlot,
  newEffect,
  newEffectParam,
  normalizeField,
  normalizeParam,
  parsePastedRows,
  textToAmounts,
  type RawGame,
} from '../studio/ui/game-model.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** An original neutral game: resources, a cost field and an effects field. */
const GAME = {
  name: 'Osada testowa',
  variables: {
    zasob: {
      label: 'Zasoby',
      values: {
        coin: { label: 'Moneta', color: '#e6b800' },
        wood: { label: 'Drewno', icon: 'wood', kind: 'raw' },
        stone: { label: 'Kamień', icon: 'stone', kind: 'raw' },
        ore: { label: 'Ruda', icon: 'ore-icon' },
      },
    },
  },
  effects: {
    produce: {
      label: 'Produkcja',
      params: [{ id: 'options', label: 'Warianty', kind: 'options', variable: 'zasob' }],
      text: 'Produkuje {options}.',
    },
    points: {
      label: 'Punkty',
      params: [{ id: 'points', label: 'Punkty', kind: 'number', default: 1 }],
      text: 'Zdobądź **{points}** pkt.',
    },
    trade: {
      label: 'Wymiana',
      params: [
        { id: 'give', label: 'Oddaj', kind: 'amounts', variable: 'zasob' },
        { id: 'take', label: 'Weź', kind: 'choice', variable: 'zasob' },
        { id: 'any', label: 'dowolnie', kind: 'flag' },
      ],
      text: 'Oddaj {give}, weź {take} {any}',
    },
  },
  types: [
    {
      id: 'budynek',
      name: 'Budynek',
      designs: { podstawowy: 'osada' },
      fields: [
        { id: 'nazwa', label: 'Nazwa', kind: 'text', slot: 'title', required: true },
        { id: 'cost', label: 'Koszt', kind: 'amounts', variable: 'zasob', slot: 'cost' },
        { id: 'effects', label: 'Efekty', kind: 'effects', slot: 'rules' },
      ],
    },
  ],
};

const COST = { coin: 1, wood: 2 };
const EFFECTS = [{ type: 'produce', options: [{ stone: 1 }, { wood: 1 }] }];

const game = (): GameDef => {
  const r = parseGame(structuredClone(GAME));
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.game;
};

/* ------------------------------------------------------------------ schema */

describe('dictionaries, amounts and effects in game.yaml', () => {
  it('parses icons, free attributes, effect types and the new field kinds', () => {
    const g = game();
    expect(g.variables.zasob!.values.wood).toEqual({ label: 'Drewno', icon: 'wood', kind: 'raw' });
    expect(g.effects.produce!.params[0]).toMatchObject({ id: 'options', kind: 'options', variable: 'zasob' });
    expect(g.types[0]!.fields.map((f) => f.kind)).toEqual(['text', 'amounts', 'effects']);
  });

  it('loads an old game without effects or amounts unchanged', () => {
    const old = { name: 'Stara gra', variables: { kolor: { values: { czerwony: '#c62828' } } }, types: [{ id: 'karta', name: 'Karta', fields: [{ id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor' }] }] };
    const r = parseGame(old);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.game.effects).toEqual({});
    expect(r.game.variables.kolor!.values.czerwony).toEqual({ color: '#c62828' });
  });

  it('reports unknown dictionaries, placeholders, kinds and defaults in Polish', () => {
    // Across the game: dictionaries the effects name, defaults of the right kind.
    const refs = structuredClone(GAME) as Record<string, any>;
    refs.effects.produce.params[0].variable = 'brak';
    refs.effects.extra = { label: 'Extra', params: [{ id: 'n', label: 'N', kind: 'number', default: 'dużo' }] };
    const across = parseGame(refs);
    expect(across.ok).toBe(false);
    if (across.ok) return;
    expect(across.problems.join('\n')).toMatch(/effects\.produce\.params\.0\.variable: nie ma słownika „brak”/);
    expect(across.problems.join('\n')).toMatch(/effects\.extra\.params\.0\.default: musi być liczbą/);

    const bad = structuredClone(GAME) as Record<string, any>;
    bad.effects.points.text = 'Zdobądź {punkty} pkt.';
    bad.effects.trade.params[2].kind = 'lista';
    bad.types[0].fields[1].variable = undefined;
    bad.variables.zasob.values.coin.icon = 'Moneta!';
    const r = parseGame(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const text = r.problems.join('\n');
    expect(text).toMatch(/effects\.points\.text: tekst używa „\{punkty\}”/);
    expect(text).toMatch(/effects\.trade\.params\.2\.kind: rodzaj parametru/);
    expect(text).toMatch(/types\.0\.fields\.1\.variable: pole kosztu \/ ilości \(amounts\) potrzebuje słownika/);
    expect(text).toMatch(/variables\.zasob\.values\.coin\.icon: nazwa ikony/);
  });
});

/* ------------------------------------------------------------------ card values */

describe('card values', () => {
  it('checks amounts: known keys, whole counts, zeros dropped', () => {
    const v = game().variables.zasob;
    expect(amountsValue(v, { coin: 1, wood: '2', ore: 0 })).toEqual({ value: { coin: 1, wood: 2 }, problems: [] });
    expect(amountsValue(v, { gold: 1 }).problems[0]).toMatch(/nieznana wartość „gold”/);
    expect(amountsValue(v, { coin: 1.5 }).problems[0]).toMatch(/liczbą całkowitą/);
    expect(amountsValue(v, ['coin']).problems[0]).toMatch(/pary wartość: liczba/);
  });

  it('checks effect lists: known types and params, values of the right kind', () => {
    const g = game();
    expect(effectsValue(g, EFFECTS)).toEqual({ value: EFFECTS, problems: [], missing: [] });
    expect(effectsValue(g, [{ type: 'points', points: '3' }]).value).toEqual([{ type: 'points', points: 3 }]);
    const r = effectsValue(g, [{ type: 'fly' }, { type: 'points', points: 'dużo', bonus: 1 }, { type: 'trade', give: { gold: 1 }, take: 'coin' }, 'x']);
    expect(r.value).toBeUndefined();
    expect(r.problems).toEqual([
      'efekt 1: nieznany rodzaj efektu „fly” (efekty gry: produce, points, trade)',
      'efekt 2 (Punkty): nieznany parametr „bonus” (parametry: points)',
      'efekt 2 (Punkty): Punkty: musi być liczbą',
      'efekt 3 (Wymiana): Oddaj: nieznana wartość „gold” (słownik: coin, wood, stone, ore)',
      'efekt 4: brak rodzaju efektu (type)',
    ]);
    expect(effectsValue(g, [{ type: 'produce' }]).missing).toEqual(['efekt 1 (Produkcja): Warianty: brak wartości']);
  });

  it('a type card with cost and effects validates in exactly that shape', () => {
    const g = game();
    const check = checkTypeCard(g, g.types[0]!, { nazwa: 'Tartak', cost: COST, effects: EFFECTS });
    expect(check.problems).toEqual([]);
    expect(check.missing).toEqual([]);
    expect(check.card).toEqual({ nazwa: 'Tartak', cost: COST, effects: EFFECTS });
    const wrong = checkTypeCard(g, g.types[0]!, { nazwa: 'X', cost: { gold: 2 }, effects: [{ type: 'fly' }] });
    expect(wrong.problems).toEqual([
      'Koszt (cost): nieznana wartość „gold” (słownik: coin, wood, stone, ore)',
      'Efekty (effects): efekt 1: nieznany rodzaj efektu „fly” (efekty gry: produce, points, trade)',
    ]);
  });
});

/* ------------------------------------------------------------------ engine */

describe('rendering structured values', () => {
  it('turns amounts into row items and markup (a count of 1 is the bare icon)', () => {
    expect(amountItems(COST)).toEqual(['coin', 'wood|2']);
    expect(amountMarkup({ ...COST, ore: 3 }, { ore: 'ore-icon' })).toBe(':coin: :wood|2: :ore-icon|3:');
    expect(amountItems({ coin: 0, wood: -1 })).toEqual([]);
  });

  it('draws a row count as repeated icons, coins and large counts as one numbered icon', () => {
    expect(rowAmountItems({ coin: 3, wood: 2 })).toEqual(['coin|3', 'wood', 'wood']);
    expect(rowAmountItems({ wood: 11, stone: 1.5 })).toEqual(['wood|11', 'stone|1.5']);
    expect(rowAmountItems({ coin: 2, wood: 2 }, {}, ['wood'])).toEqual(['coin', 'coin', 'wood|2']);
  });

  it('renders effects from their type text: options joined with „ / ”, values as icons, defaults', () => {
    const spec = structuredSpec(game(), game().types[0]!);
    expect(spec.cost).toEqual({ kind: 'amounts', icons: { coin: 'coin', wood: 'wood', stone: 'stone', ore: 'ore-icon' } });
    const effects = spec.effects!;
    if (effects.kind !== 'effects') throw new Error('effects spec');
    const r = effectsMarkup(effects, [...EFFECTS, { type: 'points' }, { type: 'trade', give: { ore: 2 }, take: 'coin', any: true }, { type: 'fly' }]);
    expect(r.text).toBe('Produkuje :stone: / :wood:.\n\nZdobądź **1** pkt.\n\nOddaj :ore-icon|2:, weź :coin: dowolnie');
    expect(r.unknown).toEqual(['fly']);
  });

  it('flattens a card for its layers: row layers get items, others markup', () => {
    const spec = structuredSpec(game(), game().types[0]!);
    const layers = [
      { id: 'cost', type: 'row', field: 'cost', box: [0, 0, 10, 5] },
      { id: 'rules', type: 'richtext', field: 'effects', box: [0, 10, 10, 10] },
    ] as never;
    const flat = flattenCard(layers, spec, { id: 'a', count: 1, vars: {}, cost: COST, effects: EFFECTS });
    expect(flat.card.cost).toEqual(['coin', 'wood', 'wood']);
    expect(flat.card.effects).toBe('Produkuje :stone: / :wood:.');
    expect(flat.warnings).toEqual([]);
    const check = checkCard(layers, { id: 'a', count: 1, vars: {}, cost: COST, effects: EFFECTS }, { structured: spec });
    expect([...check.iconsUsed].sort()).toEqual(['coin', 'stone', 'wood']);
    expect(check.unknownFields).toEqual([]);
  });

  it('uses a value icon, else the key when it is a valid icon name', () => {
    expect(variableIcons({ values: { a: { icon: 'x' }, b: {}, 'C!': {} } } as never)).toEqual({ a: 'x', b: 'b' });
  });
});

/* ------------------------------------------------------------------ games API */

describe('a game with cost and effect fields', () => {
  const DESIGN = `name: Osada
size: { width: 63, height: 88 }
fonts:
  - { family: Source Sans 3, weight: 400 }
styles:
  body: { font: Source Sans 3, weight: 400, size: 8, color: "#222222" }
layers:
  - { id: title, type: text, field: title, style: body, box: [5, 5, 53, 8] }
  - { id: cost, type: row, field: cost, box: [5, 15, 30, 6], when: cost }
  - { id: rules, type: richtext, field: rules, style: body, box: [5, 50, 53, 30], when: rules }
`;
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#999"/></svg>';
  let dir: string;
  let ws: Workspace;
  let games: Games;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cf-structured-'));
    mkdirSync(join(dir, 'published'));
    const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published'), STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
    ws = new Workspace(config.studioDir, config);
    await ws.init();
    const d = join(ws.root, 'templates', 'osada');
    mkdirSync(join(d, 'icons'), { recursive: true });
    writeFileSync(join(d, 'template.yaml'), DESIGN);
    for (const icon of ['coin', 'wood', 'stone', 'ore-icon']) writeFileSync(join(d, `icons/${icon}.svg`), SVG);
    games = new Games({ workspace: ws, repoRoot: ROOT, publishedDir: config.publishedDir });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('saves cost and effects to deck.yaml in exactly that shape; the compiled template renders their icons', async () => {
    const created = await games.create({ id: 'osada', game: GAME });
    expect(created.view.problems).toEqual([]);
    const template = parse(readFileSync(join(ws.root, 'templates/osada-budynek-podstawowy/template.yaml'), 'utf8')) as Record<string, any>;
    expect(template.structured.cost).toEqual({ kind: 'amounts', icons: { coin: 'coin', wood: 'wood', stone: 'stone', ore: 'ore-icon' } });
    expect(template.structured.effects.types.produce).toMatchObject({ text: 'Produkuje {options}.', params: { options: { kind: 'options' } } });

    const { card, view } = await games.addCard('osada', 'budynek', { values: { nazwa: 'Tartak', cost: COST, effects: EFFECTS } });
    expect(card).toMatchObject({ id: 'tartak', problems: [], missing: [], values: { cost: COST, effects: EFFECTS } });
    expect(view.deckProblems).toEqual([]);
    const deck = parse(readFileSync(join(ws.root, 'decks/osada-budynek/deck.yaml'), 'utf8')) as { cards: Record<string, unknown>[] };
    const saved = deck.cards.find((c) => c.id === 'tartak')!;
    expect(saved.cost).toEqual(COST);
    expect(saved.effects).toEqual(EFFECTS);

    // A change of one effect parameter keeps the shape; a zero count disappears.
    const updated = await games.updateCard('osada', 'budynek', 'tartak', { values: { cost: { coin: 0, wood: 3 }, effects: [{ type: 'points', points: 3 }] } });
    expect(updated.card.values).toMatchObject({ cost: { wood: 3 }, effects: [{ type: 'points', points: 3 }] });
    await expect(games.updateCard('osada', 'budynek', 'tartak', { values: { cost: { gold: 1 } } })).rejects.toMatchObject({ details: [expect.stringMatching(/nieznana wartość „gold”/)] });

    // The engine loads the deck and the card's slots use the dictionary icons.
    const { lib } = await studioLibrary(ws, ROOT, null);
    const { deck: loaded, template: t } = await loadDeckWithTemplate(lib, 'osada-budynek');
    const tartak = loaded.cards.find((c) => c.id === 'tartak')!;
    const flat = flattenCard(t.layers, t.def.structured, { ...tartak, cost: COST, effects: EFFECTS });
    expect(flat.card.cost).toEqual(['coin', 'wood', 'wood']);
    expect(flat.card.rules).toBeUndefined();
    expect(flat.card.effects).toBe('Produkuje :stone: / :wood:.');
    const check = checkCard(t.layers, { ...tartak, cost: COST, effects: EFFECTS }, { structured: t.def.structured });
    for (const icon of check.iconsUsed) expect(t.icons.has(icon)).toBe(true);
    expect([...check.iconsUsed].sort()).toEqual(['coin', 'stone', 'wood']);
  });
});

/* ------------------------------------------------------------------ UI helpers */

describe('studio UI helpers', () => {
  it('offers amounts for row and richtext slots and keeps the dictionary of an amounts field', () => {
    expect(kindsForSlot({ accepts: ['icons', 'amounts'] })).toEqual(['icons', 'amounts']);
    expect(kindsForSlot({ accepts: ['richtext', 'text', 'amounts', 'effects'] })).toEqual(['text', 'richtext', 'amounts', 'effects']);
    const vars = { zasob: { values: { coin: {} } } };
    expect(normalizeField({ id: 'c', label: 'C', kind: 'amounts' }, vars)).toMatchObject({ variable: 'zasob' });
    expect(normalizeField({ id: 'e', label: 'E', kind: 'effects', variable: 'zasob' }, vars).variable).toBeUndefined();
  });

  it('writes amounts as one line for the table and reads them back', () => {
    expect(amountsToText({ wood: 2, ore: 1, coin: 0 })).toBe('wood:2, ore:1');
    expect(textToAmounts('wood:2, ore 1; coin, wood=1')).toEqual({ value: { wood: 3, ore: 1, coin: 1 }, problems: [] });
    expect(textToAmounts('drewno: dużo').problems[0]).toMatch(/wartość:liczba/);
    expect(textToAmounts('')).toEqual({ value: {}, problems: [] });
  });

  it('pastes amounts columns', () => {
    const r = parsePastedRows('Nazwa\tKoszt\nTartak\twood:2, coin:1', [
      { id: 'nazwa', label: 'Nazwa', kind: 'text' },
      { id: 'cost', label: 'Koszt', kind: 'amounts' },
    ]);
    expect(r.rows).toEqual([{ nazwa: 'Tartak', cost: { wood: 2, coin: 1 } }]);
  });

  it('cleans effect lists as cards store them', () => {
    expect(cleanEffects([{ type: 'produce', options: [{ stone: 1, wood: 0 }, {}], note: '', flag: false }, { type: 'points', points: 3 }])).toEqual([
      { type: 'produce', options: [{ stone: 1 }] },
      { type: 'points', points: 3 },
    ]);
    expect(newEffect('points', game().effects.points)).toEqual({ type: 'points', points: 1 });
  });

  it('adds effect types and parameters with ids from their labels', () => {
    const raw: RawGame = { name: 'G', variables: { zasob: { values: { coin: {} } } }, types: [] };
    const id = addEffectType(raw, 'Zdobądź punkty');
    expect(id).toBe('zdobadz-punkty');
    expect(Object.keys(raw)).toEqual(['name', 'variables', 'effects', 'types']);
    const effect = raw.effects![id]!;
    const p = newEffectParam(effect, 'Typ', 'amounts', raw.variables!);
    expect(p).toEqual({ id: 'typ', label: 'Typ', kind: 'amounts', variable: 'zasob' });
    expect(newEffectParam(effect, 'type', 'number', {}).id).toBe('type-param');
    expect(normalizeParam({ ...p, kind: 'number', default: { coin: 1 } }, raw.variables!, true)).toEqual({ id: 'typ', label: 'Typ', kind: 'number' });
  });

  it('reads and writes the free attributes of a dictionary value', () => {
    expect(attributesToText({ label: 'Drewno', icon: 'wood', kind: 'raw', tekst: '#fff' })).toBe('kind: raw, tekst: #fff');
    expect(attributesFromText('kind: raw, tekst=#fff')).toEqual({ value: { kind: 'raw', tekst: '#fff' }, problems: [] });
    expect(attributesFromText('icon: x, bez').problems).toHaveLength(2);
  });
});
