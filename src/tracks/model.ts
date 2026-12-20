/**
 * Flight track (`tor-lotu`) data model: approach and altitude tracks of a co-operative landing
 * game. Pure module for Node and the browser. Validation messages are user facing, so Polish.
 *
 * Parsed values are canonical: flags that are off are omitted, `turns` with no arrow at all
 * means "no restriction" (all arrows), which is how the link format reads it too.
 *
 * Colour: omitted `color` means an uncoloured strip; `auto` lets the link's generator pick a
 * difficulty colour when it draws. The colour is not computed here.
 */
import { z } from 'zod';
import { formatPath, type Problem } from '../errors.ts';

export const MIN_SPACES = 2;
export const MAX_SPACES = 12;
export const TRACK_COLORS = ['black', 'red', 'yellow', 'green', 'auto'] as const;
export const TRACK_MODULES = ['skill1', 'skill2', 'ice', 'intern', 'fuel', 'leak', 'wind'] as const;

/** Allowed axis arrows, left to right; index 2 is straight ahead. */
export type Turns = [boolean, boolean, boolean, boolean, boolean];

export type TrackColor = (typeof TRACK_COLORS)[number];
export type TrackModule = (typeof TRACK_MODULES)[number];

export interface ApproachSpace {
  planes: number;
  trafficDice: number;
  turns: Turns;
  alarm?: boolean;
  silence?: boolean;
}

export interface ApproachTrack {
  name: string;
  code: string;
  color?: TrackColor;
  takeOff?: boolean;
  modules: TrackModule[];
  spaces: ApproachSpace[];
}

export interface AltitudeSpace {
  reroll?: boolean;
  turbulence?: boolean;
  badVisibility?: boolean;
}

export interface AltitudeTrack {
  code: string;
  takeOff?: boolean;
  copilotLands?: boolean;
  spaces: AltitudeSpace[];
}

export interface TrackSet {
  approach: ApproachTrack[];
  altitude: AltitudeTrack[];
}

export class TrackError extends Error {
  readonly problems: Problem[];

  constructor(problems: Problem[]) {
    super(problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)).join('; '));
    this.name = 'TrackError';
    this.problems = problems;
  }
}

/** Validates with Polish messages and throws `TrackError`. */
export function parseWith<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input, { error: z.locales.pl().localeError });
  if (result.success) return result.data;
  throw new TrackError(result.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })));
}

/** Drops `false` and `undefined` entries, so equal tracks compare equal. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== false && v !== undefined)) as T;
}

const flag = z.boolean().optional();

export const spaceCount = <T extends z.ZodType>(space: T) =>
  z
    .array(space)
    .min(MIN_SPACES, `tor musi mieć co najmniej ${MIN_SPACES} pola`)
    .max(MAX_SPACES, `tor może mieć najwyżej ${MAX_SPACES} pól`);

const dice = z.number().int('musi być liczbą całkowitą').min(0, 'nie może być mniej niż 0').max(3, 'nie może być więcej niż 3');

const ApproachSpaceSchema = z
  .object({
    planes: dice,
    trafficDice: dice,
    turns: z
      .tuple([z.boolean(), z.boolean(), z.boolean(), z.boolean(), z.boolean()], { error: 'musi mieć 5 wartości tak/nie' })
      .transform((t): Turns => (t.some(Boolean) ? t : [true, true, true, true, true])),
    alarm: flag,
    silence: flag,
  })
  .transform(compact);

const ApproachTrackSchema = z
  .object({
    name: z.string(),
    code: z.string(),
    color: z.enum(TRACK_COLORS).optional(),
    takeOff: flag,
    modules: z.array(z.enum(TRACK_MODULES)),
    spaces: spaceCount(ApproachSpaceSchema),
  })
  .transform(compact);

const AltitudeTrackSchema = z
  .object({
    code: z.string(),
    takeOff: flag,
    copilotLands: flag,
    spaces: spaceCount(z.object({ reroll: flag, turbulence: flag, badVisibility: flag }).transform(compact)),
  })
  .transform(compact);

export const TrackSetSchema = z.object({
  approach: z.array(ApproachTrackSchema),
  altitude: z.array(AltitudeTrackSchema),
});

export function validateTrackSet(input: unknown): TrackSet {
  return parseWith(TrackSetSchema, input);
}

/** One set per track, approach tracks first, so each card can carry its own link. */
export function splitLink(set: TrackSet): TrackSet[] {
  return [
    ...set.approach.map((track) => ({ approach: [track], altitude: [] })),
    ...set.altitude.map((track) => ({ approach: [], altitude: [track] })),
  ];
}
