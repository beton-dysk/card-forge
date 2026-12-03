/**
 * The runtime published library: index parsing, merging into the bundled library
 * (public files win), published decks with styles, backs, varsBy and fonts, and the
 * gallery index. Fixtures only; no real published content.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDeckIndex, mergeDeckIndexes, publishedDeckIndex } from '../src/gallery/deck-index.ts';
import { Library, loadPublished, parsePublishedIndex, publishedFiles, publishedUrl } from '../src/library.ts';
import { loadBackTemplates, loadDeck, loadDeckWithTemplate, loadTemplate, validateDeck } from '../src/loader.ts';
import { createNodeLibrary, publishedDir } from '../src/node/library.ts';

const ROOT = join(import.meta.dirname, '..');

const FRONT = `
fonts:
  - { family: Source Sans 3, weight: 300, style: italic }
  - { family: Pub Local, src: fonts/PubLocal.woff2 }
vars: { accent: grey }
varsBy: { kind: { fire: { accent: red }, water: { accent: blue } } }
styles:
  body: { font: Source Sans 3, weight: 300, italic: true, size: 8 }
  title: { font: Pub Local, size: 10 }
layers:
  - { id: title, type: text, field: name, style: title, box: [5, 5, 50, 10] }
  - { id: rules, type: richtext, field: text, style: body, box: [5, 20, 50, 30], optional: true }
  - { id: art, type: art, field: art, box: [0, 40, 63, 40], optional: true }
`;

const BACK = `
fonts: [{ family: Oswald, weight: 700 }]
styles:
  big: { font: Oswald, weight: 700, size: 20 }
layers:
  - { id: kind, type: text, field: kind, style: big, box: [5, 30, 53, 20] }
`;

const DECK = `
name: Opublikowana talia
styles:
  dzien: { template: pub-front, label: Dzień }
  noc: { template: pub-front, label: Noc }
defaultStyle: noc
back: back.png
cards:
  - { id: a, name: Ogień, kind: fire, text: x, art: "art/{style}/a.png" }
  - { id: b, name: Woda, kind: water, back: pub-back, count: 2 }
`;

/** The published folder as the server would expose it: path -> [contents, mtime]. */
const PUBLISHED: Record<string, [string, number]> = {
  'templates/pub-front/template.yaml': [FRONT, 100],
  'templates/pub-front/fonts/PubLocal.woff2': ['', 101],
  'templates/pub-front/fonts/OFL.txt': ['SIL Open Font License', 101],
  'templates/pub-back/template.yaml': [BACK, 102],
  'decks/pub-deck/deck.yaml': [DECK, 103],
  'decks/pub-deck/back.png': ['', 104],
  'decks/pub-deck/art/dzien/a.png': ['', 105],
  'decks/pub-deck/art/noc/a.png': ['', 106],
  // Same path as a committed deck: the committed one must win.
  'decks/demo/deck.yaml': ['name: Podróbka\ntemplate: pub-front\ncards: []\n', 107],
  'icons/pub-icon.svg': ['<svg viewBox="0 0 10 10"/>', 108],
};

function index(files = PUBLISHED): string {
  return JSON.stringify({
    generated: 1,
    files: Object.entries(files).map(([path, [text, mtime]]) => ({ path, size: text.length, mtime })),
  });
}

/** A fetch serving `/published/` from PUBLISHED; records the requested URLs. */
function fakeFetch(indexBody: string | null = index(), files = PUBLISHED) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    const respond = (status: number, body = '') => ({ ok: status === 200, status, text: async () => body });
    if (url === '/published/index.json') return indexBody === null ? respond(404) : respond(200, indexBody);
    const m = /^\/published\/([^?]+)/.exec(url);
    const path = m ? decodeURIComponent(m[1]!) : '';
    return path in files ? respond(200, files[path]![0]) : respond(404);
  };
  return { fetchFn, calls };
}

async function withPublished(fetchFn = fakeFetch().fetchFn) {
  const lib = createNodeLibrary({ root: ROOT });
  const result = await loadPublished(lib, '/published/', fetchFn);
  return { lib, result };
}

