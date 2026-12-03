import { describe, expect, it } from 'vitest';
import { backFileStem, backKeys, duplexBackPages, printLayout, printPages } from '../src/export/layout.ts';
import { Library } from '../src/library.ts';
import { loadBackTemplates, loadDeck, loadDeckWithTemplate, loadTemplate, resolveBack, validateDeck } from '../src/loader.ts';
import { DeckSchema } from '../src/schema.ts';

const FRONT = `
fonts: [{ family: Oswald }]
styles:
  body: { font: Oswald, size: 8 }
layers:
  - { id: title, type: text, field: name, style: body, box: [5, 5, 50, 10] }
  - { id: age, type: text, field: age, style: body, box: [5, 20, 50, 10], optional: true }
`;

// A back template that shows the card's age (required) and nothing else of the card.
const AGE_BACK = `
fonts: [{ family: Oswald }]
vars: { tint: grey }
varsBy: { age: { I: { tint: brown }, II: { tint: silver } } }
styles:
  big: { font: Oswald, size: 20 }
layers:
  - { id: age, type: text, field: age, style: big, box: [5, 30, 53, 20] }
`;

function lib(deck: string, extra: Record<string, string> = {}) {
  const files = {
    'templates/front/template.yaml': FRONT,
    'templates/age-back/template.yaml': AGE_BACK,
    'decks/d/deck.yaml': deck,
    'decks/d/back.png': '',
    'decks/d/guild.png': '',
    ...extra,
  };
  return new Library(Object.entries(files).map(([path, text]) => ({ path, origin: 'public' as const, text })));
}

describe('card backs', () => {
  const DECK = `
template: front
back: back.png
cards:
  - { id: a, name: A, age: I }
  - { id: b, name: B, age: II, back: age-back }
  - { id: c, name: C, back: guild.png }
`;

  it('lets a card override the deck back, and defaults.back override the deck back', async () => {
    const deck = await loadDeck(lib(DECK), 'd');
    expect(deck.back).toBe('back.png');
    expect(deck.cards.map((c) => deck.backOf(c))).toEqual(['back.png', 'age-back', 'guild.png']);

    const withDefault = await loadDeck(lib(`${DECK}defaults: { back: age-back }\n`), 'd');
    expect(withDefault.back).toBe('age-back');
    expect(withDefault.cards.map((c) => withDefault.backOf(c))).toEqual(['age-back', 'age-back', 'guild.png']);

    const none = await loadDeck(lib('template: front\ncards:\n  - { id: a, name: A }\n'), 'd');
    expect([none.back, none.backOf(none.cards[0]!)]).toEqual([undefined, undefined]);
  });

  it('does not treat back as a data field', async () => {
    const l = lib(DECK);
    const deck = await loadDeck(l, 'd');
    expect(validateDeck(l, deck, await loadTemplate(l, 'front'))).toEqual([]);
  });

  it('substitutes {style} in card backs', async () => {
    const l = lib(
      `template: front
styles: { day: {}, night: {} }
cards:
  - { id: a, name: A, back: "backs/{style}.png" }
`,
      { 'decks/d/backs/day.png': '', 'decks/d/backs/night.png': '' },
    );
    const deck = await loadDeck(l, 'd', { style: 'night' });
    expect(deck.backOf(deck.cards[0]!)).toBe('backs/night.png');
    await expect(loadDeckWithTemplate(l, 'd')).resolves.toBeDefined();
  });

  it('resolves a back to a template or an image', async () => {
    const l = lib(DECK);
    const deck = await loadDeck(l, 'd');
    expect(resolveBack(l, deck, 'age-back')).toEqual({ kind: 'template', id: 'age-back' });
    expect(resolveBack(l, deck, 'guild.png')).toEqual({ kind: 'image', path: 'decks/d/guild.png', url: '/decks/d/guild.png' });
    expect(resolveBack(l, deck, 'https://example.org/b.png')).toMatchObject({ kind: 'image', url: 'https://example.org/b.png' });
    expect(resolveBack(l, deck, 'nope.png')).toBeNull();
    expect([...(await loadBackTemplates(l, deck)).keys()]).toEqual(['age-back']);
  });

  it('checks back templates against the card data and reports unknown backs', async () => {
    const l = lib(`
template: front
defaults: { back: age-back }
cards:
  - { id: a, name: A, age: I }
  - { id: b, name: B }
  - { id: c, name: C, back: missing.png }
`);
    const deck = await loadDeck(l, 'd');
    const template = await loadTemplate(l, 'front');
    // Without back templates, backs are not checked.
    expect(validateDeck(l, deck, template)).toEqual([]);
    expect(validateDeck(l, deck, template, await loadBackTemplates(l, deck))).toEqual([
      // Fields the back template does not use (name) are fine; its required field is not.
      { path: 'cards[1].age (b)', message: 'missing required field (back template age-back)' },
      { path: 'cards[2].back (c)', message: '"missing.png" is neither a template id nor an image in decks/d/' },
    ]);
    await expect(loadDeckWithTemplate(l, 'd')).rejects.toThrow(/2 problems/);
    // A wrong deck-level back is reported once.
    const bad = lib('template: front\nback: nope\ncards:\n  - { id: a, name: A }\n  - { id: b, name: B }\n');
    await expect(loadDeckWithTemplate(bad, 'd')).rejects.toThrow('back: "nope" is neither a template id nor an image in decks/d/');
  });

  it('validates defaults.back', () => {
    const r = DeckSchema.safeParse({ template: 'front', defaults: { back: 3 }, cards: [{ id: 'a' }] });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.path).toEqual(['defaults', 'back']);
  });
});

