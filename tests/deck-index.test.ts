import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDeckIndex } from '../src/deck-index.ts';

const ROOT = join(import.meta.dirname, '..');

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
