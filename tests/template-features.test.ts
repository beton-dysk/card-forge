import { describe, expect, it } from 'vitest';
import { checkCard, presetVars, resolveSrc, rowPlateBox, templateFields } from '../src/fields.ts';
import { Library } from '../src/library.ts';
import { loadDeck, loadDeckWithTemplate, loadTemplate, validateDeck } from '../src/loader.ts';
import { RowLayerSchema, TemplateSchema } from '../src/schema.ts';

const TEMPLATE = `
fonts: [{ family: Oswald }]
vars: { accent: grey, band: white }
varsBy:
  category:
    military: { accent: "#b33", band: "#fdd" }
    science: { accent: "#3a3" }
  age:
    3: { band: black }
styles:
  body: { font: Oswald, size: 8 }
layers:
  - { id: frame, type: image, src: "frames/{category}.svg", box: [0, 0, 63, 88] }
  - { id: corner, type: image, src: "corners/{category}-{age}.svg", box: [0, 0, 5, 5], when: age }
  - { id: title, type: text, field: name, style: body, box: [5, 5, 50, 10] }
  - { id: cost, type: row, field: cost, direction: vertical, box: [2, 10, 6, 40], plate: { color: "#eee", radius: 1, padding: 0.5 }, when: cost }
`;

function lib(deck: string, template = TEMPLATE) {
  const files: Record<string, string> = {
    'templates/t/template.yaml': template,
    'templates/t/frames/military.svg': '<svg id="m"/>',
    'templates/t/frames/science.svg': '<svg/>',
    'templates/t/frames/notes.txt': '',
    'templates/t/frames/sub/military.svg': '<svg/>',
    'templates/t/corners/military-3.svg': '<svg/>',
    'icons/coin.svg': '<svg/>',
    'decks/d/deck.yaml': deck,
  };
  return new Library(Object.entries(files).map(([path, text]) => ({ path, origin: 'public' as const, text })));
}

describe('varsBy presets', () => {
  const varsBy = TemplateSchema.parse({
    layers: [{ type: 'text', field: 'name', style: 's', box: [0, 0, 1, 1] }],
    styles: { s: { font: 'X', size: 8 } },
    fonts: [{ family: 'X' }],
    vars: { accent: 'grey', band: 'white' },
    varsBy: { category: { military: { accent: '#b33', band: '#fdd' } }, age: { 3: { band: 'black' } } },
  }).varsBy;

  it('picks vars by the card field value, later fields winning', () => {
    expect(presetVars(varsBy, { category: 'military' })).toEqual({ vars: { accent: '#b33', band: '#fdd' }, warnings: [] });
    expect(presetVars(varsBy, { category: 'military', age: 3 }).vars).toEqual({ accent: '#b33', band: 'black' });
    expect(presetVars(varsBy, {})).toEqual({ vars: {}, warnings: [] });
  });

  it('falls back to template vars with a warning for unknown values', () => {
    expect(presetVars(varsBy, { category: 'trade' })).toEqual({
      vars: {},
      warnings: ['varsBy.category: no preset for "trade" (presets: military); template vars used'],
    });
    // Object keys like "constructor" are not presets.
    expect(presetVars(varsBy, { category: 'constructor' }).warnings).toHaveLength(1);
  });

  it('counts varsBy fields as used but never required', () => {
    const layers = [{ type: 'text', field: 'name', style: 's', box: [0, 0, 1, 1], rotate: 0, opacity: 1, optional: false, id: 't' }] as never;
    expect(templateFields(layers, varsBy).get('category')).toEqual({ kinds: new Set(['preset']), required: false });
    expect(checkCard(layers, { name: 'A', category: 'military' }, { varsBy }).unknownFields).toEqual([]);
    expect(checkCard(layers, { name: 'A', category: 'military' }).unknownFields).toEqual(['category']);
    expect(checkCard(layers, { name: 'A' }, { varsBy }).missingFields).toEqual([]);
  });

  it('is validated: preset var names must exist in template vars', async () => {
    const bad = TEMPLATE.replace('science: { accent: "#3a3" }', 'science: { accent: "#3a3", glow: red }');
    const l = lib('template: t\ncards:\n  - { id: a, name: A, category: science }\n', bad);
    const deck = await loadDeck(l, 'd');
    expect(validateDeck(l, deck, await loadTemplate(l, 't'))).toEqual([
      { path: 'varsBy.category.science.glow', message: 'template t has no var "glow" (declare it in vars)' },
    ]);
  });

  it('rejects malformed varsBy in the template', () => {
    const r = TemplateSchema.safeParse({ layers: [{ type: 'image', src: 'x.svg', box: [0, 0, 1, 1] }], varsBy: { category: { a: { 'bad name': 1 } } } });
    expect(r.success).toBe(false);
  });
});

