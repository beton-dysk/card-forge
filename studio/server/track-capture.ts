/**
 * Captures the graphic of one flight track (`tor-lotu`) from the community track generator: opens
 * the track's link in headless Chromium, takes the `<svg class="track-img">` it draws, inlines
 * its images and sizes it for print.
 *
 * The generator has no licence and its art comes from the published game: captured graphics are
 * private. Keep them in the studio workspace or CF_PRIVATE_DIR, never in git, an image or the
 * published library.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext } from '@playwright/test';
import { GENERATOR_URL, toGeneratorLink } from '../../src/tracks/link.ts';
import type { TrackSet } from '../../src/tracks/model.ts';
import type { RenderPool } from './render.ts';

/** The width the generator prints a track at (`.track-img` in its print style). */
export const TRACK_WIDTH_MM = 51;

/** Part of the cache key: bump it when the post-processing changes. */
const FORMAT = 1;

/** A failed capture; the message is user facing, so Polish. */
export class TrackCaptureError extends Error {
  override name = 'TrackCaptureError';
}

/** Runs `fn` with a browser. The capture opens its own context in it and closes it again. */
export type WithBrowser = <T>(fn: (browser: Browser) => Promise<T>) => Promise<T>;

/** Borrows the browser of the studio's render session. */
export function poolBrowser(pool: Pick<RenderPool, 'use'>): WithBrowser {
  return (fn) =>
    pool.use((session) => {
      const browser = session.page.context().browser();
      if (!browser) throw new TrackCaptureError('Przeglądarka do renderowania jest niedostępna.');
      return fn(browser);
    });
}

/** A browser of its own, for the CLI. */
export const launchBrowser: WithBrowser = async (fn) => {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
};

export function generatorBase(env: Record<string, string | undefined> = process.env): string {
  return env.TRACK_GENERATOR_URL?.trim() || GENERATOR_URL;
}

function singleTrack(set: TrackSet): { code: string } {
  const tracks = [...set.approach, ...set.altitude];
  const [track] = tracks;
  if (!track || tracks.length !== 1) {
    throw new TrackCaptureError(`Przechwytywany może być dokładnie jeden tor naraz (podano: ${tracks.length}).`);
  }
  return track;
}

/** The generator URL which draws the single track of `set`. */
export function trackUrl(set: TrackSet, base: string = generatorBase()): string {
  singleTrack(set);
  return toGeneratorLink(set, base);
}

export function trackCacheKey(url: string): string {
  return createHash('sha256').update(`${FORMAT}\n${url}`).digest('hex');
}

/* ------------------------------------------------------------------ SVG post-processing */

const IMAGE_HREF = /(<image\b[^>]*?\s(?:xlink:)?href=")([^"]*)(")/g;

const decodeAttribute = (value: string): string =>
  value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/** The distinct image references of the SVG which still have to be inlined. */
export function imageRefs(svg: string): string[] {
  const refs = [...svg.matchAll(IMAGE_HREF)].map((m) => decodeAttribute(m[2]!));
  return [...new Set(refs.filter((ref) => !ref.startsWith('data:')))];
}

/** Height for the print width, from the viewBox of the root element. */
function heightMm(root: string): number {
  const box = /\sviewBox="([^"]*)"/.exec(root)?.[1]?.trim().split(/[\s,]+/).map(Number);
  const [, , width, height] = box ?? [];
  if (!width || !height || !(width > 0) || !(height > 0)) {
    throw new TrackCaptureError('Generator torów narysował grafikę bez prawidłowego viewBox.');
  }
  return Math.round((TRACK_WIDTH_MM * height * 1000) / width) / 1000;
}

/**
 * Makes the generator's SVG standalone: every `<image>` gets its data URI from `images` (keyed by
 * the reference as written) and the root gets the print size. Throws if anything external is left.
 */
export function postProcessSvg(svg: string, images: ReadonlyMap<string, string>): string {
  const inlined = svg.replace(IMAGE_HREF, (match, before: string, ref: string, after: string) => {
    if (ref.startsWith('data:')) return match;
    const data = images.get(decodeAttribute(ref));
    if (data === undefined) throw new TrackCaptureError(`Brakuje obrazka toru: ${decodeAttribute(ref)}`);
    return `${before}${data}${after}`;
  });
  const sized = inlined.replace(/^\s*<svg\b[^>]*>/, (root) => {
    const height = heightMm(root);
    const bare = root.replace(/\s(?:width|height)="[^"]*"/g, '');
    const xmlns = /\sxmlns="/.test(bare) ? '' : ' xmlns="http://www.w3.org/2000/svg"';
    return bare.replace(/^\s*<svg/, `<svg${xmlns} width="${TRACK_WIDTH_MM}mm" height="${height}mm"`);
  });
  if (!sized.startsWith('<svg')) throw new TrackCaptureError('Generator torów nie zwrócił grafiki SVG.');
  if (/\s(?:xlink:)?href="(?!data:|#)|url\(\s*(?:&quot;|['"])?(?!#|data:|&quot;|['"])|@import/.test(sized)) {
    throw new TrackCaptureError('Grafika toru nadal odwołuje się do zewnętrznych plików.');
  }
  return sized;
}

