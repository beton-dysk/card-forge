/**
 * The design generator understands its input (docs/studio.md, "Template pipeline"): card-read
 * v2 classification and the flat layout, the frame source decision, slot clean-up (duplicated
 * titles, icons in their area, the art slot), the wireframe at the target size, zone masks
 * from region geometry and the sanity checks that reject a blob mask like the one of the
 * failed 7 Wonders run, and the quality gate's verdict. No model calls.
 */
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { fakeCardRead, parseCardRead } from '../studio/server/pipeline/stages/card-read.ts';
import type { CardSlot } from '../studio/server/pipeline/stages/image-common.ts';
import { confirmFacts, dedupeSlots, frameSourceOf, freshFramePrompt, placeIcons, wireframeSvg, zoneBoxes } from '../studio/server/pipeline/stages/layout.ts';
import { parseVerdict, qualityWarning } from '../studio/server/pipeline/stages/quality-gate.ts';
import { boxMask, buildZones, checkMask, DEFAULT_MASK_LIMITS, geometryMasks, pieces, type RawRgb } from '../studio/server/pipeline/stages/zones.ts';

const WONDERS = 'Gra to 7 cudow swiata. Szata graficzna moze byc w stylu anime.';
const SIZE = { width: 65, height: 100 };

describe('card-read v2: classification and the flat layout', () => {
  it('reads a photo of many cards as a layout reference in a new style, with one flat card', () => {
    const r = parseCardRead(fakeCardRead({ request: WONDERS }));
    expect(r.input).toBe('many-cards');
    expect(r.intent).toEqual({ look: 'new-style', style: 'anime, cel-shaded, clean ink outlines, bright flat colours', photoUse: 'layout' });
    expect(r.understanding).toMatch(/^Rozumiem to tak:/);
    expect(r.regions.map((x) => `${x.id}:${x.kind}${x.zone ? `:${x.zone}` : ''}`)).toEqual([
      'band:band:kolor',
      'ribbon:title-ribbon',
      'cost:cost-column',
      'icons:icon-area',
      'art:art',
      'age:corner-marker',
    ]);
    // The title read twice is kept once; the icons sit in the icon area; the art region got its slot.
    expect(r.slots.map((s) => `${s.field}:${s.slotRole}:${s.kind}`)).toEqual(['title:title:text', 'cost:cost:list', 'icons:icons:list', 'value:value:value', 'art:art:art']);
    expect(r.slots.find((s) => s.field === 'icons')!.box).toEqual([0.25, 0.11, 0.5, 0.08]);
    expect(r.slots.find((s) => s.field === 'art')!.box).toEqual([0, 0.2, 1, 0.8]);
    expect(r.fixes).toHaveLength(3);
    expect(frameSourceOf(r)).toBe('generate');
  });

  it('a cropped single card in the same look is the only input whose photo becomes the frame', () => {
    const same = { look: 'same' as const };
    const fresh = { look: 'new-style' as const };
    expect(frameSourceOf({ input: 'single-card-cropped', intent: same })).toBe('edit');
    expect(frameSourceOf({ input: 'single-card-cropped', intent: fresh })).toBe('generate');
    for (const input of ['single-card-photo', 'many-cards', 'sketch', 'not-a-card'] as const) expect(frameSourceOf({ input, intent: same })).toBe('generate');
    expect(frameSourceOf(parseCardRead(fakeCardRead({})))).toBe('edit');
  });

  it('an answer without the v2 keys still parses (classified from croppedToEdge)', () => {
    const a = fakeCardRead({}) as Record<string, unknown>;
    for (const k of ['input', 'intent', 'regions', 'understanding', 'framePrompt']) delete a[k];
    const r = parseCardRead(a);
    expect(r.input).toBe('single-card-cropped');
    expect(r.intent.look).toBe('same');
    expect(r.regions).toEqual([]);
  });

  it('a region naming an unknown zone gets a zone of its own; zones of one colour merge', () => {
    const a = fakeCardRead({}) as { regions: Record<string, unknown>[]; zones: Record<string, unknown>[] };
    a.zones.push({ name: 'Gem', color: '#7a3b2e', description: 'the gem, same colour' });
    a.regions.push(
      { id: 'gem', kind: 'corner-marker', box: { x: 0.8, y: 0.8, w: 0.1, h: 0.1 }, zone: 'Gem', description: 'a gem' },
      { id: 'tab', kind: 'other', box: { x: 0, y: 0.9, w: 0.2, h: 0.1 }, zone: 'tab', description: 'a corner tab' },
    );
    const r = parseCardRead(a);
    expect(r.zones.map((z) => z.name)).toEqual(['accent', 'tab']);
    expect(r.regions.find((x) => x.id === 'gem')!.zone).toBe('accent');
    expect(r.regions.find((x) => x.id === 'tab')!.zone).toBe('tab');
    expect([...zoneBoxes(r).keys()]).toEqual(['accent', 'tab']);
  });
});