describe('published index', () => {
  it('parses entries and drops paths outside the library', () => {
    expect(
      parsePublishedIndex({
        files: [
          { path: 'decks/x/deck.yaml', size: 10, mtime: 5 },
          'icons/a.svg',
          { path: './templates/t/template.yaml', size: 'big' },
          { path: 'decks/../../etc/passwd' },
          { path: 'decks/x/.secret.yaml' },
          { path: '.git/config' },
          { path: 'other/x.yaml' },
          { path: 'decks' },
          { path: 'decks\\x\\deck.yaml' },
          { nope: 1 },
          42,
          null,
          { path: 'decks/x/deck.yaml', size: 11, mtime: 6 },
        ],
      }),
    ).toEqual([
      { path: 'decks/x/deck.yaml', size: 11, mtime: 6 },
      { path: 'icons/a.svg' },
      { path: 'templates/t/template.yaml' },
    ]);
    expect(parsePublishedIndex(['decks/x/deck.yaml'])).toEqual([{ path: 'decks/x/deck.yaml' }]);
    expect(parsePublishedIndex(null)).toEqual([]);
    expect(parsePublishedIndex({ files: 'x' })).toEqual([]);
  });

  it('builds encoded URLs with the mtime as a cache buster', () => {
    expect(publishedUrl('/published', { path: 'decks/my deck/art/ż.png', mtime: 7 })).toBe('/published/decks/my%20deck/art/%C5%BC.png?v=7');
    expect(publishedUrl('/published/', { path: 'icons/a.svg' })).toBe('/published/icons/a.svg');
  });

  it('gives text files a lazy loader that fetches once', async () => {
    const { fetchFn, calls } = fakeFetch();
    const [yaml, png] = publishedFiles([{ path: 'decks/pub-deck/deck.yaml', mtime: 103 }, { path: 'decks/pub-deck/back.png' }], '/published/', fetchFn);
    expect(png).toEqual({ path: 'decks/pub-deck/back.png', origin: 'published', url: '/published/decks/pub-deck/back.png' });
    expect(calls).toEqual([]);
    const lib = new Library([yaml!]);
    expect(await lib.text('decks/pub-deck/deck.yaml')).toBe(DECK);
    expect(await lib.text('decks/pub-deck/deck.yaml')).toBe(DECK);
    expect(calls).toEqual(['/published/decks/pub-deck/deck.yaml?v=103']);
  });

  it('reports a file listed in the index but gone from the server', async () => {
    const { fetchFn } = fakeFetch(index(), {});
    const lib = new Library(publishedFiles([{ path: 'decks/gone/deck.yaml' }], '/published/', fetchFn));
    await expect(lib.text('decks/gone/deck.yaml')).rejects.toThrow(/HTTP 404/);
  });
});

describe('loading the published library', () => {
  it('treats a missing, unreachable or non-JSON index as no published library', async () => {
    const bundled = () => createNodeLibrary({ root: ROOT });
    for (const fetchFn of [
      fakeFetch(null).fetchFn,
      fakeFetch('<!doctype html><title>card-forge</title>').fetchFn,
      async () => {
        throw new TypeError('Failed to fetch');
      },
    ]) {
      const lib = bundled();
      const before = lib.paths().length;
      expect(await loadPublished(lib, '/published/', fetchFn)).toEqual({ files: 0 });
      expect(lib.paths().length).toBe(before);
    }
    expect(await loadPublished(bundled(), '/published/', fakeFetch('{"files":{}}').fetchFn)).toEqual({
      files: 0,
      warning: '/published/index.json: unexpected format',
    });
    expect(await loadPublished(bundled(), '/published/', fakeFetch('{"files":[]}').fetchFn)).toEqual({ files: 0 });
  });

  it('merges published files; bundled public files win on path conflicts', async () => {
    const { lib, result } = await withPublished();
    expect(result).toEqual({ files: Object.keys(PUBLISHED).length });
    expect(lib.deckIds('published')).toEqual(['pub-deck']);
    expect(lib.deckIds('public')).toEqual(expect.arrayContaining(['demo', 'demo-styles']));
    expect(lib.templateIds('published')).toEqual(['pub-back', 'pub-front']);
    expect(lib.origin('decks/demo/deck.yaml')).toBe('public');
    expect(await lib.text('decks/demo/deck.yaml')).not.toContain('Podróbka');
    expect(lib.origin('icons/pub-icon.svg')).toBe('published');
    expect(lib.url('decks/pub-deck/back.png')).toBe('/published/decks/pub-deck/back.png?v=104');
  });

  it('orders origins private > public > published', () => {
    const lib = new Library([
      { path: 'icons/a.svg', origin: 'private', text: 'private' },
      { path: 'icons/a.svg', origin: 'public', text: 'public' },
      { path: 'icons/b.svg', origin: 'published', text: 'published' },
      { path: 'icons/b.svg', origin: 'public', text: 'public' },
    ]);
    lib.add([
      { path: 'icons/a.svg', origin: 'published', text: 'published' },
      { path: 'icons/b.svg', origin: 'published', text: 'published' },
      { path: 'icons/c.svg', origin: 'published', text: 'published' },
    ]);
    expect([lib.origin('icons/a.svg'), lib.origin('icons/b.svg'), lib.origin('icons/c.svg')]).toEqual(['private', 'public', 'published']);
  });

  it('loads a published deck in every style, with backs, varsBy and fonts', async () => {
    const { lib } = await withPublished();
    const { deck, template } = await loadDeckWithTemplate(lib, 'pub-deck');
    expect([deck.origin, deck.style, template.id, template.origin]).toEqual(['published', 'noc', 'pub-front', 'published']);
    expect(validateDeck(lib, deck, template)).toEqual([]);
    expect(deck.resolveAsset(String(deck.cards[0]!.art))).toBe('/published/decks/pub-deck/art/noc/a.png?v=106');

    const dzien = await loadDeck(lib, 'pub-deck', { style: 'dzien' });
    expect(dzien.resolveAsset(String(dzien.cards[0]!.art))).toBe('/published/decks/pub-deck/art/dzien/a.png?v=105');

    const backs = await loadBackTemplates(lib, deck);
    expect([...backs.keys()]).toEqual(['pub-back']);
    expect(backs.get('pub-back')!.fontFaces.map((f) => f.subset).sort()).toEqual(['latin', 'latin-ext']);

    // A registry face no bundled template declares, and a local font loaded by URL.
    const light = template.fontFaces.filter((f) => f.family === 'Source Sans 3');
    expect(light.map((f) => [f.weight, f.style, f.subset]).sort()).toEqual([
      [300, 'italic', 'latin'],
      [300, 'italic', 'latin-ext'],
    ]);
    expect(template.fontFaces.find((f) => f.family === 'Pub Local')!.url).toBe('/published/templates/pub-front/fonts/PubLocal.woff2?v=101');
    expect(template.warnings).toEqual([]);
  });

  it('keeps the committed decks unchanged', async () => {
    const { lib } = await withPublished();
    const plain = createNodeLibrary({ root: ROOT });
    for (const id of plain.deckIds()) {
      const a = await loadDeckWithTemplate(plain, id);
      const b = await loadDeckWithTemplate(lib, id);
      expect(b.deck.cards).toEqual(a.deck.cards);
      expect(b.template.def).toEqual(a.template.def);
    }
  });
});

