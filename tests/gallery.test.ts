import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDeckIndex } from '../src/gallery/deck-index.ts';
import { parseLocation, parseRoute, routeHref } from '../src/gallery/router.ts';

const ROOT = join(import.meta.dirname, '..');

describe('gallery routes', () => {
  it('parses hash routes', () => {
    expect(parseRoute('')).toEqual({ view: 'home' });
    expect(parseRoute('#/')).toEqual({ view: 'home' });
    expect(parseRoute('#/unknown')).toEqual({ view: 'home' });
    expect(parseRoute('#/deck/demo')).toEqual({ view: 'deck', deck: 'demo' });
    expect(parseRoute('#/deck/demo/')).toEqual({ view: 'deck', deck: 'demo' });
    expect(parseRoute('#/deck/demo/kabel')).toEqual({ view: 'card', deck: 'demo', card: 'kabel' });
    expect(parseRoute('#/deck/demo/%E2%80%BDx')).toEqual({ view: 'card', deck: 'demo', card: '‽x' });
    expect(parseRoute('#/deck/demo/%E0')).toEqual({ view: 'card', deck: 'demo', card: '%E0' });
  });

  it('round-trips hrefs', () => {
    for (const r of [
      { view: 'home' },
      { view: 'deck', deck: 'a b' },
      { view: 'card', deck: 'd', card: 'x/y' },
      { view: 'deck', deck: 'd', style: 'neo tokyo' },
      { view: 'card', deck: 'd', card: 'x?y', style: 'anime' },
    ] as const) {
      expect(parseRoute(routeHref(r))).toStrictEqual(r);
    }
  });

  it('keeps the style in the route', () => {
    expect(parseRoute('#/deck/demo?style=anime')).toStrictEqual({ view: 'deck', deck: 'demo', style: 'anime' });
    expect(parseRoute('#/deck/demo/kabel?style=anime')).toStrictEqual({ view: 'card', deck: 'demo', card: 'kabel', style: 'anime' });
    expect(parseRoute('#/deck/demo?style=')).toStrictEqual({ view: 'deck', deck: 'demo' });
    expect(routeHref({ view: 'deck', deck: 'demo', style: 'anime' })).toBe('#/deck/demo?style=anime');
    expect(routeHref({ view: 'card', deck: 'demo', card: 'kabel' })).toBe('#/deck/demo/kabel');
  });

  it('accepts ?deck=<id>&style=<style> links', () => {
    expect(parseLocation('?deck=kebab&style=neotokyo', '')).toStrictEqual({
      route: { view: 'deck', deck: 'kebab', style: 'neotokyo' },
      fromQuery: true,
    });
    expect(parseLocation('?deck=kebab&card=a', '#/')).toStrictEqual({ route: { view: 'card', deck: 'kebab', card: 'a' }, fromQuery: true });
    expect(parseLocation('', '#/deck/demo?style=x')).toStrictEqual({ route: { view: 'deck', deck: 'demo', style: 'x' }, fromQuery: false });
    expect(parseLocation('?other=1', '#/')).toStrictEqual({ route: { view: 'home' }, fromQuery: false });
  });
});

describe('deck index', () => {
  it('lists decks with card and copy counts', () => {
    const index = buildDeckIndex({
      '/decks/demo/deck.yaml': readFileSync(join(ROOT, 'decks/demo/deck.yaml'), 'utf8'),
      '/decks/b/deck.yaml': 'name: Alfa\ntemplate: t\ncards:\n  - { id: x, count: 3 }\n  - { id: y }\n',
      '/decks/bad/deck.yaml': 'template: [\n',
      '/elsewhere/deck.yaml': 'template: t\ncards: []\n',
    });
    expect(index.map((d) => d.id)).toEqual(['b', 'bad', 'demo']);
    expect(index[0]).toEqual({ id: 'b', name: 'Alfa', origin: 'public', template: 't', cards: 2, copies: 4 });
    expect(index[1]!.error).toMatch(/decks\/bad\/deck\.yaml/);
    expect(index[2]).toMatchObject({ id: 'demo', name: 'Demo', template: 'demo-equipment', cards: 6, copies: 7 });
    expect(index[2]).not.toHaveProperty('styles');
  });

  it('lists the styles of a deck with styles', () => {
    const [entry] = buildDeckIndex({
      '/decks/k/deck.yaml':
        'styles:\n  basic: { template: x-basic, label: Podstawowy }\n  anime: { template: x-anime }\ndefaultStyle: anime\ncards:\n  - { id: a }\n',
    });
    expect(entry).toEqual({
      id: 'k',
      name: 'k',
      origin: 'public',
      template: 'x-anime',
      styles: [
        { id: 'basic', label: 'Podstawowy' },
        { id: 'anime', label: 'anime' },
      ],
      cards: 1,
      copies: 1,
    });
  });
});
