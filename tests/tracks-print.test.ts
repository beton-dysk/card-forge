/**
 * Flight tracks (docs/studio.md, "Flight tracks"): per-card height, actual-size print pages with
 * the calibration ruler, and the „Tor lotu” starter with a fake track generator.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { cardTemplate } from '../src/card-size.ts';
import { packPages, rulerShapes, type PackItem } from '../src/export/layout.ts';
import { loadTemplate } from '../src/loader.ts';
import { parseGeneratorLink, toGeneratorLink } from '../src/tracks/link.ts';
import type { TrackSet } from '../src/tracks/model.ts';
import { loadConfig } from '../studio/server/config.ts';
import { Games } from '../studio/server/games.ts';
import { publishDeck, studioLibrary } from '../studio/server/publish.ts';
import { SAMPLE_TRACKS, TRACKS_ID, tracksStarter } from '../studio/server/tracks-starter.ts';
import { Workspace } from '../studio/server/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** A stand-in for the generator's graphic, with its real proportions. */
const fakeSvg = (spaces: number) => {
  const units = 392 + (spaces - 2) * 158.2;
  const height = Math.round((51 * units * 1000) / 286.8) / 1000;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="51mm" height="${height}mm" class="track-img" viewBox="0 0 286.8 ${units}"/>`;
};

const spacesOf = (set: TrackSet) => (set.approach[0] ?? set.altitude[0]!).spaces.length;

describe('actual-size pages', () => {
  const track = (id: string, height = 210.366): PackItem => ({ id, width: 51, height });

  it('puts three 7-space tracks across one A4 page, centred above the ruler', () => {
    const [page, second] = packPages([track('a'), track('b'), track('c'), track('d')], 'A4');
    expect(page!.cards.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(page!.cards.map((c) => c.x)).toEqual([28.5, 79.5, 130.5]);
    expect(new Set(page!.cards.map((c) => c.y)).size).toBe(1);
    expect(second!.cards.map((c) => c.id)).toEqual(['d']);
    // Crop marks at every trim line, outside the block; the ruler below them.
    const top = page!.cards[0]!.y;
    const bottom = top + 210.366;
    for (const x of [28.5, 79.5, 130.5, 181.5]) expect(page!.marks.some((m) => m.x1 === x && m.x2 === x && m.y2 < top)).toBe(true);
    const lowest = Math.max(...page!.marks.map((m) => m.y2));
    expect(lowest).toBeCloseTo(bottom + 5.5, 2);
    const ruler = rulerShapes(page!.ruler);
    expect(ruler.lines[0]!.x2 - ruler.lines[0]!.x1).toBe(50);
    expect(ruler.label.text).toBe('Zmierz: 50 mm — drukuj w skali 100%');
    expect(ruler.label.y - ruler.label.size).toBeGreaterThan(lowest);
    expect(page!.ruler.y).toBeLessThanOrEqual(297 - 5);
  });

  it('packs mixed lengths on one page and marks the end of a shorter track', () => {
    const pages = packPages([track('short', 182.233), track('long', 238.498)], 'A4');
    expect(pages).toHaveLength(1);
    const [long, short] = pages[0]!.cards;
    expect([long!.id, short!.id]).toEqual(['long', 'short']);
    const end = short!.y + 182.233;
    expect(pages[0]!.marks.some((m) => Math.abs(m.y1 - end) < 1e-3 && m.x1 === short!.x && m.x2 === short!.x + 51)).toBe(true);
  });

  it('starts a new row when tracks are short enough, and a new page when not', () => {
    const short = Array.from({ length: 6 }, (_, i) => track(`s${i}`, 126));
    expect(packPages(short, 'A4').map((p) => p.cards.length)).toEqual([6]);
    expect(packPages(Array.from({ length: 4 }, (_, i) => track(`l${i}`)), 'A4').map((p) => p.cards.length)).toEqual([3, 1]);
  });

  it('takes 9 spaces on A4 but not 10', () => {
    expect(packPages([track('nine', 266.63)], 'A4')).toHaveLength(1);
    expect(() => packPages([track('ten', 294.762)], 'A4')).toThrow(/ten.*does not fit on A4/);
  });
});

describe('„Tor lotu” starter', () => {
  let dir: string;
  let ws: Workspace;
  let publishedDir: string;
  let captured: TrackSet[];
  let games: Games;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cf-tracks-'));
    publishedDir = join(dir, 'published');
    mkdirSync(publishedDir);
    const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: publishedDir, STUDIO_SESSION_SECRET: 'secret-for-tests-0123456789abcdef' }, ROOT);
    ws = new Workspace(config.studioDir, config);
    await ws.init();
    captured = [];
    const starter = tracksStarter({
      capture: async (set) => {
        captured.push(set);
        return { svg: fakeSvg(spacesOf(set)) };
      },
    });
    games = new Games({ workspace: ws, repoRoot: ROOT, publishedDir, starters: { [TRACKS_ID]: starter } });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const cards = async (type: string) => (await games.cards(TRACKS_ID, type)).cards;

  it('creates the private game with both sample tracks from their links', async () => {
    const view = await games.installStarter(TRACKS_ID);
    expect(view.problems).toEqual([]);
    expect(view.game?.private).toBe(true);
    expect(view.starterUpdate).toBe(false);
    expect(view.types.map((t) => [t.id, t.cards, t.compiled])).toEqual([['podejscie', 1, true], ['wysokosc', 1, true]]);
    expect(captured).toHaveLength(2);

    const [approach] = await cards('podejscie');
    expect(approach!.values).toMatchObject({ code: 'POZ', name: 'Poznań-Ławica', height: 210.366 });
    expect(parseGeneratorLink(String(approach!.values.link))).toEqual({ approach: SAMPLE_TRACKS.approach, altitude: [] });
    const [altitude] = await cards('wysokosc');
    expect(altitude!.values.code).toBe('POZ');
    expect(parseGeneratorLink(String(altitude!.values.link)).altitude[0]!.spaces.map((s) => !!s.reroll)).toEqual([true, false, false, true, false, false, false]);

    const art = `decks/${TRACKS_ID}-podejscie/${approach!.values.graphic as string}`;
    expect(await ws.readText(art)).toContain('track-img');
    const { lib } = await studioLibrary(ws, ROOT, publishedDir);
    const template = await loadTemplate(lib, `${TRACKS_ID}-podejscie-podstawowy`);
    expect(template.def).toMatchObject({ size: { width: 51, height: 210.366 }, bleed: 0, radius: 0, heightField: 'height', print: { ruler: true } });
    expect(template.layers.map((l) => [l.type, l.box])).toEqual([['art', [0, 0, 51, 210.366]]]);
    expect(cardTemplate(template, { height: 266.63 }).layers[0]!.box).toEqual([0, 0, 51, 266.63]);
    expect(cardTemplate(template, {})).toBe(template);
  });

  it('recaptures only when the link changes', async () => {
    await games.installStarter(TRACKS_ID);
    const [card] = await cards('podejscie');
    await games.updateCard(TRACKS_ID, 'podejscie', 'poz', { count: 2 });
    await games.updateCard(TRACKS_ID, 'podejscie', 'poz', { values: { link: card!.values.link } });
    expect(captured).toHaveLength(2);

    const track = SAMPLE_TRACKS.approach[0]!;
    const longer = toGeneratorLink({ approach: [{ ...track, code: 'WAW', name: 'Chopin', spaces: [...track.spaces, track.spaces[0]!] }], altitude: [] });
    const { card: saved, view, derived } = await games.updateCard(TRACKS_ID, 'podejscie', 'poz', { values: { link: longer } });
    expect(derived).toEqual(['code', 'name', 'height', 'graphic']);
    expect(captured).toHaveLength(3);
    expect(saved.values).toMatchObject({ code: 'WAW', name: 'Chopin', height: 238.498 });
    expect(saved.values.graphic).not.toBe(card!.values.graphic);
    expect(view.deckProblems).toEqual([]);

    const edited = await games.updateCard(TRACKS_ID, 'podejscie', 'poz', { values: { code: 'XXX' } });
    expect(edited.card.values.code).toBe('WAW');
    expect(edited.derived).toContain('code');

    const added = await games.addCard(TRACKS_ID, 'podejscie', { values: { link: card!.values.link } });
    expect(added.card.id).toBe('poz-2');
    expect(added.card.values).toMatchObject({ code: 'POZ', height: 210.366, graphic: card!.values.graphic });
    // The same link is the same picture: the file in the deck is reused.
    expect(captured).toHaveLength(3);
  });

  it('refuses a link with the wrong or more than one track', async () => {
    await games.installStarter(TRACKS_ID);
    const both = toGeneratorLink(SAMPLE_TRACKS);
    const altitude = toGeneratorLink({ approach: [], altitude: SAMPLE_TRACKS.altitude });
    for (const link of [both, altitude, 'https://skyteam.fly.dev/#nonsense']) {
      await expect(games.updateCard(TRACKS_ID, 'podejscie', 'poz', { values: { link } })).rejects.toMatchObject({ status: 422 });
    }
    expect(captured).toHaveLength(2);
  });

  it('completes pictures lost after the deck was edited by hand', async () => {
    await games.installStarter(TRACKS_ID);
    const file = `decks/${TRACKS_ID}-wysokosc/deck.yaml`;
    const [card] = await cards('wysokosc');
    await ws.write(file, (await ws.readText(file)).replace(String(card!.values.graphic), 'art/missing.svg'));
    expect((await games.get(TRACKS_ID)).starterUpdate).toBe(true);
    expect((await games.installStarter(TRACKS_ID)).starterUpdate).toBe(false);
    expect(parse(await ws.readText(file)).cards).toEqual([expect.objectContaining({ id: 'poz', graphic: card!.values.graphic })]);
  });

  it('writes nothing when the generator cannot be reached', async () => {
    const offline = tracksStarter({ capture: async () => { throw new Error('offline'); } });
    const broken = new Games({ workspace: ws, repoRoot: ROOT, publishedDir, starters: { [TRACKS_ID]: offline } });
    await expect(broken.installStarter(TRACKS_ID)).rejects.toMatchObject({ status: 503 });
    expect(await broken.ids()).toEqual([]);
  });

  it('never publishes the captured graphics', async () => {
    await games.installStarter(TRACKS_ID);
    await expect(games.publish(TRACKS_ID)).rejects.toMatchObject({ status: 409 });
    await expect(publishDeck({ workspace: ws, publishedDir, repoRoot: ROOT, deck: `${TRACKS_ID}-podejscie` })).rejects.toThrow(/generatora torów/);
  });
});
