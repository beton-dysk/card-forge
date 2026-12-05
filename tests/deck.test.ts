import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CardForgeError } from '../src/errors.ts';
import { checkCard, rowEntries } from '../src/fields.ts';
import { Library } from '../src/library.ts';
import { loadDeck, loadDeckWithTemplate, loadStyleTemplates, loadTemplate, validateDeck, withStyle } from '../src/loader.ts';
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
    const err = await loadDeck(lib('template: t\ncards:\n  - { id: a, text: { x: [1] } }\n  - { id: a, text: y }\n'), 'd').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardForgeError);
    expect((err as CardForgeError).problems).toEqual([
      { path: 'cards[0].text', message: 'field values must be text, numbers, booleans, lists or amounts (name: number)' },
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

describe('deck styles', () => {
  // A second template without a `text` slot, so a card's `text` is an unknown field there.
  const PLAIN = `
fonts: [{ family: Oswald }]
styles:
  body: { font: Oswald, size: 8 }
layers:
  - { id: title, type: text, field: name, style: body, box: [5, 5, 50, 10] }
  - { id: art, type: art, field: art, box: [0, 0, 10, 10], optional: true }
`;
  const STYLED = `
template: t
styles:
  basic: { label: Podstawowy }
  anime: { template: plain, label: Anime }
  noir: {}
back: back-{style}.png
cards:
  - { id: a, name: A, text: x, art: "art/{style}/a.png" }
`;
  const files = {
    'templates/plain/template.yaml': PLAIN,
    'decks/d/art/basic/a.png': '',
    'decks/d/art/anime/a.png': '',
    'decks/d/back-basic.png': '',
    'decks/d/back-anime.png': '',
    'decks/d/back-noir.png': '',
  };

  it('loads the default style and substitutes {style} in asset paths and back', async () => {
    const deck = await loadDeck(lib(STYLED, files), 'd');
    expect(deck.style).toBe('basic');
    expect(deck.template).toBe('t');
    expect(deck.styles).toEqual([
      { id: 'basic', label: 'Podstawowy', template: 't' },
      { id: 'anime', label: 'Anime', template: 'plain' },
      { id: 'noir', label: 'noir', template: 't' },
    ]);
    expect(deck.cards[0]!.art).toBe('art/{style}/a.png');
    expect(deck.assetPath('art/{style}/a.png')).toBe('art/basic/a.png');
    expect(deck.resolveAsset('art/{style}/a.png')).toBe('/decks/d/art/basic/a.png');
    expect(deck.resolveAsset('https://example.org/{style}.png')).toBe('https://example.org/basic.png');
    expect(deck.back).toBe('back-basic.png');
  });

  it('selects a style explicitly or through defaultStyle', async () => {
    const anime = await loadDeck(lib(STYLED, files), 'd', { style: 'anime' });
    expect([anime.style, anime.template, anime.back]).toEqual(['anime', 'plain', 'back-anime.png']);
    expect(anime.resolveAsset('art/{style}/a.png')).toBe('/decks/d/art/anime/a.png');
    // A path without a file after substitution stays as written (rendered as missing art).
    expect((await loadDeck(lib(STYLED, files), 'd', { style: 'noir' })).resolveAsset('art/{style}/a.png')).toBe('art/noir/a.png');
    expect(withStyle(lib(STYLED, files), anime, 'basic').template).toBe('t');

    const byDefault = await loadDeck(lib(`${STYLED}defaultStyle: noir\n`, files), 'd');
    expect(byDefault.style).toBe('noir');
  });

  it('rejects unknown styles and styles of decks without styles', async () => {
    await expect(loadDeck(lib(STYLED, files), 'd', { style: 'nope' })).rejects.toThrow(
      'decks/d/deck.yaml: styles: unknown style "nope" (styles: basic, anime, noir)',
    );
    await expect(loadDeck(lib('template: t\ncards:\n  - { id: a, name: A, text: x }\n'), 'd', { style: 'basic' })).rejects.toThrow(
      'deck "d" has no styles',
    );
  });

  it('validates every style against its own template and names the style', async () => {
    const l = lib(STYLED, files);
    const deck = await loadDeck(l, 'd');
    const templates = await loadStyleTemplates(l, deck);
    expect([...templates].map(([style, t]) => [style, t.id])).toEqual([
      ['basic', 't'],
      ['anime', 'plain'],
      ['noir', 't'],
    ]);
    expect(validateDeck(l, deck, templates)).toEqual([
      { path: '[anime] cards[0].text (a)', message: 'unknown field (template plain does not use it)' },
      { path: '[noir] cards[0].art (a)', message: 'art not found: decks/d/art/noir/a.png' },
    ]);
    // One template checks the active style only.
    expect(validateDeck(l, deck, templates.get('basic')!)).toEqual([]);
    expect(validateDeck(l, deck, templates.get('anime')!)).toEqual([
      { path: '[basic] cards[0].text (a)', message: 'unknown field (template plain does not use it)' },
      { path: '[basic] template', message: 'deck uses template "t", validated against "plain"' },
    ]);
    await expect(loadDeckWithTemplate(l, 'd')).rejects.toThrow(/2 problems[\s\S]*\[anime\] cards\[0\]\.text[\s\S]*\[noir\] cards\[0\]\.art/);
  });

  it('leaves decks without styles as before ({style} is not replaced)', async () => {
    const l = lib('template: t\nback: back-{style}.png\ncards:\n  - { id: a, name: A, text: x, art: "art/{style}/a.png" }\n', files);
    const deck = await loadDeck(l, 'd');
    expect([deck.style, deck.styles, deck.template, deck.back]).toEqual([null, [], 't', 'back-{style}.png']);
    expect(deck.resolveAsset('art/a.png')).toBe('/decks/d/art/a.png');
    expect(validateDeck(l, deck, await loadTemplate(l, 't'))).toEqual([
      { path: 'cards[0].art (a)', message: 'art not found: decks/d/art/{style}/a.png' },
    ]);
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

  it('loads the styled demo deck in every style', async () => {
    const { deck } = await loadDeckWithTemplate(repo, 'demo-styles');
    expect(deck.styles.map((s) => [s.id, s.label])).toEqual([
      ['dzien', 'Dzień'],
      ['noc', 'Noc'],
    ]);
    const noc = await loadDeck(repo, 'demo-styles', { style: 'noc' });
    expect(noc.resolveAsset(String(noc.cards[0]!.art))).toMatch(/\/decks\/demo-styles\/art\/noc\/latarnia\.svg$/);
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
