import { describe, expect, it } from 'vitest';
import { parseGeneratorLink, toGeneratorLink } from '../src/tracks/link.ts';
import { TrackError, type AltitudeTrack, type ApproachTrack } from '../src/tracks/model.ts';
import { editUrl, gameLink, isTrackElement, planPaste, type TrackCards } from '../studio/ui/track-link.ts';

const space = { planes: 0, trafficDice: 0, turns: [true, true, true, true, true] as ApproachTrack['spaces'][number]['turns'] };
const approach = (code: string, planes = 0): ApproachTrack => ({ name: `Lotnisko ${code}`, code, modules: [], spaces: [{ ...space, planes }, space] });
const altitude = (code: string): AltitudeTrack => ({ code, spaces: [{ reroll: true }, {}] });
const link = (a: ApproachTrack[] = [], b: AltitudeTrack[] = []) => toGeneratorLink({ approach: a, altitude: b });
const card = (id: string, value: string) => ({ id, values: { link: value, graphic: 'art/x.svg' } });

const cards = (): TrackCards => ({
  podejscie: [card('poz', link([approach('POZ')])), card('waw', link([approach('WAW')]))],
  wysokosc: [card('poz', link([], [altitude('POZ')]))],
});

describe('pasting a generator link', () => {
  it('updates the card with the same code and element, creates the others, keeps the rest', () => {
    const changes = planPaste(link([approach('POZ', 2), approach('KRK')], [altitude('POZ'), altitude('KRK')]), cards());
    expect(changes.map((c) => [c.typeId, c.code, c.action, c.card])).toEqual([
      ['podejscie', 'POZ', 'update', 'poz'],
      ['podejscie', 'KRK', 'create', undefined],
      ['wysokosc', 'POZ', 'same', 'poz'],
      ['wysokosc', 'KRK', 'create', undefined],
    ]);
    expect(parseGeneratorLink(changes[0]!.link)).toEqual({ approach: [approach('POZ', 2)], altitude: [] });
  });

  it('gives each card one track, the identical one first', () => {
    const changes = planPaste(link([approach('POZ', 1), approach('POZ')]), cards());
    expect(changes.map((c) => [c.action, c.card])).toEqual([['create', undefined], ['same', 'poz']]);
  });

  it('recaptures an identical track whose picture is missing', () => {
    const all = cards();
    delete (all.podejscie[0]!.values as Record<string, unknown>).graphic;
    expect(planPaste(link([approach('POZ')]), all)[0]).toMatchObject({ action: 'update', card: 'poz' });
  });

  it('refuses an unreadable link', () => {
    expect(() => planPaste('https://skyteam.fly.dev/#nonsense', cards())).toThrow(TrackError);
  });
});

describe('the whole game link', () => {
  it('holds every track and reports cards without one', () => {
    const all = cards();
    all.wysokosc.push({ id: 'nowa', values: {} });
    const { link: whole, count, skipped } = gameLink(all);
    expect([count, skipped]).toEqual([3, ['nowa']]);
    expect(parseGeneratorLink(whole!)).toEqual({ approach: [approach('POZ'), approach('WAW')], altitude: [altitude('POZ')] });
    expect(planPaste(whole!, cards()).every((c) => c.action === 'same')).toBe(true);
  });

  it('is empty without tracks', () => {
    expect(gameLink({ podejscie: [], wysokosc: [] }).link).toBeNull();
  });
});

describe('opening a card in the generator', () => {
  it('keeps a web link and builds one for bare data', () => {
    const own = link([approach('POZ')]).replace('skyteam.fly.dev', 'generator.example');
    expect(editUrl(` ${own} `)).toBe(own);
    expect(editUrl(new URL(own).hash)).toBe(link([approach('POZ')]));
    expect(() => editUrl('javascript:alert(1)')).toThrow(TrackError);
  });

  it('is offered for the track elements only', () => {
    expect(isTrackElement('tor-lotu', 'wysokosc')).toBe(true);
    expect(isTrackElement('bomba', 'podejscie')).toBe(false);
  });
});