/* ------------------------------------------------------------------ capture */

export interface CaptureOptions {
  /** Default: launch a Chromium for this call. */
  browser?: WithBrowser;
  /** Default: TRACK_GENERATOR_URL, else the hosted generator. */
  base?: string;
  /** Directory of finished captures (private data); omitted: no cache. */
  cacheDir?: string;
  /** Limit for loading the page and for the track to appear, ms (default 30 000). */
  timeout?: number;
}

export interface CapturedTrack {
  svg: string;
  /** The generator link the graphic comes from. */
  url: string;
  cached: boolean;
}

const firstLine = (error: unknown): string => String(error instanceof Error ? error.message : error).split('\n')[0]!;

async function draw(context: BrowserContext, url: string, code: string, timeout: number): Promise<string> {
  const page = await context.newPage();
  const unreachable = (detail: string) => new TrackCaptureError(`Nie można połączyć się z generatorem torów ${new URL(url).origin} (${detail}).`);
  const response = await page.goto(url, { timeout }).catch((error: unknown) => {
    throw unreachable(firstLine(error));
  });
  if (response && !response.ok()) throw unreachable(`HTTP ${response.status()}`);

  // The page holds a copy for the screen and one for printing; both are the same drawing.
  const track = await page.waitForSelector('svg.track-img', { state: 'attached', timeout }).catch((error: unknown) => {
    throw new TrackCaptureError(`Generator torów nie narysował toru (${firstLine(error)}).`);
  });
  const { markup, title } = await track.evaluate((element) => {
    const copy = element.cloneNode(true) as Element;
    // Text inherits the page's font, which the standalone file would lose.
    copy.setAttribute('font-family', getComputedStyle(element).fontFamily);
    return {
      markup: new XMLSerializer().serializeToString(copy),
      title: element.querySelector(':scope > text')?.textContent ?? '',
    };
  });
  // A link the generator cannot read makes it draw its built-in sample instead.
  if (title !== code) {
    throw new TrackCaptureError(`Generator torów narysował inny tor (kod „${title}” zamiast „${code}”): nie odczytał linku.`);
  }

  const origin = new URL(url).origin;
  const images = new Map<string, string>();
  for (const ref of imageRefs(markup)) {
    const source = new URL(ref, page.url());
    if (source.origin !== origin) throw new TrackCaptureError(`Obrazek toru spoza generatora: ${source.href}`);
    const image = await context.request.get(source.href, { timeout }).catch((error: unknown) => {
      throw unreachable(firstLine(error));
    });
    const type = image.headers()['content-type']?.split(';')[0]?.trim() ?? '';
    // A single page app answers missing files with its HTML and status 200.
    if (!image.ok() || !type.startsWith('image/')) {
      throw new TrackCaptureError(`Nie można pobrać obrazka toru ${source.pathname} (HTTP ${image.status()}, ${type || 'brak typu'}).`);
    }
    images.set(ref, `data:${type};base64,${(await image.body()).toString('base64')}`);
  }
  return postProcessSvg(markup, images);
}

/** The standalone SVG of the single track of `set`, 51 mm wide. Throws `TrackCaptureError`. */
export async function captureTrack(set: TrackSet, options: CaptureOptions = {}): Promise<CapturedTrack> {
  const { code } = singleTrack(set);
  const url = trackUrl(set, options.base ?? generatorBase());
  const file = options.cacheDir === undefined ? undefined : join(options.cacheDir, `${trackCacheKey(url)}.svg`);
  if (file) {
    const svg = await readFile(file, 'utf8').catch(() => undefined);
    if (svg !== undefined) return { svg, url, cached: true };
  }

  const svg = await (options.browser ?? launchBrowser)(async (browser) => {
    // A clean context: the render session's cookies and headers must not reach a third party.
    const context = await browser.newContext();
    try {
      return await draw(context, url, code, options.timeout ?? 30_000);
    } finally {
      await context.close();
    }
  });

  if (file) {
    await mkdir(options.cacheDir!, { recursive: true });
    // Rename, so a reader never sees a half written capture.
    const partial = `${file}.${randomUUID()}.tmp`;
    await writeFile(partial, svg);
    await rename(partial, file);
  }
  return { svg, url, cached: false };
}
