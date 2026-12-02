import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CardForgeError } from '../src/errors.ts';
import { checkCard, rowEntries } from '../src/fields.ts';
import { Library } from '../src/library.ts';
import { loadDeck, loadDeckWithTemplate, loadTemplate, validateDeck } from '../src/loader.ts';
import { createNodeLibrary, privateDir } from '../src/node/library.ts';

const ROOT = join(import.meta.dirname, '..');

const TEMPLATE = `
fonts: [{ family: Oswald }]
vars: { accent: red }
styles:
  body: { font: Oswald, size: 8 }
layers:
  - { id: title, type: text, field: name, style: body, box: [5, 5, 50, 10] }
  - { id: rules, type: richtext, field: text, style: body, box: [5, 20, 50, 30] }
  - { id: art, type: art, field: art, box: [0, 0, 10, 10], optional: true }
  - { id: cost, type: row, field: cost, box: [0, 80, 30, 5], when: cost }
  - { id: kind, type: icon, field: kind, box: [50, 5, 5, 5], when: kind }
`;

function lib(deck: string, extra: Record<string, string> = {}) {
  const files = {
    'templates/t/template.yaml': TEMPLATE,
    'icons/bolt.svg': '<svg/>',
    'icons/wire.svg': '<svg/>',
    'decks/d/deck.yaml': deck,
    'decks/d/art/a.png': '',
    ...extra,
  };
  return new Library(Object.entries(files).map(([path, text]) => ({ path, origin: 'public' as const, text })));
}

describe('deck loading', () => {
  it('applies defaults and merges vars', async () => {
    const l = lib(`
template: t
defaults: { name: Default, vars: { accent: blue } }
cards:
  - { id: a, text: x }
  - { id: b, name: Own, text: y, count: 3, vars: { accent: green } }
`);
    const deck = await loadDeck(l, 'd');
    expect(deck.lang).toBe('pl');
    expect(deck.cards[0]).toMatchObject({ id: 'a', name: 'Default', count: 1, vars: { accent: 'blue' } });
    expect(deck.cards[1]).toMatchObject({ id: 'b', name: 'Own', count: 3, vars: { accent: 'green' } });
    expect(deck.resolveAsset('art/a.png')).toBe('/decks/d/art/a.png');
    expect(deck.resolveAsset('https://example.org/x.png')).toBe('https://example.org/x.png');
  });

  it('rejects duplicate card ids and bad field values', async () => {
    const err = await loadDeck(lib('template: t\ncards:\n  - { id: a, text: { x: 1 } }\n  - { id: a, text: y }\n'), 'd').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardForgeError);
    expect((err as CardForgeError).problems).toEqual([
      { path: 'cards[0].text', message: 'field values must be text, numbers, booleans or lists' },
      { path: 'cards[1].id', message: 'duplicate card id "a" (also cards[0])' },
    ]);
  });

  it('validates cards against the fields the template uses', async () => {
    const l = lib(`
template: t
cards:
  - { id: ok, name: A, text: "Zyskaj :bolt:", cost: [bolt, "wire|2"], art: art/a.png, kind: bolt }
  - { id: bad, text: ":nope: x", colour: red, cost: "3", art: art/missing.png, kind: Bad Icon, vars: { nope: 1 } }
`);
    const deck = await loadDeck(l, 'd');
    const template = await loadTemplate(l, 't');
    const problems = validateDeck(l, deck, template);
    expect(problems).toEqual([
      { path: 'cards[1].name (bad)', message: 'missing required field' },
      { path: 'cards[1].colour (bad)', message: 'unknown field (template t does not use it)' },
      { path: 'cards[1].cost (bad)', message: 'must be a list' },
      { path: 'cards[1].kind (bad)', message: 'must be an icon name' },
      { path: 'cards[1] (bad)', message: 'unknown icon "nope"' },
      { path: 'cards[1].art (bad)', message: 'art not found: decks/d/art/missing.png' },
      { path: 'cards[1].vars.nope (bad)', message: 'template t has no var "nope"' },
    ]);
    await expect(loadDeckWithTemplate(l, 'd')).rejects.toThrow(/decks\/d\/deck.yaml: 7 problems/);
  });

  it('treats when/optional fields as optional and 0 as present', () => {
    const layers = [
      { id: 'a', type: 'badge', field: 'armor', icon: 'shield', style: 's', box: [0, 0, 1, 1], rotate: 0, opacity: 1, optional: false },
    ] as const;
    expect(checkCard(layers as never, { armor: 0 }).missingFields).toEqual([]);
    expect(checkCard(layers as never, {}).missingFields).toEqual(['armor']);
    expect(checkCard(layers as never, { armor: '' }).missingFields).toEqual(['armor']);
  });

  it('normalises row entries', () => {
    expect(rowEntries(['bolt', 'wire|2', { icon: 'eye', value: 1 }, 3], {})).toEqual([
      { icon: 'bolt' },
      { icon: 'wire', value: '2' },
      { icon: 'eye', value: '1' },
      { icon: '3' },
    ]);
    expect(rowEntries([2, { value: 1 }, { icon: 'eye' }], { icon: 'wire' })).toEqual([
      { icon: 'wire', value: '2' },
      { icon: 'wire', value: '1' },
      { icon: 'eye', value: undefined },
    ]);
    expect(rowEntries('x', {})).toEqual([]);
  });
});

