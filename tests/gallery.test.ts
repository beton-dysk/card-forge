import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDeckIndex } from '../src/gallery/deck-index.ts';
import { parseRoute, routeHref } from '../src/gallery/router.ts';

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
    for (const r of [{ view: 'home' }, { view: 'deck', deck: 'a b' }, { view: 'card', deck: 'd', card: 'x/y' }] as const) {
      expect(parseRoute(routeHref(r))).toEqual(r);
    }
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
    expect(index[0]).toEqual({ id: 'b', name: 'Alfa', template: 't', cards: 2, copies: 4 });
    expect(index[1]!.error).toMatch(/decks\/bad\/deck\.yaml/);
    expect(index[2]).toMatchObject({ id: 'demo', name: 'Demo', template: 'demo-equipment', cards: 6, copies: 7 });
  });
});
