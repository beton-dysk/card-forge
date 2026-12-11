/**
 * Effect graphics (docs/studio.md, "Effect graphics"): an effect type's `graphic` turns card
 * data into icons and numbers, an `effects` layer shows them, and a design's picture slot
 * bound to an effects field becomes such a layer. Neutral example content only.
 */
import { describe, expect, it } from 'vitest';
import { checkCard } from '../src/fields.ts';
import { TemplateSchema, type Layer } from '../src/schema.ts';
import { parseGame, type GameDef } from '../src/game-schema.ts';
import { effectParts, flattenCard, graphicMarkup } from '../src/structured.ts';
import { autoBind, compileType, designSlots, effectTypesSpec, structuredSpec } from '../studio/server/game-compile.ts';

const GAME = {
  name: 'Osada testowa',
  variables: {
    zasob: { label: 'Zasoby', values: { coin: { label: 'Moneta' }, wood: { label: 'Drewno' }, stone: { label: 'Kamień' } } },
    symbol: { label: 'Symbole', values: { kolo: { label: 'Koło', icon: 'gear' }, oko: { label: 'Oko', icon: 'eye' } } },
    strona: { label: 'Strony', values: { left: { label: 'Lewa' }, right: { label: 'Prawa' } } },
  },
  effects: {
    produce: { label: 'Produkcja', params: [{ id: 'options', label: 'Warianty', kind: 'options', variable: 'zasob' }], text: 'Produkuje {options}.', graphic: '{options}' },
    shields: { label: 'Tarcze', params: [{ id: 'n', label: 'Ile', kind: 'number', default: 1 }], graphic: ':shield*{n}:' },
    points: { label: 'Punkty', params: [{ id: 'points', label: 'Punkty', kind: 'number' }], graphic: ':laurel|{points}:' },
    science: { label: 'Nauka', params: [{ id: 'symbol', label: 'Symbol', kind: 'choice', variable: 'symbol' }], graphic: '{symbol}' },
    discount: {
      label: 'Zniżka',
      params: [
        { id: 'sides', label: 'Strony', kind: 'choices', variable: 'strona' },
        { id: 'res', label: 'Zasoby', kind: 'choices', variable: 'zasob' },
      ],
      graphic: '[sides=left <-] {res} :coin|1: [sides=right ->]',
    },
    per: {
      label: 'Za każdy',
      params: [
        { id: 'what', label: 'Co', kind: 'choice', variable: 'zasob' },
        { id: 'coins', label: 'Monety', kind: 'number' },
        { id: 'both', label: 'obie strony', kind: 'flag' },
      ],
      graphic: '[both ↔] {what} → :coin|{coins}: ×{coins}',
    },
    note: { label: 'Uwaga', params: [{ id: 't', label: 'Treść', kind: 'text' }], text: 'Uwaga: {t}' },
  },
  types: [
    {
      id: 'budynek',
      name: 'Budynek',
      designs: { podstawowy: { design: 'osada', bind: { title: 'nazwa', effect: 'effects' } } },
      fields: [
        { id: 'nazwa', label: 'Nazwa', kind: 'text', required: true },
        { id: 'effects', label: 'Efekty', kind: 'effects' },
      ],
    },
  ],
};

const game = (): GameDef => {
  const r = parseGame(structuredClone(GAME));
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.game;
};

const types = () => effectTypesSpec(game());
const draw = (type: string, params: Record<string, unknown>) => graphicMarkup(types()[type]!, { type, ...params });

describe('graphicMarkup', () => {
  it('repeats produced resources, separates alternatives and keeps coins numbered', () => {
    expect(draw('produce', { options: [{ wood: 2 }, { stone: 1 }] })).toBe(':wood: :wood: / :stone:');
    expect(draw('produce', { options: [{ coin: 3 }] })).toBe(':coin|3:');
  });

  it('repeats an icon, shows a number on it, and follows the data', () => {
    expect(draw('shields', { n: 3 })).toBe(':shield: :shield: :shield:');
    expect(draw('shields', {})).toBe(':shield:');
    expect(draw('shields', { n: 12 })).toBe(':shield|12:');
    expect(draw('points', { points: 3 })).toBe(':laurel|3:');
    expect(draw('points', { points: 7 })).toBe(':laurel|7:');
    expect(draw('science', { symbol: 'kolo' })).toBe(':gear:');
    expect(draw('science', { symbol: 'oko' })).toBe(':eye:');
  });

  it('shows conditional parts and arrows', () => {
    expect(draw('discount', { sides: ['left'], res: ['wood', 'stone'] })).toBe(':arrow-left: :wood: :stone: :coin|1:');
    expect(draw('discount', { sides: ['left', 'right'], res: ['wood'] })).toBe(':arrow-left: :wood: :coin|1: :arrow-right:');
    expect(draw('per', { what: 'wood', coins: 2, both: true })).toBe(':arrow-both: :wood: :arrow-right: :coin|2: ×2');
    // A missing value drops what needs it.
    expect(draw('per', { what: 'wood' })).toBe(':wood: :arrow-right: :coin:');
  });

  it('falls back to the text for an effect without a graphic', () => {
    const spec = { kind: 'effects' as const, types: types() };
    expect(effectParts(spec, [{ type: 'shields', n: 2 }, { type: 'note', t: 'raz' }, { type: 'nieznany' }])).toEqual([
      { graphic: true, markup: ':shield: :shield:' },
      { graphic: false, markup: 'Uwaga: raz' },
    ]);
    expect(effectParts(spec, 'zwykły tekst')).toEqual([{ graphic: false, markup: 'zwykły tekst' }]);
  });
});