describe('{field} placeholders in image src', () => {
  it('resolves placeholders from the card', () => {
    expect(resolveSrc('frames/{category}.svg', { category: 'military' })).toEqual({ src: 'frames/military.svg', missing: [] });
    expect(resolveSrc('c/{category}-{age}.svg', { category: 'x', age: 2 })).toEqual({ src: 'c/x-2.svg', missing: [] });
    expect(resolveSrc('frames/{category}.svg', {}).missing).toEqual(['category']);
    expect(resolveSrc('frames/{category}.svg', { category: '../x' }).missing).toEqual(['category']);
  });

  it('preloads every file matching the pattern, keyed by the resolved src', async () => {
    const t = await loadTemplate(lib('template: t\ncards: [{ id: a }]\n'), 't');
    expect([...t.images.keys()].sort()).toEqual(['corners/military-3.svg', 'frames/military.svg', 'frames/science.svg']);
    expect(t.images.get('frames/military.svg')).toMatchObject({ url: '/templates/t/frames/military.svg', svg: '<svg id="m"/>' });
  });

  it('makes placeholder fields required (unless the layer is conditional) and reports missing files', async () => {
    const l = lib(`
template: t
cards:
  - { id: ok, name: A, category: military, age: 3, cost: [coin, coin] }
  - { id: nofile, name: B, category: trade }
  - { id: nocorner, name: C, category: science, age: 1 }
  - { id: missing, name: D }
`);
    const deck = await loadDeck(l, 'd');
    expect(validateDeck(l, deck, await loadTemplate(l, 't'))).toEqual([
      { path: 'cards[1].category (nofile)', message: 'image not found: templates/t/frames/trade.svg' },
      { path: 'cards[2].category (nocorner)', message: 'image not found: templates/t/corners/science-1.svg' },
      { path: 'cards[3].category (missing)', message: 'missing required field' },
    ]);
    await expect(loadDeckWithTemplate(l, 'd')).rejects.toThrow(/3 problems/);
  });

  it('rejects reserved keys as placeholders', () => {
    expect(TemplateSchema.safeParse({ layers: [{ type: 'image', src: 'x/{id}.svg', box: [0, 0, 1, 1] }] }).success).toBe(false);
  });
});

describe('row plate', () => {
  const row = (extra: object) =>
    RowLayerSchema.parse({ type: 'row', field: 'cost', box: [0, 0, 6, 40], plate: { color: '#eee', padding: 0.5 }, ...extra });

  it('fits a vertical plate to the items present', () => {
    const layer = row({ direction: 'vertical', gap: 1 });
    // Items are 6 mm (the box width), so 2 items take 13 mm and 5 items 34 mm, plus padding.
    expect(rowPlateBox(layer, 2)).toEqual([-0.5, -0.5, 7, 14]);
    expect(rowPlateBox(layer, 5)).toEqual([-0.5, -0.5, 7, 35]);
    expect(rowPlateBox(layer, 0)).toBeNull();
  });

  it('follows the row alignment and item size', () => {
    expect(rowPlateBox(row({ direction: 'vertical', gap: 1, align: 'end' }), 2)).toEqual([-0.5, 26.5, 7, 14]);
    expect(rowPlateBox(row({ direction: 'vertical', gap: 1, align: 'center', itemSize: 4 }), 3)).toEqual([0.5, 12.5, 5, 15]);
  });

  it('fits a horizontal plate', () => {
    const layer = RowLayerSchema.parse({ type: 'row', field: 'cost', box: [6, 80, 36, 5], gap: 0.8, plate: { color: 'red', radius: 1 } });
    expect(rowPlateBox(layer, 3)).toEqual([0, 0, 16.6, 5]);
    expect(rowPlateBox({ ...layer, align: 'center' }, 1)).toEqual([15.5, 0, 5, 5]);
    expect(rowPlateBox({ ...layer, plate: undefined }, 3)).toBeNull();
  });

  it('defaults radius and padding to 0 and needs a colour', () => {
    expect(row({ plate: { color: 'red' } }).plate).toEqual({ color: 'red', radius: 0, padding: 0 });
    expect(RowLayerSchema.safeParse({ type: 'row', field: 'x', box: [0, 0, 1, 1], plate: { radius: 1 } }).success).toBe(false);
  });

  it('is accepted on rows of a template', async () => {
    const t = await loadTemplate(lib('template: t\ncards: [{ id: a }]\n'), 't');
    expect(t.layers.find((l) => l.id === 'cost')).toMatchObject({ plate: { color: '#eee', radius: 1, padding: 0.5 } });
  });
});