describe('back keys', () => {
  it('names one back file per distinct back', () => {
    expect(backKeys([{ spec: 'back.png', signature: 'x' }, { spec: 'back.png', signature: 'x' }])).toEqual(['back', 'back']);
    expect(
      backKeys([
        { spec: 'art/guild.png', signature: 'image:guild' },
        { spec: 'age-back', signature: 'age:I' },
        { spec: 'age-back', signature: 'age:II' },
        { spec: 'age-back', signature: 'age:I' },
        { spec: null, signature: 'placeholder' },
      ]),
    ).toEqual(['guild', 'age-back-1', 'age-back-2', 'age-back-1', 'placeholder']);
    // Two images with the same file name in different directories stay apart.
    expect(backKeys([{ spec: 'a/x.png', signature: '1' }, { spec: 'b/x.png', signature: '2' }])).toEqual(['x-1', 'x-2']);
    // A back literally named like a numbered key still gets its own key.
    expect(
      backKeys([
        { spec: 'a/x.png', signature: '1' },
        { spec: 'b/x.png', signature: '2' },
        { spec: 'x-1.png', signature: '3' },
        { spec: 'a/x.png', signature: '1' },
      ]),
    ).toEqual(['x-1', 'x-2', 'x-1-2', 'x-1']);
  });

  it('uses back.png for a single back, else back-<key>.png', () => {
    expect(backFileStem('guild', 1)).toBe('back');
    expect(backFileStem('guild', 2)).toBe('back-guild');
  });
});

describe('duplex back pages', () => {
  it('mirrors every card left to right so fronts and backs line up after a long-edge flip', () => {
    const layout = printLayout({ width: 63, height: 88 }, 'A4', 0);
    const [front] = printPages(['a', 'b', 'c', 'd'], layout);
    const [back] = duplexBackPages([front!], layout, (id) => `@back:${id}`);
    expect(back!.cards).toEqual([
      { id: '@back:a', x: 136.5, y: 16.5 },
      { id: '@back:b', x: 73.5, y: 16.5 },
      { id: '@back:c', x: 10.5, y: 16.5 },
      { id: '@back:d', x: 136.5, y: 104.5 },
    ]);
    // Flipping the back page around the vertical centre line puts each back on its front.
    for (const [i, c] of front!.cards.entries()) expect(210 - back!.cards[i]!.x - 63).toBeCloseTo(c.x, 6);
    const xs = (p: typeof front) => [...new Set(p!.marks.filter((m) => m.x1 === m.x2).map((m) => m.x1))].sort((a, b) => a - b);
    expect(xs(back)).toEqual([10.5, 73.5, 136.5, 199.5]);
  });

  it('mirrors bleed layouts too', () => {
    const layout = printLayout({ width: 63, height: 88 }, 'A4', 3);
    const [front] = printPages(['a'], layout);
    const [back] = duplexBackPages([front!], layout, () => 'x');
    expect(front!.cards[0]!.x + back!.cards[0]!.x + layout.cell.width).toBeCloseTo(210, 6);
  });
});
