import { describe, expect, it } from 'vitest';
import { GENERATOR_URL, parseGeneratorLink, toGeneratorLink } from '../src/tracks/link.ts';
import { TrackError, splitLink, validateTrackSet, type TrackSet, type Turns } from '../src/tracks/model.ts';

const all: Turns = [true, true, true, true, true];
const straight: Turns = [false, false, true, false, false];

const landing: TrackSet = {
  approach: [
    {
      name: 'Kraków & okolice (noc), 1: a+b #2',
      code: 'KRK',
      color: 'auto',
      modules: ['ice', 'fuel'],
      spaces: [
        { planes: 0, trafficDice: 0, turns: all },
        { planes: 2, trafficDice: 1, turns: straight, alarm: true },
        { planes: 3, trafficDice: 3, turns: [true, true, false, false, false], alarm: true, silence: true },
      ],
    },
  ],
  altitude: [{ code: '123', spaces: [{ reroll: true }, { badVisibility: true, turbulence: true }, {}] }],
};

const takeOff: TrackSet = {
  approach: [
    {
      name: 'true',
      code: '',
      color: 'green',
      takeOff: true,
      modules: [],
      spaces: [
        { planes: 1, trafficDice: 0, turns: all, silence: true },
        { planes: 0, trafficDice: 0, turns: all },
      ],
    },
  ],
  altitude: [{ code: 'T', takeOff: true, copilotLands: true, spaces: [{}, { reroll: true }] }],
};

const problem = (input: string): TrackError => {
  try {
    parseGeneratorLink(input);
  } catch (error) {
    expect(error).toBeInstanceOf(TrackError);
    return error as TrackError;
  }
  throw new Error(`expected a TrackError for ${input}`);
};

describe('generator links', () => {
  it.each([
    ['landing', landing],
    ['take-off', takeOff],
  ])('round-trips the %s set', (_, set) => {
    const link = toGeneratorLink(set);
    expect(link.startsWith(`${GENERATOR_URL}#(`)).toBe(true);
    expect(parseGeneratorLink(link)).toEqual(set);
    expect(parseGeneratorLink(new URL(link).hash)).toEqual(set);
    expect(parseGeneratorLink(new URL(link).hash.slice(1))).toEqual(set);
  });

  it('omits default fields', () => {
    const set: TrackSet = {
      approach: [
        {
          name: 'A',
          code: 'B',
          modules: [],
          spaces: [
            { planes: 0, trafficDice: 0, turns: all },
            { planes: 1, trafficDice: 0, turns: straight, alarm: false },
          ],
        },
      ],
      altitude: [],
    };
    expect(toGeneratorLink(set)).toBe(`${GENERATOR_URL}#(app:((n:A,c:B,s:((),(pc:1,trn:(f,f,t,f,f))))),v:1)`);
  });

  it('reads hand-made v1 and v0 links', () => {
    const v1 = parseGeneratorLink('https://skyteam.fly.dev/#(alt:((c:X,s:((fg:(reroll)),()),x:(copilotLands:()))),v:1)');
    expect(v1).toEqual({ approach: [], altitude: [{ code: 'X', copilotLands: true, spaces: [{ reroll: true }, {}] }] });

    const v0 = parseGeneratorLink('((n:Old,c:O,s:((),(td:2)),m:(wind),x:(takeOff:())))');
    expect(v0.altitude).toEqual([]);
    expect(v0.approach[0]).toEqual({
      name: 'Old',
      code: 'O',
      takeOff: true,
      modules: ['wind'],
      spaces: [
        { planes: 0, trafficDice: 0, turns: all },
        { planes: 0, trafficDice: 2, turns: all },
      ],
    });
  });

  it('reads plain JSON of both versions', () => {
    const tracks = [{ n: 'J', c: 'J', s: [{ pc: 1 }, {}], m: [] }];
    const v0 = parseGeneratorLink(JSON.stringify(tracks));
    expect(v0.approach[0]?.spaces[0]?.planes).toBe(1);
    expect(parseGeneratorLink(JSON.stringify({ app: tracks, v: 1 }))).toEqual(v0);
  });

  it('reads a link with many long tracks', () => {
    const track = { ...landing.approach[0]!, spaces: Array(12).fill(landing.approach[0]!.spaces[2]!) };
    const set: TrackSet = { approach: Array(40).fill(track), altitude: [] };
    expect(parseGeneratorLink(toGeneratorLink(set))).toEqual(set);
  });

  it.each([
    '',
    'https://skyteam.fly.dev/',
    'https://[bad',
    '(app:',
    '%zz',
    '{"v":1,',
    'hello',
    '{"app":[]}',
    '(v:2)',
    '((n:A,c:B,s:(())))',
    '(app:((n:A,c:B,s:((pc:9),()))),v:1)',
    '(app:((n:A,c:B,s:((),()),m:(rocket))),v:1)',
    '(app:((c:B,s:((),()))),v:1)',
  ])('rejects %j with a typed error', (input) => {
    expect(problem(input).message).not.toBe('');
  });

  it('explains problems in Polish with a path', () => {
    const error = problem('(app:((n:A,c:B,s:(()))),v:1)');
    expect(error.problems[0]?.path).toBe('app[0].s');
    expect(error.message).toContain('co najmniej 2 pola');
    expect(problem('(v:1,app:((c:B,s:((),()))))').message).toContain('Nieprawidłowe dane');
  });

  it('validates the set before building a link', () => {
    const bad = { approach: [{ name: 'A', code: 'B', modules: [], spaces: [] }], altitude: [] };
    expect(() => toGeneratorLink(bad)).toThrow(TrackError);
    expect(() => validateTrackSet({ approach: [] })).toThrow(TrackError);
  });

  it('splits a set into one set per track', () => {
    const parts = splitLink({
      approach: [...landing.approach, ...takeOff.approach],
      altitude: landing.altitude,
    });
    expect(parts).toEqual([
      { approach: landing.approach, altitude: [] },
      { approach: takeOff.approach, altitude: [] },
      { approach: [], altitude: landing.altitude },
    ]);
  });
});
