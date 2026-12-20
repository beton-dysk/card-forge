/**
 * The flight track game („Tor lotu”): approach and altitude tracks, one card per track, with a
 * sample landing scenario (docs/studio.md, "Flight tracks"). It plugs into `Games` through the
 * `starters` option (see `StarterSet`).
 *
 * A card's `link` (a track generator link with that single track) is the source of truth. Its
 * picture is captured from the generator into the type's deck (`art/`) whenever the link changes;
 * `code`, `name` and `height` follow from it. The pictures are third-party material: the game is
 * private and they exist only in the studio workspace.
 */
import { parseGame, typeAssetId, type GameDef } from '../../src/game-schema.ts';
import { parseGeneratorLink, toGeneratorLink } from '../../src/tracks/link.ts';
import { TrackError, splitLink, type ApproachSpace, type TrackSet, type Turns } from '../../src/tracks/model.ts';
import { addCard, cardIds, cardRaw, setCardValue, parseDeck, type DeckDocument } from '../ui/deck-doc.ts';
import { gameFile, gameYaml, typeDeckFile, typeDeckYaml, type StarterContext, type StarterSet } from './games.ts';
import { StudioError } from './paths.ts';
import { generatorBase, trackCacheKey, trackUrl, type CapturedTrack } from './track-capture.ts';

/** The id of the game the starter set creates. */
export const TRACKS_ID = 'tor-lotu';

/** The design of both elements (templates/flight-track). */
const DESIGN = 'flight-track';

/** Element id -> the kind of track its cards hold. */
const KINDS: Record<string, 'approach' | 'altitude'> = { podejscie: 'approach', wysokosc: 'altitude' };

/** Card fields that follow from the link (and the link itself). */
const LINKED = ['link', 'graphic', 'height', 'code', 'name'];

const ALL_TURNS: Turns = [true, true, true, true, true];
const space = (planes = 0, trafficDice = 0, turns: Turns = ALL_TURNS): ApproachSpace => ({ planes, trafficDice, turns });

/** The sample landing scenario, approach spaces from the airport outward. */
export const SAMPLE_TRACKS: TrackSet = {
  approach: [
    {
      name: 'Poznań-Ławica',
      code: 'POZ',
      color: 'auto',
      modules: [],
      spaces: [space(), space(1), space(1, 0, [false, true, true, true, false]), space(2, 1), space(1, 0, [true, true, true, false, false]), space(0, 1), space()],
    },
  ],
  altitude: [{ code: 'POZ', spaces: [{ reroll: true }, {}, {}, { reroll: true }, {}, {}, {}] }],
};

export interface TracksOptions {
  /** Draws the single track of `set` (studio/server/track-capture.ts). */
  capture(set: TrackSet): Promise<Pick<CapturedTrack, 'svg'>>;
  /** The generator (default: TRACK_GENERATOR_URL, else the hosted one). */
  base?: string;
}

const gameDef = () => {
  const fields = (kind: 'approach' | 'altitude') => [
    { id: 'code', label: 'Kod', kind: 'text', help: 'Z linku do generatora.' },
    ...(kind === 'approach' ? [{ id: 'name', label: 'Nazwa', kind: 'text', help: 'Z linku do generatora.' }] : []),
    { id: 'link', label: 'Link do generatora torów', kind: 'text', help: 'Link z jednym torem. Po zmianie studio pobiera nową grafikę.' },
    { id: 'height', label: 'Wysokość (mm)', kind: 'number', help: 'Z grafiki toru.' },
    { id: 'graphic', label: 'Grafika toru', kind: 'art', help: 'Pobierana z generatora; zostaje tylko w studiu.' },
  ];
  const element = (id: string, name: string) => ({
    id,
    name,
    designs: { podstawowy: { design: DESIGN, bind: { track: 'graphic' } } },
    fields: fields(KINDS[id]!),
  });
  return {
    name: 'Tor lotu',
    description: 'Tory podejścia i wysokości do druku w skali 1:1. Grafiki z generatora torów: tylko do własnego użytku.',
    private: true,
    styles: { podstawowy: { label: 'Podstawowy' } },
    types: [element('podejscie', 'Tory podejścia'), element('wysokosc', 'Tory wysokości')],
  };
};

/** The single track of a card's link, of the element's kind. Throws StudioError (Polish). */
function trackOf(typeId: string, link: string): { set: TrackSet; code: string; name?: string } {
  let parts: TrackSet[];
  try {
    parts = splitLink(parseGeneratorLink(link));
  } catch (err) {
    if (!(err instanceof TrackError)) throw err;
    throw new StudioError(422, 'Nie można odczytać linku do generatora torów.', err.problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)));
  }
  const kind = KINDS[typeId]!;
  const [set] = parts;
  const track = set?.[kind][0];
  if (!set || parts.length !== 1 || !track) {
    const wanted = kind === 'approach' ? 'podejścia' : 'wysokości';
    throw new StudioError(422, `Link musi zawierać dokładnie jeden tor ${wanted}.`);
  }
  return { set, code: track.code, ...('name' in track ? { name: track.name } : {}) };
}

/** The deck-relative art file of a track: it changes with the link and the generator. */
const artFile = (set: TrackSet, base: string): string => `art/tor-${trackCacheKey(trackUrl(set, base)).slice(0, 16)}.svg`;

