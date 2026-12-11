/**
 * Bomba starter refresh (Games.installStarter with BOMBA_STARTER): an existing game made before the
 * Christmas set gets the missing types and missions, untouched older seed cards are replaced
 * and cards the user edited are never overwritten. No network, no cost.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { loadConfig } from '../studio/server/config.ts';
import { BOMBA_LEGACY_SEEDS } from '../studio/server/bomba-components.ts';
import { BOMBA_STARTER } from '../studio/server/bomba-starter.ts';
import { Games } from '../studio/server/games.ts';
import { Workspace } from '../studio/server/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..');

let dir: string;
let ws: Workspace;
let publishedDir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-bomba-'));
  publishedDir = join(dir, 'published');
  mkdirSync(publishedDir);
  const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: publishedDir, STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  await ws.init();
  await ws.write('games/bomba/game.yaml', stringify({ name: 'Bomba', styles: { podstawowy: { label: 'Podstawowy' } }, types: [] }));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const games = () => new Games({ workspace: ws, repoRoot: ROOT, publishedDir, starters: { bomba: BOMBA_STARTER } });
const read = (path: string) => readFileSync(join(ws.root, path), 'utf8');
const edit = (path: string, change: (doc: any) => void) => {
  const doc = parse(read(path));
  change(doc);
  writeFileSync(join(ws.root, path), stringify(doc));
};

/** Rewinds a fully installed game to the state before the Christmas set, with the given helper cards. */
async function rewind(helpers: Record<string, unknown>[]) {
  await games().installStarter('bomba');
  edit('games/bomba/game.yaml', (raw) => {
    raw.types = raw.types.filter((t: { id: string }) => t.id !== 'mission-modules');
    const helperType = raw.types.find((t: { id: string }) => t.id === 'helpers');
    helperType.fields = helperType.fields.filter((f: { id: string }) => f.id !== 'label');
    for (const d of Object.values(helperType.designs) as { bind?: Record<string, string> }[]) delete d.bind?.label;
  });
  rmSync(join(ws.root, 'decks/bomba-mission-modules'), { recursive: true, force: true });
  edit('decks/bomba-helpers/deck.yaml', (deck) => { deck.cards = helpers; });
  edit('decks/bomba-missions/deck.yaml', (deck) => { deck.cards = deck.cards.filter((c: { number: number }) => c.number < 100); });
}

describe('Bomba starter refresh', () => {
  it('is not offered when the set is complete', async () => {
    expect((await games().installStarter('bomba')).starterUpdate).toBe(false);
  });

  it('adds modules and missions and replaces untouched older helpers', async () => {
    await rewind(BOMBA_LEGACY_SEEDS.helpers![0]!);
    const g = games();
    expect((await g.get('bomba')).starterUpdate).toBe(true);
    const view = await g.installStarter('bomba');
    expect(view.starterUpdate).toBe(false);
    expect(view.game!.types.some((t) => t.id === 'mission-modules')).toBe(true);
    const helpers = parse(read('decks/bomba-helpers/deck.yaml')).cards.map((c: { id: string }) => c.id);
    expect(helpers).toContain('helper-bury');
    expect(helpers).not.toContain('helper-sapper');
    const missions = parse(read('decks/bomba-missions/deck.yaml')).cards.map((c: { number: number }) => c.number);
    expect(missions).toEqual(expect.arrayContaining([101, 111]));
  });

  it('never overwrites helpers the user edited', async () => {
    const edited = BOMBA_LEGACY_SEEDS.helpers![0]!.map((c, i) => (i === 0 ? { ...c, title: 'Moja nazwa' } : c));
    await rewind(edited);
    const before = read('decks/bomba-helpers/deck.yaml');
    await games().installStarter('bomba');
    expect(read('decks/bomba-helpers/deck.yaml')).toBe(before);
    expect(read('decks/bomba-helpers/deck.yaml')).toContain('Moja nazwa');
  });
});
