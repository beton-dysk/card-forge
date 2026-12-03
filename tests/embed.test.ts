/**
 * The embeddable bundle: URL resolution against the card-forge site (not the host page),
 * the embed API over bundled + published fixtures with a fake cross-origin fetch, and the
 * `--mode embed` build producing embed/card-forge.js. Fixtures only.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { createCardForge, type BundledLibrary } from '../src/embed/api.ts';
import { absoluteFaces, absoluteFiles, absoluteUrl, publishedRoot, siteRoot } from '../src/embed/urls.ts';
import { CardForgeError } from '../src/errors.ts';
import type { LibraryFile } from '../src/library.ts';

const ROOT = join(import.meta.dirname, '..');
const MODULE = 'https://cf.example/embed/card-forge.js';

describe('embed URL resolution', () => {
  it('derives the site root from the module URL', () => {
    expect(siteRoot(MODULE)).toBe('https://cf.example/');
    expect(siteRoot('https://cf.example/sub/embed/card-forge.js?v=1#x')).toBe('https://cf.example/sub/');
    expect(siteRoot(MODULE, '')).toBe('https://cf.example/');
  });

  it('resolves an explicit base against the module URL, with a trailing slash', () => {
    expect(siteRoot(MODULE, 'https://other.example')).toBe('https://other.example/');
    expect(siteRoot(MODULE, 'https://other.example/cards?x=1')).toBe('https://other.example/cards/');
    expect(siteRoot(MODULE, new URL('https://other.example/a/'))).toBe('https://other.example/a/');
    expect(siteRoot(MODULE, '/')).toBe('https://cf.example/');
  });

  it('points the published library at the site root', () => {
    expect(publishedRoot('https://cf.example/')).toBe('https://cf.example/published/');
    expect(publishedRoot('https://cf.example/sub/')).toBe('https://cf.example/sub/published/');
  });

  it('makes root-relative asset URLs absolute and keeps absolute ones', () => {
    const root = 'https://cf.example/';
    expect(absoluteUrl('/assets/a-1.woff2', root)).toBe('https://cf.example/assets/a-1.woff2');
    expect(absoluteUrl('assets/a.png', 'https://cf.example/sub/')).toBe('https://cf.example/sub/assets/a.png');
    expect(absoluteUrl('https://cdn.example/x.png', root)).toBe('https://cdn.example/x.png');
    expect(absoluteUrl('data:image/png;base64,AA==', root)).toBe('data:image/png;base64,AA==');

    const files: LibraryFile[] = [
      { path: 'templates/t/a.png', origin: 'public', url: '/assets/a.png' },
      { path: 'templates/t/template.yaml', origin: 'public', text: 'x' },
    ];
    expect(absoluteFiles(files, root)).toEqual([
      { path: 'templates/t/a.png', origin: 'public', url: 'https://cf.example/assets/a.png' },
      { path: 'templates/t/template.yaml', origin: 'public', text: 'x' },
    ]);
    expect(files[0]!.url).toBe('/assets/a.png');
    const face = { family: 'Oswald', weight: 700, style: 'normal' as const, url: '/assets/o.woff2', source: '@fontsource/oswald' };
    expect(absoluteFaces([face], root)[0]!.url).toBe('https://cf.example/assets/o.woff2');
  });
});

/* ------------------------------------------------------------------ API */

const TEMPLATE = `
fonts: [{ family: Oswald, weight: 700 }]
styles:
  title: { font: Oswald, weight: 700, size: 10 }
layers:
  - { type: image, src: frame.png, box: [0, 0, 63, 88] }
  - { id: title, type: text, field: name, style: title, box: [5, 5, 50, 10] }
  - { id: art, type: art, field: art, box: [0, 40, 63, 40], optional: true }
`;

const BUNDLED: BundledLibrary = {
  moduleUrl: MODULE,
  files: [
    { path: 'templates/t/template.yaml', origin: 'public', text: TEMPLATE },
    { path: 'templates/t/frame.png', origin: 'public', url: '/assets/frame-abc.png' },
    { path: 'decks/bundled/deck.yaml', origin: 'public', text: 'name: Wbudowana\ntemplate: t\ncards:\n  - { id: x, name: X }\n' },
  ],
  fontFaces: [{ family: 'Oswald', weight: 700, style: 'normal', url: '/assets/oswald-700.woff2', source: '@fontsource/oswald' }],
};

const PUB_DECK = `
name: Opublikowana
styles:
  dzien: { template: t, label: Dzień }
  noc: { template: t, label: Noc }
defaultStyle: noc
back: back.png
cards:
  - { id: a, name: Ogień, art: "art/{style}/a.png" }
  - { id: b, name: Woda }
`;

const PUBLISHED: Record<string, [string, number]> = {
  'decks/pub/deck.yaml': [PUB_DECK, 10],
  'decks/pub/back.png': ['', 11],
  'decks/pub/art/dzien/a.png': ['', 12],
  'decks/pub/art/noc/a.png': ['', 13],
};

/** A cross-origin fetch serving `<site>published/` from PUBLISHED; records the requested URLs. */
function fakeFetch(site: string) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    const respond = (status: number, body = '') => ({ ok: status === 200, status, text: async () => body });
    const prefix = `${site}published/`;
    if (!url.startsWith(prefix)) return respond(404);
    const rest = url.slice(prefix.length).replace(/\?.*$/, '');
    if (rest === 'index.json') {
      return respond(200, JSON.stringify({ files: Object.entries(PUBLISHED).map(([path, [text, mtime]]) => ({ path, size: text.length, mtime })) }));
    }
    const path = decodeURIComponent(rest);
    return path in PUBLISHED ? respond(200, PUBLISHED[path]![0]) : respond(404);
  };
  return { fetchFn, calls };
}

