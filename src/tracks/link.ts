/**
 * Codec for the links of the community track generator (https://skyteam.fly.dev/), written from
 * its URL format only. The URL hash is JsonURL of
 * `{app: [{n, c, s: [{pc, td, trn, fg}], m, clr, x: {takeOff}}],
 *   alt: [{c, s: [{fg}], x: {takeOff, copilotLands}}], v: 1}`;
 * version 0 is a bare `app` array. Defaults are omitted on the way out, as the generator does.
 */
import JsonURL from '@jsonurl/jsonurl';
import { z } from 'zod';
import { TRACK_COLORS, TRACK_MODULES, TrackError, parseWith, spaceCount, validateTrackSet } from './model.ts';
import type { ApproachTrack, AltitudeTrack, TrackSet, Turns } from './model.ts';

export const GENERATOR_URL = 'https://skyteam.fly.dev/';

/** Above the JsonURL defaults, which a link with many tracks exceeds. */
const LIMITS = { maxParseChars: 500_000, maxParseValues: 100_000 };

const turn = z.enum(['t', 'f']);
const present = z.object({}).optional();
const count = z.number().int().min(0, 'nie może być mniej niż 0').max(3, 'nie może być więcej niż 3').optional();

const AppTrack = z.object({
  n: z.string(),
  c: z.string(),
  s: spaceCount(
    z.object({
      pc: count,
      td: count,
      trn: z.tuple([turn, turn, turn, turn, turn], { error: 'musi mieć 5 wartości "t"/"f"' }).optional(),
      fg: z.array(z.enum(['alarm', 'silence'])).optional(),
    }),
  ),
  m: z.array(z.enum(TRACK_MODULES)).optional(),
  clr: z.enum(TRACK_COLORS).optional(),
  x: z.object({ takeOff: present }).optional(),
});

const AltTrack = z.object({
  c: z.string(),
  s: spaceCount(z.object({ fg: z.array(z.enum(['reroll', 'bad-vis', 'tur-wind'])).optional() })),
  x: z.object({ takeOff: present, copilotLands: present }).optional(),
});

const V0 = z.array(AppTrack);
const V1 = z.object({ app: z.array(AppTrack).optional(), alt: z.array(AltTrack).optional(), v: z.literal(1) });

type AppTrack = z.infer<typeof AppTrack>;
type AltTrack = z.infer<typeof AltTrack>;

function fromApp(t: AppTrack): ApproachTrack {
  return {
    name: t.n,
    code: t.c,
    color: t.clr,
    takeOff: t.x?.takeOff !== undefined,
    modules: t.m ?? [],
    spaces: t.s.map((s) => ({
      planes: s.pc ?? 0,
      trafficDice: s.td ?? 0,
      turns: (s.trn?.map((v) => v === 't') ?? [true, true, true, true, true]) as Turns,
      alarm: s.fg?.includes('alarm'),
      silence: s.fg?.includes('silence'),
    })),
  };
}

function fromAlt(t: AltTrack): AltitudeTrack {
  return {
    code: t.c,
    takeOff: t.x?.takeOff !== undefined,
    copilotLands: t.x?.copilotLands !== undefined,
    spaces: t.s.map((s) => ({
      reroll: s.fg?.includes('reroll'),
      turbulence: s.fg?.includes('tur-wind'),
      badVisibility: s.fg?.includes('bad-vis'),
    })),
  };
}

/** The hash part of a link, or the input itself when it is not a URL. */
function payload(input: string): string {
  const text = input.trim();
  if (!/^https?:\/\//i.test(text)) return text.replace(/^#/, '');
  return new URL(text).hash.slice(1);
}

function decode(input: string): unknown {
  try {
    const text = payload(input);
    if (!text) throw new TrackError([{ path: '', message: 'link nie zawiera danych torów (brak części po znaku #)' }]);
    return /^[{[]/.test(text) ? JSON.parse(text) : JsonURL.parse(text, LIMITS);
  } catch (error) {
    if (error instanceof TrackError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new TrackError([{ path: '', message: `nie można odczytać linku z torami (${detail})` }]);
  }
}

/** Accepts a full generator URL, its bare hash, or plain JSON of version 0 or 1. Throws `TrackError`. */
export function parseGeneratorLink(urlOrHashOrJson: string): TrackSet {
  const raw = decode(urlOrHashOrJson);
  if (Array.isArray(raw)) return validateTrackSet({ approach: parseWith(V0, raw).map(fromApp), altitude: [] });
  if (typeof raw !== 'object' || raw === null || !('v' in raw)) {
    throw new TrackError([{ path: '', message: 'to nie są dane torów z generatora' }]);
  }
  if (raw.v !== 1) throw new TrackError([{ path: 'v', message: `nieznana wersja linku: ${JSON.stringify(raw.v)}` }]);
  const { app = [], alt = [] } = parseWith(V1, raw);
  return validateTrackSet({ approach: app.map(fromApp), altitude: alt.map(fromAlt) });
}

/** Keys of the flags that are on, in the order given. */
function flags<T extends string>(all: [T, boolean | undefined][]): T[] | undefined {
  const on = all.filter(([, value]) => value).map(([name]) => name);
  return on.length ? on : undefined;
}

// `undefined` members are left out by the serializer; the key order is the generator's.
function toApp(t: ApproachTrack) {
  return {
    n: t.name,
    c: t.code,
    s: t.spaces.map((s) => ({
      pc: s.planes || undefined,
      td: s.trafficDice || undefined,
      trn: s.turns.every(Boolean) ? undefined : s.turns.map((v) => (v ? 't' : 'f')),
      fg: flags([
        ['alarm', s.alarm],
        ['silence', s.silence],
      ]),
    })),
    m: t.modules.length ? t.modules : undefined,
    clr: t.color,
    x: t.takeOff ? { takeOff: {} } : undefined,
  };
}

function toAlt(t: AltitudeTrack) {
  return {
    c: t.code,
    s: t.spaces.map((s) => ({
      fg: flags([
        ['reroll', s.reroll],
        ['bad-vis', s.badVisibility],
        ['tur-wind', s.turbulence],
      ]),
    })),
    x:
      t.takeOff || t.copilotLands
        ? { takeOff: t.takeOff ? {} : undefined, copilotLands: t.copilotLands ? {} : undefined }
        : undefined,
  };
}

/** The link the generator itself would produce for these tracks. Throws `TrackError` for invalid data. */
export function toGeneratorLink(set: TrackSet, base: string = GENERATOR_URL): string {
  const { approach, altitude } = validateTrackSet(set);
  const data = {
    app: approach.length ? approach.map(toApp) : undefined,
    alt: altitude.length ? altitude.map(toAlt) : undefined,
    v: 1,
  };
  const url = new URL(base);
  // Through JSON to drop the `undefined` members before serializing.
  url.hash = JsonURL.stringify(JSON.parse(JSON.stringify(data))) ?? '';
  return url.href;
}