describe('graphic in game.yaml', () => {
  it('reports unknown parameters and broken conditions in Polish', () => {
    const bad = structuredClone(GAME) as any;
    bad.effects.shields.graphic = ':shield*{ile}:';
    bad.effects.points.graphic = '[points :laurel:';
    const r = parseGame(bad);
    expect(r.ok).toBe(false);
    const problems = r.ok ? '' : r.problems.join('\n');
    expect(problems).toMatch(/grafika używa „ile”/);
    expect(problems).toMatch(/warunek w grafice/);
  });
});

const DESIGN = {
  name: 'Osada',
  size: { width: 63, height: 88 },
  fonts: [{ family: 'Source Sans 3', weight: 400 }],
  styles: { body: { font: 'Source Sans 3', weight: 400, size: 8 } },
  layers: [
    { id: 'title', type: 'text', field: 'title', style: 'body', box: [18, 4, 40, 8] },
    { id: 'effect', type: 'image', src: 'effects/{effect}.svg', box: [4, 4, 11, 11], fit: 'contain', when: 'effect' },
  ],
};

const design = (layers: unknown[] = DESIGN.layers) => {
  const raw = { ...DESIGN, layers };
  const def = TemplateSchema.parse(raw);
  return { id: 'osada', raw: raw as Record<string, unknown>, loaded: { def, layers: def.layers.map((l, i) => ({ ...l, id: l.id ?? `${l.type}-${i}` })) } } as unknown as Parameters<typeof compileType>[3];
};

describe('a picture slot bound to an effects field', () => {
  it.each([
    ['image', DESIGN.layers[1]],
    ['art', { id: 'effect', type: 'art', field: 'effect', box: [4, 4, 11, 11], optional: true }],
  ])('becomes an effects layer (%s)', (_, slot) => {
    const g = game();
    const d = design([DESIGN.layers[0], slot]);
    const compiled = compileType('osada', g, g.types[0]!, d, { id: 'podstawowy', label: 'Podstawowy' });
    expect(compiled.dropped).toEqual([]);
    const template = TemplateSchema.parse(compiled.template);
    expect(template.layers[1]).toMatchObject({ id: 'effect', type: 'effects', field: 'effects', style: 'body', box: [4, 4, 11, 11], when: 'effects' });
    expect(template.structured.effects).toEqual(structuredSpec(g, g.types[0]!).effects);

    // The list stays a list for the layer, and the check sees the drawn icons.
    const card = { id: 'a', nazwa: 'A', effects: [{ type: 'shields', n: 2 }, { type: 'science', symbol: 'oko' }] };
    const layers = template.layers as Layer[];
    expect(flattenCard(layers, template.structured, card).card.effects).toEqual(card.effects);
    const check = checkCard(layers, card, { structured: template.structured });
    expect(check).toMatchObject({ invalidFields: [], missingFields: [], unknownFields: [] });
    expect(check.iconsUsed).toEqual(['eye', 'shield']);
  });

  it('is offered by auto-bind when no text slot takes the effects', () => {
    const g = game();
    const type = g.types[0]!;
    expect(autoBind(type, designSlots(design().loaded)).bind.effect).toBe('effects');
    const withRules = design([...DESIGN.layers, { id: 'rules', type: 'richtext', field: 'rules', style: 'body', box: [5, 60, 53, 20] }]);
    // A slot named like the field wins; by role, the text slot comes first.
    const renamed = { ...type, fields: type.fields.map((f) => (f.id === 'effects' ? { ...f, id: 'dzialanie' } : f)) };
    expect(autoBind(renamed, designSlots(withRules.loaded)).bind).toMatchObject({ rules: 'dzialanie' });
    expect(autoBind(renamed, designSlots(withRules.loaded)).bind.effect).toBeUndefined();
  });
});