describe('embed API', () => {
  it('loads bundled and published decks with URLs on the card-forge site', async () => {
    const { fetchFn, calls } = fakeFetch('https://cf.example/');
    const cf = await createCardForge(BUNDLED, { fetch: fetchFn });
    expect(cf.root).toBe('https://cf.example/');
    expect(cf.published.files).toBe(4);
    expect(calls[0]).toBe('https://cf.example/published/index.json');

    const decks = await cf.decks();
    expect(decks.map((d) => [d.id, d.origin, d.styles?.map((s) => s.id)])).toEqual([
      ['pub', 'published', ['dzien', 'noc']],
      ['bundled', 'public', undefined],
    ]);

    const noc = await cf.deck('pub');
    expect(noc.style).toBe('noc');
    expect(noc.problems).toEqual([]);
    expect(noc.deck.resolveAsset(noc.card('a')!.art as string)).toBe('https://cf.example/published/decks/pub/art/noc/a.png?v=13');
    expect(noc.template.images.get('frame.png')!.url).toBe('https://cf.example/assets/frame-abc.png');
    expect(noc.template.fontFaces.map((f) => f.url)).toEqual(['https://cf.example/assets/oswald-700.woff2']);

    const dzien = await cf.deck('pub', 'dzien');
    expect(dzien.style).toBe('dzien');
    expect(dzien.styles.map((s) => s.label)).toEqual(['Dzień', 'Noc']);
    expect(dzien.deck.resolveAsset('art/{style}/a.png')).toBe('https://cf.example/published/decks/pub/art/dzien/a.png?v=12');
    expect(await cf.deck('pub', 'dzien')).toBe(dzien);
  });

  it('reports unknown decks, styles and cards', async () => {
    const cf = await createCardForge(BUNDLED, { fetch: fakeFetch('https://cf.example/').fetchFn });
    await expect(cf.deck('nope')).rejects.toThrow(/deck "nope" not found/);
    await expect(cf.deck('pub', 'zmierzch')).rejects.toThrow(/unknown style "zmierzch"/);
    await expect(cf.deck('bundled', 'noc')).rejects.toThrow(/has no styles/);
    await expect(cf.createCard({ deck: 'pub', card: 'zz' })).rejects.toThrow(CardForgeError);
  });

  it('loads the published library of another base; bundled assets stay on the module site', async () => {
    const { fetchFn, calls } = fakeFetch('https://other.example/');
    const cf = await createCardForge(BUNDLED, { base: 'https://other.example', fetch: fetchFn });
    expect(cf.root).toBe('https://other.example/');
    expect(calls[0]).toBe('https://other.example/published/index.json');
    const d = await cf.deck('pub', 'noc');
    expect(d.deck.resolveAsset('back.png')).toBe('https://other.example/published/decks/pub/back.png?v=11');
    expect(d.template.images.get('frame.png')!.url).toBe('https://cf.example/assets/frame-abc.png');
  });

  it('skips the published library when asked to, and survives a missing one', async () => {
    const { fetchFn, calls } = fakeFetch('https://cf.example/');
    const off = await createCardForge(BUNDLED, { published: false, fetch: fetchFn });
    expect(calls).toEqual([]);
    expect(off.published.files).toBe(0);
    expect(off.library.deckIds()).toEqual(['bundled']);

    const missing = await createCardForge(BUNDLED, { fetch: fakeFetch('https://elsewhere.example/').fetchFn });
    expect(missing.published).toEqual({ files: 0 });
  });
});

/* ---------------------------------------------------------------- build */

describe('embed build', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cf-embed-'));
  const outDir = join(tmp, 'dist');
  const priv = join(tmp, 'private');
  const MARKER = 'CF_EMBED_PRIVATE_MARKER_51c2';
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('produces embed/card-forge.js with the API and without the private library', async () => {
    mkdirSync(join(priv, 'decks/secret-embed'), { recursive: true });
    writeFileSync(join(priv, 'decks/secret-embed/deck.yaml'), `name: ${MARKER}\ntemplate: demo-equipment\ncards: []\n`);
    const saved = process.env.CF_PRIVATE_DIR;
    process.env.CF_PRIVATE_DIR = priv;
    try {
      await build({ root: ROOT, configFile: join(ROOT, 'vite.config.ts'), mode: 'embed', logLevel: 'silent', build: { outDir } });
    } finally {
      if (saved === undefined) delete process.env.CF_PRIVATE_DIR;
      else process.env.CF_PRIVATE_DIR = saved;
    }
    const file = join(outDir, 'embed/card-forge.js');
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(outDir, 'index.html'))).toBe(false);
    const js = readFileSync(file, 'utf8');
    expect(js).toMatch(/export\s*\{[^}]*\bloadLibrary\b/);
    expect(js).toMatch(/export\s*\{[^}]*\bdefineCfCard\b/);
    expect(js).not.toMatch(/\bimport\s*[{(*'"]/);
    expect(js).toContain('import.meta.url');
    expect(js.includes(MARKER)).toBe(false);
    // Asset URLs are root-relative (made absolute at runtime) and their files are emitted.
    const assets = [...js.matchAll(/["'`]\/(assets\/[^"'`]+\.woff2)["'`]/g)].map((m) => m[1]!);
    expect(assets.length).toBeGreaterThan(0);
    for (const a of assets) expect(existsSync(join(outDir, a)), a).toBe(true);
  }, 120_000);
});