describe('gallery index with published decks', () => {
  it('lists published decks with their origin, committed decks win on a duplicate id', async () => {
    const { lib } = await withPublished();
    const published = await publishedDeckIndex(lib);
    expect(published).toEqual([
      {
        id: 'pub-deck',
        name: 'Opublikowana talia',
        origin: 'published',
        template: 'pub-front',
        styles: [
          { id: 'dzien', label: 'Dzień' },
          { id: 'noc', label: 'Noc' },
        ],
        cards: 2,
        copies: 3,
      },
    ]);

    const pub = buildDeckIndex({
      'decks/zeta/deck.yaml': 'template: t\ncards:\n  - { id: x }\n',
      'decks/pub-deck/deck.yaml': 'name: Zatwierdzona\ntemplate: t\ncards:\n  - { id: x }\n',
    });
    const merged = mergeDeckIndexes(pub, published);
    expect(merged.map((d) => [d.id, d.origin, d.name, d.error])).toEqual([
      ['pub-deck', 'public', 'Zatwierdzona', undefined],
      ['zeta', 'public', 'zeta', undefined],
    ]);
    expect(mergeDeckIndexes(buildDeckIndex({}), published).map((d) => d.id)).toEqual(['pub-deck']);
  });

  it('lists a published deck whose file cannot be fetched with an error', async () => {
    const files = { ...PUBLISHED };
    const { fetchFn } = fakeFetch(index(files), {});
    const { lib } = await withPublished(fetchFn);
    const [entry] = await publishedDeckIndex(lib);
    expect(entry).toMatchObject({ id: 'pub-deck', origin: 'published', cards: 0 });
    expect(entry!.error).toMatch(/HTTP 404/);
  });
});

describe('published directory on the dev server and in scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-published-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('is read from CF_PUBLISHED_DIR when set', async () => {
    expect(publishedDir('/repo', {})).toBeNull();
    expect(publishedDir('/repo', { CF_PUBLISHED_DIR: 'pub' })).toBe('/repo/pub');

    for (const [path, [text]] of Object.entries(PUBLISHED)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const lib = createNodeLibrary({ root: ROOT, publishedDir: dir });
    expect(lib.deckIds('published')).toEqual(['pub-deck']);
    expect(lib.origin('decks/demo/deck.yaml')).toBe('public');
    const { deck, template } = await loadDeckWithTemplate(lib, 'pub-deck', { style: 'dzien' });
    expect(validateDeck(lib, deck, template)).toEqual([]);
    await loadTemplate(lib, 'pub-back');
  });
});
