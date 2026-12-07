import { describe, expect, it } from 'vitest';
import { templateFields } from '../src/fields.ts';
import { DeckSchema, TemplateSchema } from '../src/schema.ts';
import { parseYaml } from '../src/yaml.ts';
import { addCard, cardIds, deleteCard, duplicateCard, listToText, mergedCard, newDeckYaml, parseDeck, sampleCard, setCardValue, textToList, uniqueCardId, cardMatches, isNested, cellValue, sheetColumns, usedPictures } from '../studio/ui/deck-doc.ts';

const TEXT = `# Moja talia
name: Test
template: demo-equipment
defaults:
  kind: gear # domyślna ikona
  vars: { accent: red }
cards:
  - id: a # pierwsza
    name: Alfa
    text: Opis
  - { id: b, name: Beta }
`;

describe('deck document edits', () => {
  it('changes a field and keeps comments and flow style', () => {
    const doc = parseDeck(TEXT);
    setCardValue(doc, 0, 'name', 'Alfa 2');
    setCardValue(doc, 1, 'name', 'Beta 2');
    const out = doc.toString();
    expect(out).toContain('# Moja talia');
    expect(out).toContain('kind: gear # domyślna ikona');
    expect(out).toContain('- id: a # pierwsza');
    expect(out).toContain('name: Alfa 2');
    expect(out).toContain('{ id: b, name: Beta 2 }');
  });

  it('deletes a field with undefined and stores lists', () => {
    const doc = parseDeck(TEXT);
    setCardValue(doc, 0, 'text', undefined);
    setCardValue(doc, 0, 'cost', textToList('wire|2, bolt'));
    const card = (doc.toJS() as { cards: Record<string, unknown>[] }).cards[0]!;
    expect(card.text).toBeUndefined();
    expect(card.cost).toEqual(['wire|2', 'bolt']);
  });

  it('merges deck defaults like the loader', () => {
    const doc = parseDeck(TEXT);
    expect(mergedCard(doc, 0)).toEqual({ kind: 'gear', id: 'a', name: 'Alfa', text: 'Opis', vars: { accent: 'red' } });
  });

  it('adds, duplicates and deletes cards with unique ids', () => {
    const doc = parseDeck(TEXT);
    expect(uniqueCardId(doc, 'a')).toBe('a-2');
    const i = duplicateCard(doc, 0);
    expect(i).toBe(1);
    expect(cardIds(doc)).toEqual(['a', 'a-kopia', 'b']);
    addCard(doc, { id: uniqueCardId(doc, 'karta'), name: 'Nowa' });
    expect(cardIds(doc)).toEqual(['a', 'a-kopia', 'b', 'karta']);
    deleteCard(doc, 1);
    expect(cardIds(doc)).toEqual(['a', 'b', 'karta']);
    // The result is still a valid deck.
    expect(DeckSchema.safeParse(parseYaml('deck.yaml', doc.toString())).success).toBe(true);
    const single = parseDeck('template: t\ncards:\n  - id: x\n');
    expect(() => deleteCard(single, 0)).toThrow();
  });

  it('round-trips list fields through text', () => {
    expect(listToText(['bolt', { icon: 'wire', value: 2 }, 3])).toBe('bolt, wire|2, 3');
    expect(textToList(' bolt ,, wire|2, 3 ')).toEqual(['bolt', 'wire|2', 3]);
  });
});

describe('new deck from a template', () => {
  it('creates a valid deck.yaml with a sample card', () => {
    const template = TemplateSchema.parse({
      varsBy: { rarity: { common: { accent: '#000' }, rare: { accent: '#f00' } } },
      vars: { accent: '#000' },
      styles: { t: { font: 'Oswald', size: 8 } },
      fonts: [{ family: 'Oswald' }],
      layers: [
        { type: 'text', field: 'name', style: 't', box: [0, 0, 10, 10] },
        { type: 'icon', field: 'kind', box: [0, 0, 5, 5] },
        { type: 'text', field: 'flavor', style: 't', box: [0, 0, 10, 10], when: 'flavor' },
        { type: 'art', field: 'art', box: [0, 0, 10, 10] },
      ],
    });
    const card = sampleCard(templateFields(template.layers, template.varsBy), ['bolt'], template.varsBy);
    expect(card).toEqual({ id: 'karta-1', rarity: 'common', name: 'Nowa karta', kind: 'bolt' });
    const text = newDeckYaml({ id: 'moja', name: 'Moja talia', template: 'x', card });
    expect(text.startsWith('# Talia utworzona w studiu')).toBe(true);
    const deck = DeckSchema.parse(parseYaml('deck.yaml', text));
    expect(deck).toMatchObject({ name: 'Moja talia', template: 'x', lang: 'pl', cards: [{ id: 'karta-1', name: 'Nowa karta' }] });
  });
});

describe('deck sheet', () => {
  const text = `# keep me
template: t
defaults:
  kind: eye
cards:
  # first card
  - id: a
    name: Ała
    cost: [bolt] # price
    vars: { x: red }
  - id: b
    extra: 1
`;

  it('has a column for every template field and every key of the file', () => {
    expect(sheetColumns(parseDeck(text), ['name', 'art'])).toEqual(['id', 'count', 'name', 'art', 'kind', 'cost', 'extra']);
  });

  it('saves a list with repeated items, keeping flow style and comments', () => {
    const doc = parseDeck(text);
    setCardValue(doc, 0, 'cost', cellValue('bolt, bolt, wire|2', { list: true }));
    const out = doc.toString();
    expect(out).toContain('cost: [ bolt, bolt, wire|2 ] # price');
    expect(out).toContain('# keep me');
    expect(out).toContain('# first card');
  });

  it('turns cell text into values', () => {
    expect(cellValue('', { list: true })).toBeUndefined();
    expect(cellValue('  ', {})).toBeUndefined();
    expect(cellValue('3', { numeric: true })).toBe(3);
    expect(cellValue('3', {})).toBe('3');
  });

  it('keeps nested values out of the text cells', () => {
    expect(isNested(['bolt', { icon: 'wire', value: 2 }])).toBe(false);
    expect(isNested([{ effect: 'draw', amount: 2 }])).toBe(true);
    expect(isNested({ wire: 1 })).toBe(true);
  });

  it('filters cards by every word', () => {
    const card = mergedCard(parseDeck(text), 0);
    expect(cardMatches(card, 'ała BOLT')).toBe(true);
    expect(cardMatches(card, 'ała wire')).toBe(false);
  });
});

describe('deck art', () => {
  it('lists the pictures the deck uses, per style, and follows an assignment', () => {
    const doc = parseDeck('# talia\ntemplate: t\nback: art/rewers.png\ndefaults:\n  frame: ./art/rama.png\ncards:\n  - id: a\n    art: art/{style}/smok.png\n  - id: b\n');
    const used = usedPictures(doc, ['neo']);
    expect(used.has('art/rewers.png')).toBe(true);
    expect(used.has('art/rama.png')).toBe(true);
    expect(used.has('art/neo/smok.png')).toBe(true);
    expect(used.has('art/kot.png')).toBe(false);
    setCardValue(doc, 1, 'art', 'art/kot.png');
    expect(usedPictures(doc).has('art/kot.png')).toBe(true);
    expect(doc.toString()).toContain('# talia');
  });
});