describe('slot clean-up', () => {
  const slot = (field: string, slotRole: CardSlot['slotRole'], kind: CardSlot['kind'], box: CardSlot['box']): CardSlot => ({ field, slotRole, kind, box, align: 'left', valign: 'top', role: 'body', color: '#000000', sampleText: '' });

  it('drops a slot overlapping an earlier one of the same role, keeps other roles and `other`', () => {
    const { slots, dropped } = dedupeSlots([
      slot('title', 'title', 'text', [0.2, 0.03, 0.6, 0.06]),
      slot('title_2', 'title', 'text', [0.25, 0.04, 0.5, 0.05]),
      slot('subtitle', 'subtitle', 'text', [0.2, 0.03, 0.6, 0.06]),
      slot('a', 'other', 'text', [0.1, 0.9, 0.2, 0.05]),
      slot('b', 'other', 'text', [0.1, 0.9, 0.2, 0.05]),
      slot('value', 'value', 'value', [0.1, 0.9, 0.1, 0.05]),
      slot('value_2', 'value', 'value', [0.8, 0.9, 0.1, 0.05]),
    ]);
    expect(slots.map((s) => s.field)).toEqual(['title', 'subtitle', 'a', 'b', 'value', 'value_2']);
    expect(dropped.map((s) => s.field)).toEqual(['title_2']);
  });

  it('moves icon slots into the icon area; nothing moves without one', () => {
    const area = { id: 'icons', kind: 'icon-area' as const, box: [0.25, 0.11, 0.5, 0.08] as [number, number, number, number], description: '' };
    const slots = [slot('icons', 'icons', 'list', [0.3, 0.5, 0.4, 0.08]), slot('icon', 'icon', 'icon', [0.3, 0.12, 0.1, 0.05]), slot('cost', 'cost', 'list', [0.03, 0.03, 0.11, 0.3])];
    expect(placeIcons(slots, [area])).toEqual(['icons']);
    expect(slots.map((s) => s.box)).toEqual([[0.25, 0.11, 0.5, 0.08], [0.3, 0.12, 0.1, 0.05], [0.03, 0.03, 0.11, 0.3]]);
    expect(placeIcons([slot('icons', 'icons', 'list', [0.3, 0.5, 0.4, 0.08])], [])).toEqual([]);
  });
});