describe('repository library', () => {
  const repo = createNodeLibrary({ root: ROOT });

  it('loads the demo deck without problems', async () => {
    const { deck, template } = await loadDeckWithTemplate(repo, 'demo');
    expect(deck.cards.length).toBeGreaterThanOrEqual(6);
    expect(template.warnings).toEqual([]);
    expect(template.icons.get('chip')!.metrics.keepColors).toBe(true);
    expect(template.icons.get('wire')!.metrics.scale).toBe(1.15);
    expect(template.reference?.box).toEqual([0, 0, 63, 88]);
    // The demo exercises missing optional fields.
    expect(deck.cards.some((c) => !c.art && !c.flavor && !c.cost)).toBe(true);
  });

  it('loads every public template and deck', async () => {
    for (const id of repo.templateIds()) await loadTemplate(repo, id);
    for (const id of repo.deckIds()) await loadDeckWithTemplate(repo, id);
  });

  it('bundles OFL fonts with latin and latin-ext faces for every template font', async () => {
    for (const id of repo.templateIds()) {
      const t = await loadTemplate(repo, id);
      for (const spec of t.def.fonts.filter((f) => !f.src)) {
        const faces = t.fontFaces.filter((f) => f.family === spec.family && f.weight === spec.weight && f.style === spec.style);
        expect(faces.map((f) => f.subset).sort(), `${id}: ${spec.family} ${spec.weight} ${spec.style}`).toEqual(['latin', 'latin-ext']);
        expect(faces.every((f) => f.license?.startsWith('OFL'))).toBe(true);
        // Polish diacritics (U+0104..U+017C) are in the latin-ext range.
        expect(faces.find((f) => f.subset === 'latin-ext')!.unicodeRange).toMatch(/U\+0100-02BA/);
      }
    }
  });
});

describe('private library', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-private-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults to ./private and honours CF_PRIVATE_DIR', () => {
    expect(privateDir('/repo', {})).toBe('/repo/private');
    expect(privateDir('/repo', { CF_PRIVATE_DIR: '/data/cf' })).toBe('/data/cf');
  });

  it('is only included on request, and private files win', async () => {
    mkdirSync(join(dir, 'icons'), { recursive: true });
    mkdirSync(join(dir, 'decks', 'secret'), { recursive: true });
    writeFileSync(join(dir, 'icons', 'bolt.svg'), '<svg viewBox="0 0 9 9"/>');
    writeFileSync(join(dir, 'decks', 'secret', 'deck.yaml'), 'template: demo-equipment\ncards:\n  - { id: x, name: X, text: y }\n');

    const pub = createNodeLibrary({ root: ROOT });
    expect(pub.deckIds()).not.toContain('secret');

    const all = createNodeLibrary({ root: ROOT, includePrivate: true, privateDir: dir });
    expect(all.deckIds()).toContain('secret');
    expect(all.deckIds('public')).not.toContain('secret');
    expect(all.origin('icons/bolt.svg')).toBe('private');
    expect(await all.text('icons/bolt.svg')).toContain('0 0 9 9');
  });
});
