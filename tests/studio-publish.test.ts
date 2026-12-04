import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publishDeck, stripReference } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..');

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, name.name);
      if (name.isDirectory()) walk(full);
      else out.push(relative(dir, full).split('\\').join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

describe('stripReference', () => {
  it('removes only the reference key and keeps comments', () => {
    const text = '# Mój szablon\nname: X # nazwa\nreference: { src: reference.png, opacity: 0.4 }\nlayers: []\n';
    expect(stripReference(text)).toBe('# Mój szablon\nname: X # nazwa\nlayers: []\n');
  });
});

describe('publishDeck', () => {
  let dir: string;
  let ws: Workspace;
  let pub: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cf-studio-pub-'));
    ws = new Workspace(join(dir, 'studio'), { maxTextBytes: 1 << 20, maxUploadBytes: 1 << 20 });
    await ws.init();
    pub = join(dir, 'public');
    mkdirSync(pub);

    // A studio template: a copy of the demo template (with its reference picture) under a new id.
    cpSync(join(ROOT, 'templates/demo-equipment'), join(ws.root, 'templates/studio-eq'), { recursive: true });
    writeFileSync(join(ws.root, 'templates/studio-eq/notes.txt'), 'working notes');
    // A shared icon that exists only in the studio, and one that nothing uses.
    writeFileSync(join(ws.root, 'icons/flame.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
    writeFileSync(join(ws.root, 'icons/unused.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="9" height="9"/></svg>');
    // Private reference pictures.
    writeFileSync(join(ws.root, 'uploads/scan.png'), 'private scan');
    mkdirSync(join(ws.root, 'decks/moja/art'), { recursive: true });
    writeFileSync(join(ws.root, 'decks/moja/art/smok.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(ws.root, 'decks/moja/art/unused.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(
      join(ws.root, 'decks/moja/deck.yaml'),
      [
        '# Talia ze studia',
        'name: Moja',
        'template: studio-eq',
        'cards:',
        '  - id: smok',
        '    name: Smok',
        '    type: Stwór',
        '    kind: gear',
        '    art: art/smok.svg',
        '    text: "Zyskaj :flame:."',
        '',
      ].join('\n'),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies the deck, its template without the reference, used art and studio icons; never uploads/', async () => {
    const result = await publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: 'moja' });
    expect(result.templates).toEqual(['studio-eq']);
    const files = filesUnder(pub);
    expect(files).toEqual([
      'decks/moja/art/smok.svg',
      'decks/moja/deck.yaml',
      'icons/flame.svg',
      'templates/studio-eq/frame.svg',
      'templates/studio-eq/icons/chip.svg',
      'templates/studio-eq/icons/icons.yaml',
      'templates/studio-eq/notes.txt',
      'templates/studio-eq/template.yaml',
    ]);
    expect(files.some((f) => f.startsWith('uploads/') || /reference/.test(f))).toBe(false);
    const template = readFileSync(join(pub, 'templates/studio-eq/template.yaml'), 'utf8');
    expect(template).not.toMatch(/^reference:/m);
    // Comments survive.
    expect(template).toContain('# Demo template');
    expect(readFileSync(join(pub, 'decks/moja/deck.yaml'), 'utf8')).toContain('# Talia ze studia');
  });

  it('does not copy committed templates and replaces an earlier publication', async () => {
    writeFileSync(
      join(ws.root, 'decks/moja/deck.yaml'),
      'template: demo-equipment\ncards:\n  - { id: a, name: A, type: T, kind: gear, text: "x" }\n',
    );
    mkdirSync(join(pub, 'decks/moja/art'), { recursive: true });
    writeFileSync(join(pub, 'decks/moja/art/old.png'), 'old');
    const result = await publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: 'moja' });
    expect(result.templates).toEqual([]);
    expect(filesUnder(pub)).toEqual(['decks/moja/deck.yaml']);
  });

  it('refuses a deck with problems, a committed deck id and an unknown deck', async () => {
    writeFileSync(join(ws.root, 'decks/moja/deck.yaml'), 'template: studio-eq\ncards:\n  - { id: a, type: T, kind: gear, text: "x" }\n');
    await expect(publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: 'moja' })).rejects.toMatchObject({
      status: 422,
      details: [expect.stringContaining('missing required field')],
    });
    expect(filesUnder(pub)).toEqual([]);
    mkdirSync(join(ws.root, 'decks/demo'), { recursive: true });
    writeFileSync(join(ws.root, 'decks/demo/deck.yaml'), 'template: demo-equipment\ncards: [{ id: a }]\n');
    await expect(publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: 'demo' })).rejects.toMatchObject({ status: 409 });
    await expect(publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: 'brak' })).rejects.toMatchObject({ status: 404 });
    await expect(publishDeck({ workspace: ws, publishedDir: pub, repoRoot: ROOT, deck: '../x' })).rejects.toMatchObject({ status: 400 });
  });
});
