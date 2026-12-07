/** A choice written on a card shows its dictionary label; the card keeps the value key. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../studio/server/config.ts';
import { Games } from '../studio/server/games.ts';
import { studioLibrary } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { checkCard, presetVars } from '../src/fields.ts';
import { loadDeck, loadTemplate } from '../src/loader.ts';
import { choiceLabel, flattenCard, labelMarkup } from '../src/structured.ts';

const ROOT = resolve(import.meta.dirname, '..');

const DESIGN = `name: Wzór
size: { width: 63, height: 88 }
vars: { accent: "#000000" }
fonts:
  - { family: Source Sans 3, weight: 400 }
styles:
  body: { font: Source Sans 3, weight: 400, size: 8, color: "var(--accent)" }
layers:
  - { id: kind, type: text, field: kind, style: body, box: [5, 5, 53, 8] }
  - { id: era, type: text, field: era, style: body, box: [5, 15, 53, 8] }
`;

const GAME = {
  name: 'Test',
  variables: {
    rodzaj: { label: 'Rodzaj', values: { raw: { label: 'Surowce', color: '#8b5a2b' } } },
    era: { label: 'Era', values: { '1': { label: 'I' }, '3': { label: '3+' } } },
  },
  types: [
    {
      id: 'karta',
      name: 'Karta',
      designs: { a: { design: 'wzor', bind: { kind: 'kind', era: 'era' } } },
      fields: [
        { id: 'kind', label: 'Rodzaj', kind: 'choice', variable: 'rodzaj' },
        { id: 'era', label: 'Era', kind: 'choice', variable: 'era' },
      ],
    },
  ],
  styles: { a: { label: 'A' } },
};

let dir: string;
let ws: Workspace;
let games: Games;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-choice-'));
  mkdirSync(join(dir, 'published'));
  const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published'), STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  await ws.init();
  mkdirSync(join(ws.root, 'templates', 'wzor'), { recursive: true });
  writeFileSync(join(ws.root, 'templates', 'wzor', 'template.yaml'), DESIGN);
  games = new Games({ workspace: ws, repoRoot: ROOT, publishedDir: config.publishedDir });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('choice labels', () => {
  it('compiled text slots show the label; the card data and colours keep the key', async () => {
    const created = await games.create({ id: 'g', game: GAME });
    expect(created.view.problems).toEqual([]);
    await games.addCard('g', 'karta', { id: 'drewno', values: { kind: 'raw', era: '3' } });

    const lib = (await studioLibrary(ws, ROOT, null)).lib;
    const t = await loadTemplate(lib, 'g-karta-a');
    const card = (await loadDeck(lib, 'g-karta')).cards.find((c) => c.id === 'drewno')!;
    const shown = flattenCard(t.layers, t.def.structured, card).card;

    expect(shown).toMatchObject({ kind: 'raw', era: '3' });
    expect(choiceLabel(t.def.structured.kind, shown.kind)).toBe('Surowce');
    expect(choiceLabel(t.def.structured.era, shown.era)).toBe('3+');
    expect(choiceLabel(t.def.structured.era, 1)).toBe('I');
    expect(choiceLabel(t.def.structured.era, '2')).toBeUndefined();
    expect(presetVars(t.def.varsBy, shown).vars.accent).toBe('#8b5a2b');
    const check = checkCard(t.layers, card, { varsBy: t.def.varsBy, structured: t.def.structured });
    expect([check.missingFields, check.unknownFields, check.invalidFields]).toEqual([[], [], []]);
  });

  it('a label in a rich text slot stays as written', () => {
    expect(labelMarkup('**3+** :x:')).toBe('\\*\\*3+\\*\\* \\:x\\:');
  });
});
