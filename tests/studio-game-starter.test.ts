/**
 * The starter extension point of Games (studio/server/games.ts, `StarterSet`): a game with a
 * registered starter reports `starterUpdate` and installs through `installStarter`; others do not.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { loadConfig } from '../studio/server/config.ts';
import { Games, type StarterSet } from '../studio/server/games.ts';
import { Workspace } from '../studio/server/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..');

let dir: string;
let ws: Workspace;
let publishedDir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cf-starter-'));
  publishedDir = join(dir, 'published');
  mkdirSync(publishedDir);
  const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: publishedDir, STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
  ws = new Workspace(config.studioDir, config);
  await ws.init();
  for (const id of ['fake', 'plain']) {
    await ws.write(`games/${id}/game.yaml`, stringify({ name: id, styles: { podstawowy: { label: 'Podstawowy' } }, types: [] }));
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('starter extension point', () => {
  it('reports pending and runs install only for the game with a starter', async () => {
    let installed = 0;
    const starter: StarterSet = { pending: async () => installed === 0, install: async () => { installed++; } };
    const games = new Games({ workspace: ws, repoRoot: ROOT, publishedDir, starters: { fake: starter } });
    expect((await games.get('fake')).starterUpdate).toBe(true);
    expect((await games.get('plain')).starterUpdate).toBeUndefined();
    const view = await games.installStarter('fake');
    expect(installed).toBe(1);
    expect(view.starterUpdate).toBe(false);
    await expect(games.installStarter('plain')).rejects.toMatchObject({ status: 404 });
  });
});
