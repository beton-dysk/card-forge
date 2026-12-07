/**
 * Pure parts of the studio's game workspace UI (studio/ui/game-model.ts with the game's
 * styles and sets, job-target.ts, routes.ts, deck-doc.ts moveCard, game-render.ts compileInBrowser).
 * No DOM, no server.
 */
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { Library } from '../src/library.ts';
import { parseGame } from '../src/schema.ts';
import { designSlots } from '../studio/server/game-compile.ts';
import { cardIds, moveCard, parseDeck } from '../studio/ui/deck-doc.ts';
import { elementHash, elementKindLabel, gameHash, newElementHash, parseHash, routeHash, type Route } from '../studio/ui/routes.ts';
import {
  addExpansion,
  addStyle,
  asciiId,
  defaultKind,
  deleteExpansion,
  deleteStyle,
  ensureChoiceField,
  fieldIdFor,
  fieldsWithoutSlot,
  gameSets,
  guessColor,
  inSets,
  kindsForSlot,
  moveActions,
  newSlotField,
  normalizeField,
  parsePastedRows,
  pickStyle,
  rawGame,
  renameStyle,
  retargetType,
  setCounts,
  setLabel,
  setTypeDesign,
  setTypeSet,
  setZoneColor,
  slotRect,
  styleList,
  uniqueId,
  valuesFromList,
  type RawGame,
  type RawType,
  type RawVariable,
} from '../studio/ui/game-model.ts';
import { compileInBrowser, loadDesign } from '../studio/ui/game-render.ts';
import { jobTarget, typeOfDeck } from '../studio/ui/job-target.ts';

const VARIABLES: Record<string, RawVariable> = {
  kolor: { label: 'Kolor', values: { niebieski: { label: 'Niebieski', color: '#1e5bb8' }, zolty: { label: 'Żółty', color: '#e6b800' }, czerwony: '#c62828' } },
};

/** An original test design: a band zone, a name plate, a title, a value and rules. */
const DESIGN = `name: Test design
size: { width: 63, height: 88 }
bleed: 3
fonts: [{ family: Oswald, weight: 600 }]
styles:
  title: { font: Oswald, weight: 600, size: 10, color: "#ffffff" }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], fit: fill, zones: [{ mask: masks/band.svg, color: "#777777" }] }
  - { id: plate, type: image, src: plate.svg, box: [10, 4, 43, 10], fit: fill }
  - { id: title, type: text, field: title, style: title, box: [12, 5, 39, 8], align: center, valign: middle }
  - { id: value, type: text, field: value, style: title, box: [3, 4, 6, 8] }
  - { id: rules, type: richtext, field: rules, style: title, box: [6, 52, 51, 20], when: rules }
`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#999"/></svg>';