describe('wireframe and the fresh frame prompt', () => {
  const read = parseCardRead(fakeCardRead({ request: WONDERS }));

  it('draws the layout at the target size (65x100 mm): regions, the tinted type-colour band, labelled slots', async () => {
    const svg = wireframeSvg(read, SIZE);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="65mm" height="100mm" viewBox="0 0 65 100"/);
    expect((svg.match(/class="region"/g) ?? []).length).toBe(6);
    expect((svg.match(/class="slot"/g) ?? []).length).toBe(5);
    // The band: 0..65 x 0..20 mm, filled with the zone colour.
    expect(svg).toContain('<g class="region" data-kind="band" data-zone="kolor"><rect x="0" y="0" width="65" height="20" fill="#b03a2e" fill-opacity="0.35"');
    expect(svg).toContain('pas · kolor typu (kolor)');
    for (const label of ['tytuł', 'koszt', 'rząd ikon', 'liczba', 'ilustracja']) expect(svg).toContain(`>${label}<`);
    // It renders (the panel shows it as a picture).
    const png = await sharp(Buffer.from(svg), { density: 96 }).png().toBuffer();
    expect((await sharp(png).metadata()).width).toBeGreaterThan(100);
  });

  it('escapes text and refuses odd colours', () => {
    const svg = wireframeSvg({ regions: [{ id: 'x', kind: 'band', box: [0, 0, 1, 0.2], zone: 'a"><script>', description: '' }], slots: [], zones: [{ name: 'a"><script>', color: 'red" onload="x', description: '' }] }, SIZE);
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('onload');
    expect(svg).toContain('fill="#888888"');
  });

  it('facts say what the picture is, the style, where the frame comes from and the size', () => {
    const facts = confirmFacts(read, SIZE, 'generate').join('\n');
    expect(facts).toMatch(/zdjęcie wielu kart; służy jako wzór układu/);
    expect(facts).toMatch(/nowy styl \(anime/);
    expect(facts).toMatch(/narysowana od nowa/);
    expect(facts).toMatch(/65×100 mm/);
  });

  it('the fresh frame prompt lists the regions with their place, greys the type colour and keeps panels empty', () => {
    const prompt = freshFramePrompt(read, SIZE);
    expect(prompt).toMatch(/Art style: anime/);
    expect(prompt).toMatch(/portrait card \(65×100 mm\)/);
    expect(prompt).toMatch(/- a band at x 0%–100%, y 0%–20%: the coloured top band.*neutral light grey/);
    expect(prompt).toMatch(/- a cost column at x 2%–15%, y 2%–37%/);
    expect(prompt).toMatch(/illustration area .*no illustration/);
    expect(prompt).toMatch(/no text, no letters, no numbers, no icons/);
    expect(prompt).toMatch(/do not copy any existing card/);
  });
});

/* ------------------------------------------------------------------ masks */

const W = 130;
const H = 200;

function picture(paint: (x: number, y: number) => [number, number, number] | undefined, bg: [number, number, number] = [236, 226, 204]): RawRgb {
  const data = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data.set(paint(x, y) ?? bg, (y * W + x) * 3);
  return { data, width: W, height: H };
}
const OPTS = { tolerance: 28, closeRadius: 2, alignRadius: 3, minCoverage: 0.002 };
const on = (alpha: Uint8Array, x: number, y: number) => alpha[y * W + x]! >= 128;
const png = (img: RawRgb) => sharp(Buffer.from(img.data), { raw: { width: img.width, height: img.height, channels: 3 } }).png().toBuffer();

describe('zone masks from geometry', () => {
  // A generated frame: the top band (0..20 %) painted neutral grey, a white title ribbon in it.
  const frame = picture((x, y) => {
    if (y < 40 && y >= 6 && y < 20 && x >= 26 && x < 104) return [252, 252, 250];
    if (y < 40) return [200, 200, 200];
    return undefined;
  });

  it('takes the band box, refined to the frame grey: the white ribbon stays out', () => {
    const [zone] = geometryMasks(frame, [{ name: 'kolor', color: '#b03a2e', boxes: [[0, 0, 1, 0.2]] }], OPTS);
    expect(zone!.source).toBe('geometry-frame');
    expect(on(zone!.alpha, 5, 5)).toBe(true);
    expect(on(zone!.alpha, 120, 35)).toBe(true);
    expect(on(zone!.alpha, 65, 13)).toBe(false);
    expect(on(zone!.alpha, 65, 60)).toBe(false);
    expect(zone!.coverage).toBeGreaterThan(0.12);
    expect(zone!.coverage).toBeLessThan(0.2);
  });

  it('falls back to the box itself when the frame has nothing grey or zone-coloured there', () => {
    const plain = picture(() => undefined);
    const [zone] = geometryMasks(plain, [{ name: 'kolor', color: '#b03a2e', boxes: [[0, 0, 1, 0.2]] }], OPTS);
    expect(zone!.source).toBe('geometry');
    expect(zone!.coverage).toBeCloseTo(0.2, 2);
  });

  it('boxMask and pieces', () => {
    const m = boxMask([[0, 0, 0.5, 0.1], [0.5, 0.5, 0.5, 0.5]], W, H);
    expect(pieces(m, W, H, 1)).toBe(2);
    expect(m.reduce((n, v) => n + v, 0)).toBe(65 * 20 + 65 * 100);
  });

  it('buildZones (geometry): a zone without a region is dropped with a warning; the photo is not used', async () => {
    const built = await buildZones(await png(frame), undefined, [
      { name: 'kolor', color: '#b03a2e', description: 'the band', boxes: [[0, 0, 1, 0.2]] },
      { name: 'gem', color: '#2e7d32', description: 'a gem' },
    ], { workSize: 200 }, { geometry: true });
    expect(built.zones.map((z) => `${z.name}:${z.source}`)).toEqual(['kolor:geometry-frame']);
    expect(built.warnings.join('\n')).toMatch(/„gem” nie ma obszaru w układzie/);
  });
});

