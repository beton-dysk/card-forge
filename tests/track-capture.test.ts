import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TrackCaptureError,
  captureTrack,
  generatorBase,
  imageRefs,
  postProcessSvg,
  trackCacheKey,
  trackUrl,
} from '../studio/server/track-capture.ts';
import { parseGeneratorLink } from '../src/tracks/link.ts';
import type { TrackSet } from '../src/tracks/model.ts';

const set: TrackSet = {
  approach: [],
  altitude: [{ code: 'TST', spaces: [{ reroll: true }, {}] }],
};

/** Hand written; shaped like a serialized track, with no third-party content. */
const fixture =
  '<svg xmlns="http://www.w3.org/2000/svg" class="track-img" width="300" viewBox="0 0 200 500">' +
  '<filter id="f"><feColorMatrix values="1 0 0 0 0"/></filter>' +
  '<rect width="200" height="500" filter="url(#f)"/><text x="1">TST</text>' +
  '<image href="assets/a.png" width="10" height="10"/>' +
  '<image width="10" height="10" href="assets/a.png"/>' +
  '<image xlink:href="assets/b.svg?x=1&amp;y=2" width="10"/></svg>';

const images = new Map([
  ['assets/a.png', 'data:image/png;base64,QUFB'],
  ['assets/b.svg?x=1&y=2', 'data:image/svg+xml;base64,QkJC'],
]);

describe('track URL', () => {
  it('uses the configured generator', () => {
    expect(generatorBase({})).toBe('https://skyteam.fly.dev/');
    expect(generatorBase({ TRACK_GENERATOR_URL: ' ' })).toBe('https://skyteam.fly.dev/');
    const base = generatorBase({ TRACK_GENERATOR_URL: 'http://generator:3000/gen/' });
    const url = trackUrl(set, base);
    expect(url.startsWith('http://generator:3000/gen/#(')).toBe(true);
    expect(parseGeneratorLink(url)).toEqual(set);
  });

  it('wants exactly one track', () => {
    expect(() => trackUrl({ approach: [], altitude: [] })).toThrow(TrackCaptureError);
    expect(() => trackUrl({ approach: [], altitude: [...set.altitude, ...set.altitude] })).toThrow(/jeden tor/);
  });

  it('keys the cache by the link', () => {
    expect(trackCacheKey(trackUrl(set))).toMatch(/^[0-9a-f]{64}$/);
    expect(trackCacheKey(trackUrl(set))).not.toBe(trackCacheKey(trackUrl(set, 'http://generator/')));
  });
});

describe('SVG post-processing', () => {
  it('lists each external image once', () => {
    expect(imageRefs(fixture)).toEqual(['assets/a.png', 'assets/b.svg?x=1&y=2']);
  });

  it('inlines the images and sets the print size', () => {
    const svg = postProcessSvg(fixture, images);
    expect(svg).toMatch(/^<svg width="51mm" height="127.5mm" /);
    expect(svg).not.toContain('width="300"');
    expect(svg).not.toContain('assets/');
    expect(svg.match(/href="data:image\/png;base64,QUFB"/g)).toHaveLength(2);
    expect(svg).toContain('xlink:href="data:image/svg+xml;base64,QkJC"');
    expect(svg).toContain('filter="url(#f)"');
    expect(imageRefs(svg)).toEqual([]);
  });

  it('adds a missing namespace', () => {
    expect(postProcessSvg('<svg viewBox="0 0 51 102"></svg>', new Map())).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="51mm" height="102mm" viewBox="0 0 51 102"></svg>',
    );
  });

  it.each([
    ['a missing image', fixture, new Map<string, string>()],
    ['no viewBox', '<svg></svg>', images],
    ['not an SVG', '<div></div>', images],
    ['an external link', '<svg viewBox="0 0 1 1"><use href="http://x/y.svg#a"/></svg>', images],
    ['an external style url', '<svg viewBox="0 0 1 1"><rect style="fill:url(&quot;http://x/y&quot;)"/></svg>', images],
  ])('rejects %s', (_, svg, map) => {
    expect(() => postProcessSvg(svg, map)).toThrow(TrackCaptureError);
  });
});

describe('captureTrack', () => {
  const noBrowser = () => Promise.reject(new Error('no browser expected'));

  it('answers from the cache without a browser', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'track-cache-'));
    try {
      const url = trackUrl(set, 'http://generator/');
      await writeFile(join(cacheDir, `${trackCacheKey(url)}.svg`), '<svg/>');
      const result = await captureTrack(set, { base: 'http://generator/', cacheDir, browser: noBrowser });
      expect(result).toEqual({ svg: '<svg/>', url, cached: true });
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  // Needs Chromium and the network: TRACK_CAPTURE_LIVE=1 npx vitest run tests/track-capture.test.ts
  it.skipIf(!process.env.TRACK_CAPTURE_LIVE)(
    'captures a track from the generator',
    async () => {
      const { svg, cached } = await captureTrack(set);
      expect(cached).toBe(false);
      expect(svg).toContain('width="51mm"');
      expect(svg).toContain('href="data:image/');
      expect(imageRefs(svg)).toEqual([]);
    },
    90_000,
  );
});