describe('game model', () => {
  it('makes ASCII ids from Polish labels', () => {
    expect(asciiId('Żółty kabel')).toBe('zolty-kabel');
    expect(asciiId('Wyposażenie')).toBe('wyposazenie');
    expect(asciiId('12 Łodzi')).toBe('lodzi');
    expect(asciiId('!!!', 'typ')).toBe('typ');
    expect(uniqueId('numer', ['numer', 'numer-2'])).toBe('numer-3');
  });

  it('names fields from labels, avoiding reserved keys and taken ids', () => {
    const type: RawType = { id: 'k', name: 'K', fields: [{ id: 'numer', label: 'Numer', kind: 'number' }] };
    expect(fieldIdFor('Numer', type)).toBe('numer-2');
    expect(fieldIdFor('Numer', type, type.fields[0])).toBe('numer');
    expect(fieldIdFor('Count', type)).toBe('count-pola');
  });

  it('offers the kinds a slot accepts and picks a sensible default', () => {
    const slots = designSlots({ layers: parseDesignLayers() });
    const title = slots.find((s) => s.slot === 'title')!;
    const rules = slots.find((s) => s.slot === 'rules')!;
    expect(kindsForSlot(title)).toEqual(['text', 'number', 'value', 'choice']);
    expect(defaultKind(title)).toBe('text');
    expect(defaultKind(rules)).toBe('richtext');
    const type: RawType = { id: 't', name: 'T', fields: [] };
    expect(newSlotField(title, type)).toEqual({ id: 'title', label: 'Title', kind: 'text', slot: 'title', required: true });
    // An optional slot gives an optional field.
    expect(newSlotField(rules, type).required).toBeUndefined();
  });

  it('normalises a field after its kind changes', () => {
    const f = normalizeField({ id: 'n', label: 'N', kind: 'art', range: [1, 2], grow: 'x', max: 30, required: false, help: '' }, VARIABLES);
    expect(f).toEqual({ id: 'n', label: 'N', kind: 'art' });
    expect(normalizeField({ id: 'k', label: 'K', kind: 'choice' }, VARIABLES).variable).toBe('kolor');
    expect(normalizeField({ id: 'k', label: 'K', kind: 'text', variable: 'kolor', grow: 'none', max: 3 }, VARIABLES)).toEqual({ id: 'k', label: 'K', kind: 'text', grow: 'none' });
  });

  it('colours a zone by a variable, adding the choice field it needs', () => {
    const type: RawType = { id: 'kabel', name: 'Kabel', fields: [{ id: 'numer', label: 'Numer', kind: 'number', slot: 'title' }] };
    setZoneColor(type, 'band', 'kolor', VARIABLES);
    expect(type.colorBy).toEqual({ band: 'kolor' });
    expect(type.fields[1]).toEqual({ id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true });
    // Once is enough.
    expect(ensureChoiceField(type, 'kolor', VARIABLES)).toBe(type.fields[1]);
    setZoneColor(type, 'band', null, VARIABLES);
    expect(type.colorBy).toBeUndefined();
    expect(type.fields).toHaveLength(2);
  });

  it('drops slots and colour targets the new design does not have', () => {
    const type: RawType = {
      id: 't',
      name: 'T',
      designs: { podstawowy: 'a' },
      fields: [
        { id: 'nazwa', label: 'Nazwa', kind: 'text', slot: 'title' },
        { id: 'efekt', label: 'Efekt', kind: 'richtext', slot: 'body' },
        { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor' },
      ],
      colorBy: { band: 'kolor', frame: 'kolor' },
    };
    const lost = retargetType(type, [{ slot: 'title', accepts: ['text'] }], ['band']);
    expect(lost).toEqual(['Efekt']);
    expect(type.fields[1]!.slot).toBeUndefined();
    expect(type.colorBy).toEqual({ band: 'kolor' });
    expect(fieldsWithoutSlot(type).map((f) => f.id)).toEqual(['efekt']);
  });

  it('makes variable values from a list, with colours from Polish colour names', () => {
    expect(valuesFromList('Niebieski, Żółty, czerwony, Mięta')).toEqual({
      niebieski: { label: 'Niebieski', color: '#1e5bb8' },
      zolty: { label: 'Żółty', color: '#e6b800' },
      czerwony: { label: 'czerwony', color: '#c62828' },
      mieta: { label: 'Mięta', color: '#888888' },
    });
    expect(guessColor('Zielona')).toBe('#2e7d32');
  });

  it('places slot boxes in percent of the rendered card', () => {
    expect(slotRect([0, 0, 63, 88], { width: 63, height: 88 }, 3, 'trim')).toEqual({ left: 0, top: 0, width: 100, height: 100 });
    const r = slotRect([0, 0, 63, 88], { width: 63, height: 88 }, 3, 'debug');
    expect(r.left).toBeCloseTo((3 / 69) * 100, 1);
    expect(r.width).toBeCloseTo((63 / 69) * 100, 1);
    expect(r.top).toBeCloseTo((3 / 94) * 100, 1);
  });
});

describe('game styles', () => {
  const game = (): RawGame =>
    rawGame(
      parse(`# gra
name: Kebab Wars
types:
  - id: kebab
    name: Kebab
    design: ramka   # wygląd
    fields: [{ id: nazwa, label: Nazwa, kind: text, slot: title }]
  - id: zeton
    name: Żeton
    fields: [{ id: liczba, label: Liczba, kind: number }]
`),
    );

  it('reads an old game.yaml in the current format: the default style has the design', () => {
    const raw = game();
    expect(Object.keys(raw)).toEqual(['name', 'styles', 'types']);
    expect(styleList(raw)).toEqual([{ id: 'podstawowy', label: 'Podstawowy' }]);
    // The legacy slot of a field is a binding of the style now.
    expect(raw.types![0]).toEqual({ id: 'kebab', name: 'Kebab', designs: { podstawowy: { design: 'ramka', bind: { title: 'nazwa' } } }, fields: [{ id: 'nazwa', label: 'Nazwa', kind: 'text' }] });
    expect(Object.keys(raw.types![0]!)).toEqual(['id', 'name', 'designs', 'fields']);
    expect(raw.types![1]!.designs).toBeUndefined();
  });

  it('adds a style, optionally starting from the designs of another', () => {
    const raw = game();
    expect(addStyle(raw, 'Anime', 'podstawowy')).toBe('anime');
    expect(raw.styles).toEqual({ podstawowy: { label: 'Podstawowy' }, anime: { label: 'Anime' } });
    const ramka = { design: 'ramka', bind: { title: 'nazwa' } };
    expect(raw.types![0]!.designs).toEqual({ podstawowy: ramka, anime: ramka });
    expect(addStyle(raw, 'Anime')).toBe('anime-2');
    expect(raw.types![0]!.designs).toEqual({ podstawowy: ramka, anime: ramka });
    expect(() => addStyle(raw, '  ')).toThrow(/nazwę stylu/);
    // Its result is a valid game.
    expect(parseGame(raw).ok).toBe(true);
  });

  it('renames a style (the id stays) and deletes one, never the last', () => {
    const raw = game();
    addStyle(raw, 'NeoTokyo', 'podstawowy');
    renameStyle(raw, 'neotokyo', 'Neo Tokyo');
    expect(styleList(raw)).toEqual([
      { id: 'podstawowy', label: 'Podstawowy' },
      { id: 'neotokyo', label: 'Neo Tokyo' },
    ]);
    deleteStyle(raw, 'podstawowy');
    expect(styleList(raw)).toEqual([{ id: 'neotokyo', label: 'Neo Tokyo' }]);
    expect(raw.types![0]!.designs).toEqual({ neotokyo: { design: 'ramka', bind: { title: 'nazwa' } } });
    expect(() => deleteStyle(raw, 'neotokyo')).toThrow(/co najmniej jeden styl/);
    expect(() => deleteStyle(raw, 'brak')).toThrow(/nie ma stylu/);
  });

  it('sets a type design per style and picks the remembered style while it exists', () => {
    const type: RawType = { id: 't', name: 'T', fields: [] };
    setTypeDesign(type, 'anime', 'a');
    expect(type.designs).toEqual({ anime: 'a' });
    setTypeDesign(type, 'anime', null);
    expect(type.designs).toBeUndefined();
    expect(pickStyle(['podstawowy', 'anime'], 'anime')).toBe('anime');
    expect(pickStyle(['podstawowy', 'anime'], 'usuniety')).toBe('podstawowy');
    expect(pickStyle(['podstawowy'], null)).toBe('podstawowy');
  });
});

describe('game sets', () => {
  it('lists the base game, every expansion and the workshop, with Polish labels', () => {
    expect(gameSets(undefined)).toEqual([
      { id: 'base', label: 'Gra podstawowa', name: 'Gra podstawowa' },
      { id: 'draft', label: 'Pracownia', name: 'Pracownia' },
    ]);
    const sets = gameSets({ zima: { label: 'Zima' }, lato: {} });
    expect(sets.map((s) => s.id)).toEqual(['base', 'expansion:zima', 'expansion:lato', 'draft']);
    expect(sets.map((s) => s.label)).toEqual(['Gra podstawowa', 'Dodatek: Zima', 'Dodatek: lato', 'Pracownia']);
    expect(setLabel(sets, 'expansion:zima')).toBe('Dodatek: Zima');
    expect(setLabel(sets, 'expansion:brak')).toBe('Dodatek: brak');
  });

  it('offers the moves to every other set', () => {
    const sets = gameSets({ zima: { label: 'Zima' } });
    expect(moveActions('base', sets)).toEqual([
      { set: 'expansion:zima', label: 'Przenieś do dodatku „Zima”' },
      { set: 'draft', label: 'Do pracowni' },
    ]);
    expect(moveActions('draft', sets).map((a) => a.label)).toEqual(['Przenieś do gry', 'Przenieś do dodatku „Zima”']);
  });

  it('counts elements by their set and cards by each card set', () => {
    const counts = setCounts([
      { set: 'base', counts: { base: 3, 'expansion:zima': 2, draft: 1 } },
      { counts: { base: 1 } },
      { set: 'draft', counts: { draft: 4 } },
      { set: 'expansion:zima', counts: {} },
    ]);
    expect(counts).toEqual({ base: { elements: 2, cards: 4 }, 'expansion:zima': { elements: 1, cards: 2 }, draft: { elements: 1, cards: 5 } });
    expect(inSets(undefined, new Set(['base']))).toBe(true);
    expect(inSets('draft', new Set(['base']))).toBe(false);
  });

  it('adds and deletes expansions and moves elements; base is not written, set follows kind', () => {
    const raw: RawGame = { name: 'Gra', styles: { podstawowy: { label: 'Podstawowy' } }, variables: {}, types: [{ id: 'kabel', name: 'Kabel', kind: 'cards', fields: [] }] };
    expect(addExpansion(raw, 'Zimowy dodatek')).toBe('expansion:zimowy-dodatek');
    expect(addExpansion(raw, 'Zimowy dodatek')).toBe('expansion:zimowy-dodatek-2');
    expect(Object.keys(raw)).toEqual(['name', 'styles', 'expansions', 'variables', 'types']);
    expect(raw.expansions).toEqual({ 'zimowy-dodatek': { label: 'Zimowy dodatek' }, 'zimowy-dodatek-2': { label: 'Zimowy dodatek' } });
    expect(() => addExpansion(raw, ' ')).toThrow(/nazwę/);
    const t = raw.types![0]!;
    setTypeSet(t, 'expansion:zimowy-dodatek');
    expect(Object.keys(t)).toEqual(['id', 'name', 'kind', 'set', 'fields']);
    setTypeSet(t, 'draft');
    expect(t.set).toBe('draft');
    setTypeSet(t, 'base');
    expect(t.set).toBeUndefined();
    deleteExpansion(raw, 'expansion:zimowy-dodatek-2');
    deleteExpansion(raw, 'expansion:zimowy-dodatek');
    expect(raw.expansions).toBeUndefined();
    expect(() => deleteExpansion(raw, 'expansion:brak')).toThrow(/dodatku/);
    expect(parseGame({ ...raw, types: [{ id: 'kabel', name: 'Kabel', fields: [{ id: 'nazwa', label: 'Nazwa', kind: 'text' }] }] }).ok).toBe(true);
  });
});

describe('pasting rows', () => {
  const fields = [
    { id: 'nazwa', label: 'Nazwa', kind: 'text' as const },
    { id: 'numer', label: 'Numer', kind: 'number' as const },
    { id: 'kolor', label: 'Kolor', kind: 'choice' as const },
  ];
  const choices = { kolor: [{ key: 'zolty', label: 'Żółty' }, { key: 'czerwony', label: 'Czerwony' }] };

  it('takes columns in field order without a header', () => {
    const r = parsePastedRows('Nożyce\t3\tŻółty\nKlucz\t4\tczerwony\n', fields, choices);
    expect(r.rows).toEqual([
      { nazwa: 'Nożyce', numer: '3', kolor: 'zolty' },
      { nazwa: 'Klucz', numer: '4', kolor: 'czerwony' },
    ]);
    expect(r.problems).toEqual([]);
  });

  it('reads a header row (labels, ids, copies) and other separators', () => {
    const r = parsePastedRows('Kolor;nazwa;Kopie;Coś\nzolty;Nożyce;2;x\n', fields, choices);
    expect(r.columns).toEqual(['kolor', 'nazwa', 'count', '?3']);
    expect(r.rows).toEqual([{ kolor: 'zolty', nazwa: 'Nożyce' }]);
    expect(r.counts).toEqual([2]);
    expect(r.problems).toEqual(['Kolumna „Coś” nie pasuje do żadnego pola; pomijam ją.']);
  });

  it('reports an empty paste', () => {
    expect(parsePastedRows('  \n', fields).problems).toEqual(['Wklej co najmniej jeden wiersz.']);
  });
});

describe('job targets („Otwórz”)', () => {
  const games = { 'bomb-busters': ['kabel', 'wyposazenie'] };
  it('opens a game, a type, a deck or a design', () => {
    expect(jobTarget(['games/bomb-busters/game.yaml'])).toEqual({ hash: '#/game/bomb-busters', label: 'grę' });
    expect(jobTarget(['decks/bomb-busters-kabel/deck.yaml'], {}, games)).toEqual({ hash: '#/game/bomb-busters/element/kabel', label: 'karty' });
    expect(jobTarget(['decks/x-y/deck.yaml'], { game: 'x', type: 'y' })).toEqual({ hash: '#/game/x/element/y', label: 'karty' });
    expect(jobTarget(['decks/demo/art/smok.png'])).toEqual({ hash: '#/deck/demo', label: 'talię' });
    expect(jobTarget(['templates/ramka/template.yaml', 'templates/ramka/frame.svg'])).toEqual({ hash: '#/template/ramka', label: 'wygląd' });
    expect(jobTarget([])).toBeUndefined();
    expect(typeOfDeck('bomb-busters-kabel', games)).toEqual({ game: 'bomb-busters', type: 'kabel' });
    expect(typeOfDeck('bomb-busters-inne', games)).toBeUndefined();
  });
});

describe('moving cards', () => {
  it('moves a card with its comment', () => {
    const doc = parseDeck('cards:\n  - id: a\n  # komentarz b\n  - id: b\n  - id: c\n');
    expect(moveCard(doc, 1, 0)).toBe(0);
    expect(cardIds(doc)).toEqual(['b', 'a', 'c']);
    expect(moveCard(doc, 0, 9)).toBe(2);
    expect(cardIds(doc)).toEqual(['a', 'c', 'b']);
    expect(doc.toString()).toContain('# komentarz b');
  });
});

describe('studio routes', () => {
  it('parses the current hashes', () => {
    expect(parseHash('')).toEqual({ route: { view: 'home' } });
    expect(parseHash('#/')).toEqual({ route: { view: 'home' } });
    expect(parseHash('#/?design=ramka')).toEqual({ route: { view: 'home', design: 'ramka' } });
    expect(parseHash('#/designs?generate=photo')).toEqual({ route: { view: 'designs', generate: 'photo' } });
    expect(parseHash('#/designs?generate=x')).toEqual({ route: { view: 'designs' } });
    expect(parseHash('#/designs?generate=description&style=Neo%20Tokyo')).toEqual({ route: { view: 'designs', generate: 'description', style: 'Neo Tokyo' } });
    expect(parseHash('#/designs?style=Anime')).toEqual({ route: { view: 'designs' } });
    expect(parseHash('#/game/bb')).toEqual({ route: { view: 'game', game: 'bb', tab: 'elements' } });
    expect(parseHash('#/game/bb/')).toEqual({ route: { view: 'game', game: 'bb', tab: 'elements' } });
    expect(parseHash('#/game/bb/gallery')).toEqual({ route: { view: 'game', game: 'bb', tab: 'gallery' } });
    expect(parseHash('#/game/bb/export')).toEqual({ route: { view: 'game', game: 'bb', tab: 'export' } });
    expect(parseHash('#/game/bb/settings')).toEqual({ route: { view: 'game', game: 'bb', tab: 'settings' } });
    expect(parseHash('#/game/bb/new-element?design=ramka')).toEqual({ route: { view: 'new-element', game: 'bb', design: 'ramka' } });
    expect(parseHash('#/game/bb/new-element?set=expansion%3Azima')).toEqual({ route: { view: 'new-element', game: 'bb', set: 'expansion:zima' } });
    expect(parseHash('#/game/bb/element/kabel')).toEqual({ route: { view: 'element', game: 'bb', element: 'kabel', tab: 'data' } });
    expect(parseHash('#/game/bb/element/kabel/fields')).toEqual({ route: { view: 'element', game: 'bb', element: 'kabel', tab: 'fields' } });
    expect(parseHash('#/game/bb/element/kabel/look')).toEqual({ route: { view: 'element', game: 'bb', element: 'kabel', tab: 'look' } });
    expect(parseHash('#/deck/moja%20talia')).toEqual({ route: { view: 'deck', deck: 'moja talia' } });
    expect(parseHash('#/deck/demo/form')).toEqual({ route: { view: 'deck', deck: 'demo', form: true } });
    expect(routeHash({ view: 'deck', deck: 'demo', form: true })).toBe('#/deck/demo/form');
    expect(parseHash('#/deck/demo/gallery')).toEqual({ route: { view: 'deck', deck: 'demo', gallery: true } });
    expect(routeHash({ view: 'deck', deck: 'demo', gallery: true })).toBe('#/deck/demo/gallery');
    expect(parseHash('#/deck/%E0')).toEqual({ route: { view: 'deck', deck: '%E0' } });
    expect(parseHash('#/templates')).toEqual({ route: { view: 'templates' } });
    expect(parseHash('#/template/ramka')).toEqual({ route: { view: 'template', template: 'ramka' } });
    expect(parseHash('#/cokolwiek')).toEqual({ route: { view: 'home' } });
  });

  it('rewrites the hashes of the earlier studio to the current ones', () => {
    expect(parseHash('#/games')).toEqual({ route: { view: 'home' }, redirect: '#/' });
    expect(parseHash('#/games?design=ramka')).toEqual({ route: { view: 'home', design: 'ramka' }, redirect: '#/?design=ramka' });
    expect(parseHash('#/game/bb/new-type?design=ramka').redirect).toBe('#/game/bb/new-element?design=ramka');
    expect(parseHash('#/game/bb/type/kabel')).toEqual({ route: { view: 'element', game: 'bb', element: 'kabel', tab: 'fields' }, redirect: '#/game/bb/element/kabel/fields' });
    expect(parseHash('#/game/bb/type/kabel/cards')).toEqual({ route: { view: 'element', game: 'bb', element: 'kabel', tab: 'data' }, redirect: '#/game/bb/element/kabel' });
    expect(parseHash('#/game/bb/export').redirect).toBeUndefined();
  });

  it('round-trips hashes', () => {
    const routes: Route[] = [
      { view: 'home' },
      { view: 'home', design: 'a b' },
      { view: 'designs' },
      { view: 'designs', generate: 'description' },
      { view: 'designs', generate: 'description', style: 'Neo Tokyo' },
      { view: 'game', game: 'g', tab: 'elements' },
      { view: 'game', game: 'g', tab: 'gallery' },
      { view: 'new-element', game: 'g' },
      { view: 'new-element', game: 'g', design: 'x/y' },
      { view: 'new-element', game: 'g', set: 'draft' },
      { view: 'new-element', game: 'g', design: 'x', set: 'expansion:zima' },
      { view: 'element', game: 'g', element: 'e', tab: 'data' },
      { view: 'element', game: 'g', element: 'e', tab: 'look' },
      { view: 'deck', deck: 'd?x' },
      { view: 'template', template: 't' },
    ];
    for (const r of routes) expect(parseHash(routeHash(r)).route).toStrictEqual(r);
    expect(elementHash('bb', 'kabel', 'fields')).toBe('#/game/bb/element/kabel/fields');
    expect(gameHash('bb', 'gallery')).toBe('#/game/bb/gallery');
    expect(newElementHash('bb')).toBe('#/game/bb/new-element');
    expect(newElementHash('bb', undefined, 'base')).toBe('#/game/bb/new-element?set=base');
  });

  it('names the element kinds in Polish', () => {
    expect(elementKindLabel(undefined)).toBe('Karty');
    expect(elementKindLabel('tokens')).toBe('Żetony');
    expect(elementKindLabel('board')).toBe('Plansza');
    expect(elementKindLabel('other')).toBe('Inne');
  });
});

describe('type preview compiled in the browser', () => {
  it('builds the derived template the server would build', async () => {
    const lib = new Library([
      { path: 'templates/bb/template.yaml', origin: 'public', text: DESIGN },
      { path: 'templates/bb/frame.svg', origin: 'public', text: SVG, url: '/templates/bb/frame.svg' },
      { path: 'templates/bb/plate.svg', origin: 'public', text: SVG, url: '/templates/bb/plate.svg' },
      { path: 'templates/bb/masks/band.svg', origin: 'public', text: SVG, url: '/templates/bb/masks/band.svg' },
    ]);
    const design = await loadDesign(lib, 'bb');
    const parsed = parseGame({
      name: 'Bomb Busters',
      variables: VARIABLES,
      types: [
        {
          id: 'kabel',
          name: 'Kabel',
          design: 'bb',
          fields: [
            { id: 'numer', label: 'Numer', kind: 'number', slot: 'title', required: true, grow: 'x' },
            { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true },
          ],
          colorBy: { band: 'kolor' },
        },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'));
    const { template, dropped } = await compileInBrowser(lib, 'bomb-busters', parsed.game, parsed.game.types[0]!, design);
    expect(template.id).toBe('bomb-busters-kabel');
    expect(dropped).toEqual(['value', 'rules']);
    expect(template.def.varsBy.kolor?.czerwony).toEqual({ band: '#c62828' });
    const plate = template.layers.find((l) => l.id === 'plate')!;
    expect(plate.follow?.layer).toBe('title');
    // The source design is untouched.
    expect(lib.has('templates/bomb-busters-kabel/template.yaml')).toBe(false);
  });
});

function parseDesignLayers() {
  // designSlots needs validated layers (ids, defaults): use the schema through parseYaml.
  const raw = parse(DESIGN) as { layers: Record<string, unknown>[] };
  return raw.layers.map((l) => ({ optional: false, when: undefined, ...l })) as never;
}