const heightOf = (svg: string): number | undefined => {
  const value = Number(/^\s*<svg\b[^>]*?\sheight="([\d.]+)mm"/.exec(svg)?.[1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

export function tracksStarter(options: TracksOptions): StarterSet {
  const base = () => options.base ?? generatorBase();

  /** The values that follow from a card's link; the picture is captured when it is missing. */
  async function fromLink(gameId: string, typeId: string, card: Record<string, unknown>, ctx: StarterContext): Promise<Record<string, unknown>> {
    const link = typeof card.link === 'string' ? card.link.trim() : '';
    if (!link) return { graphic: null, height: null };
    const track = trackOf(typeId, link);
    const file = artFile(track.set, base());
    const path = `decks/${typeAssetId(gameId, typeId)}/${file}`;
    let svg: string;
    if (await ctx.workspace.has(path)) svg = await ctx.workspace.readText(path);
    else {
      try {
        ({ svg } = await options.capture(track.set));
      } catch (err) {
        throw new StudioError(503, `Nie udało się pobrać grafiki toru „${track.code}”.`, [err instanceof Error ? err.message : String(err)]);
      }
      // Larger than a hand-written text file, and rebuilt from the link: no history.
      await ctx.workspace.write(path, svg, { history: false, maxBytes: ctx.workspace.limits.maxUploadBytes });
    }
    const height = heightOf(svg);
    return { code: track.code, ...(track.name === undefined ? {} : { name: track.name }), height: height ?? null, graphic: file };
  }

  /** Whether a card's picture is not the one of its link. */
  async function stale(gameId: string, typeId: string, card: Record<string, unknown>, ctx: StarterContext): Promise<boolean> {
    const link = typeof card.link === 'string' ? card.link.trim() : '';
    if (!link) return false;
    let file: string;
    try {
      file = artFile(trackOf(typeId, link).set, base());
    } catch {
      return false;
    }
    return card.graphic !== file || !(await ctx.workspace.has(`decks/${typeAssetId(gameId, typeId)}/${file}`));
  }

  /** The sample card of an element. */
  const sample = (typeId: string): Record<string, unknown> => {
    const [set] = splitLink(SAMPLE_TRACKS).filter((part) => part[KINDS[typeId]!].length);
    return { id: 'poz', link: toGeneratorLink(set!) };
  };

  return {
    async pending(game: GameDef, ctx: StarterContext): Promise<boolean> {
      try {
        for (const typeId of Object.keys(KINDS)) {
          const type = game.types.find((t) => t.id === typeId);
          if (!type) return true;
          const doc = await ctx.deckDoc(TRACKS_ID, type);
          if (!doc) return true;
          for (let i = 0; i < cardIds(doc).length; i++) if (await stale(TRACKS_ID, typeId, cardRaw(doc, i), ctx)) return true;
        }
        return false;
      } catch {
        return false;
      }
    },

    async derive(gameId, typeId, card, changed, ctx) {
      if (!KINDS[typeId] || !changed.some((key) => LINKED.includes(key))) return {};
      return fromLink(gameId, typeId, card, ctx);
    },

    /**
     * Creates the game with the sample scenario, or completes an existing one: missing elements
     * and decks, and the pictures of cards whose link has none. Pictures are captured before the
     * game and its decks are written, so an unreachable generator leaves them as they were.
     */
    async install(id: string, ctx: StarterContext): Promise<void> {
      const wanted = gameDef();
      let next: Record<string, unknown> = wanted;
      let previous: string | undefined;
      if (await ctx.workspace.has(gameFile(id))) {
        const { raw, text, game } = await ctx.readValid(id);
        const own = raw as { types?: unknown[] };
        const missing = wanted.types.filter((type) => !game.types.some((t) => t.id === type.id));
        next = { ...own, types: [...(own.types ?? []), ...missing] };
        previous = text;
      }
      const parsed = parseGame(next);
      if (!parsed.ok) throw new StudioError(422, 'Nie da się dodać torów do tej gry.', parsed.problems);
      const { lib } = await ctx.library();
      const problems = await ctx.checkDesigns(lib, parsed.game);
      if (problems.length) throw new StudioError(422, 'Tory nie pasują do wyglądu.', problems);

      const decks: { file: string; text: string }[] = [];
      for (const typeId of Object.keys(KINDS)) {
        const type = ctx.typeOf(parsed.game, id, typeId);
        const file = typeDeckFile(id, typeId);
        const saved = await ctx.deckDoc(id, type);
        const doc: DeckDocument = saved ?? parseDeck(typeDeckYaml(id, parsed.game, type, []));
        if (!saved) addCard(doc, sample(typeId));
        for (let i = 0; i < cardIds(doc).length; i++) {
          if (!(await stale(id, typeId, cardRaw(doc, i), ctx))) continue;
          const values = await fromLink(id, typeId, cardRaw(doc, i), ctx);
          for (const [key, value] of Object.entries(values)) setCardValue(doc, i, key, value ?? undefined);
        }
        const text = doc.toString();
        if (!saved || text !== (await ctx.workspace.readText(file))) decks.push({ file, text });
      }
      const game = gameYaml(next, previous);
      if (game !== previous) await ctx.workspace.write(gameFile(id), game);
      for (const deck of decks) await ctx.workspace.write(deck.file, deck.text);
    },
  };
}