describe('mask sanity checks', () => {
  const alphaOf = (paint: (x: number, y: number) => boolean) => Uint8Array.from({ length: W * H }, (_, i) => (paint(i % W, Math.floor(i / W)) ? 255 : 0));

  it('a clean band passes', () => {
    expect(checkMask(alphaOf((_x, y) => y < 40), W, H)).toBeUndefined();
  });

  it('rejects a huge mask (background, not an accent)', () => {
    expect(checkMask(alphaOf((_x, y) => y < 160), W, H)).toMatch(/obejmuje 80% karty/);
  });

  it('rejects a tiny mask', () => {
    expect(checkMask(alphaOf((x, y) => x < 2 && y < 2), W, H)).toMatch(/za mała/);
  });

  it('rejects scattered blobs (the failed run: a colour key over a photo of many cards)', () => {
    const blobs = alphaOf((x, y) => x % 26 < 9 && y % 25 < 8);
    expect(pieces(Uint8Array.from(blobs, (v) => (v ? 1 : 0)), W, H, 4)).toBeGreaterThan(DEFAULT_MASK_LIMITS.maxPieces);
    expect(checkMask(blobs, W, H)).toMatch(/rozpada się na \d+ oddzielnych plam/);
  });

  it('rejects a mask outside its region', () => {
    const region = boxMask([[0, 0, 1, 0.2]], W, H);
    expect(checkMask(alphaOf((_x, y) => y >= 100 && y < 140), W, H, DEFAULT_MASK_LIMITS, region)).toMatch(/wychodzi poza swój obszar/);
    expect(checkMask(alphaOf((_x, y) => y < 38), W, H, DEFAULT_MASK_LIMITS, region)).toBeUndefined();
  });

  it('buildZones (colour keying) drops a blob mask like the failed one, with a Polish warning', async () => {
    // A "photo" of many red cards at an angle: red patches all over the picture.
    const photo = picture((x, y) => ((x + y) % 32 < 10 && (x - y + 400) % 40 < 14 ? [176, 58, 46] : undefined));
    const built = await buildZones(await png(photo), await png(photo), [{ name: 'kolor', color: '#b03a2e', description: 'the band', boxes: [[0, 0, 1, 0.2]] }], { workSize: 200 });
    expect(built.zones).toEqual([]);
    expect(built.warnings.join('\n')).toMatch(/Strefa koloru „kolor” odrzucona: maska/);
  });
});

describe('quality gate verdict', () => {
  it('ok only when all checks pass; problems are listed (or named) when not', () => {
    expect(parseVerdict({ singleCard: true, clean: true, layoutMatches: true, problems: [] })).toEqual({ ok: true, problems: [] });
    const bad = parseVerdict({ singleCard: false, clean: true, layoutMatches: false, problems: [] });
    expect(bad.ok).toBe(false);
    expect(bad.problems).toEqual(['To nie wygląda na jedną, płaską kartę.', 'Układ karty nie zgadza się z opisem.']);
    expect(qualityWarning(bad)).toMatch(/^Kontrola jakości: wynik nie wygląda na pojedynczą, czystą kartę/);
  });
});
