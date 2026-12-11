/**
 * The design generator (docs/studio.md, "Template pipeline"): colour zone masks cut locally
 * from synthetic pictures (keying, alignment to the frame, cleaning, neutral frame), card-read
 * roles and zones, default grow of titles and body text, and a design with zones that loads,
 * validates and recolours through a game type's colorBy. No model calls.
 */
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { Library } from '../src/library.ts';
import { loadDeck, loadTemplate, validateDeck } from '../src/loader.ts';
import { parseGame } from '../src/game-schema.ts';
import { checkTypeAgainstDesign, compileType, designSlots, designZones } from '../studio/server/game-compile.ts';
import { fakeCardRead, MAX_ZONES, neutralZonesRule, parseCardRead, roleAndKind } from '../studio/server/pipeline/stages/card-read.ts';
import type { ZoneMask } from '../studio/server/pipeline/stages/image-common.ts';
import { buildSampleDeck, buildTemplate, contrastColor, defaultGrow, designSummary, RECOLOUR_CARD } from '../studio/server/pipeline/stages/template-build.ts';
import { buildZones, dilate, erode, neutralise, rgbToLab, zoneMasks, type RawRgb } from '../studio/server/pipeline/stages/zones.ts';

const W = 200;
const H = 280;
const PAPER: [number, number, number] = [232, 222, 200];
const RED: [number, number, number] = [198, 40, 40];
const DARK_RED: [number, number, number] = [150, 30, 30];
const GREY: [number, number, number] = [208, 208, 208];

/** A picture filled with `bg`, then `paint` per pixel (undefined keeps the background). */
function picture(paint: (x: number, y: number) => [number, number, number] | undefined, bg = PAPER, w = W, h = H): RawRgb {
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = paint(x, y) ?? bg;
      data.set(c, (y * w + x) * 3);
    }
  }
  return { data, width: w, height: h };
}

/** The test card: a red band (rows 100..159, shaded on the right) with white "letters" in it, and a red speck. */
const photo = picture((x, y) => {
  if (x >= 20 && x < 22 && y >= 20 && y < 22) return RED;
  if (y >= 100 && y < 160) {
    // Letters: 3 px wide, 10 px tall strokes.
    if (y >= 120 && y < 130 && x >= 40 && x < 160 && x % 8 < 3) return [250, 250, 250];
    return x < 100 ? RED : DARK_RED;
  }
  return undefined;
});

const OPTS = { tolerance: 28, closeRadius: 3, alignRadius: 5, minCoverage: 0.002 };
const inMask = (alpha: Uint8Array, x: number, y: number) => alpha[y * W + x]! >= 128;

describe('zone masks', () => {
  it('keys the zone colour on the photo, aligns it to the neutral frame and cleans it', () => {
    // The redraw: the band painted neutral grey, 4 px lower, no letters.
    const frame = picture((_x, y) => (y >= 104 && y < 164 ? GREY : undefined));
    const [zone, ...rest] = zoneMasks(photo, frame, [{ name: 'accent', color: '#c62828' }], OPTS);
    expect(rest).toEqual([]);
    expect(zone).toMatchObject({ name: 'accent', source: 'frame-grey' });
    // The frame's band, not the photo's: rows 104..163.
    for (const x of [5, 60, 100, 150, 195]) {
      expect(inMask(zone!.alpha, x, 106)).toBe(true);
      expect(inMask(zone!.alpha, x, 161)).toBe(true);
      expect(inMask(zone!.alpha, x, 100)).toBe(false);
      expect(inMask(zone!.alpha, x, 167)).toBe(false);
    }
    // Where the letters were, and on the shaded half: inside. The speck: gone.
    expect(inMask(zone!.alpha, 41, 125)).toBe(true);
    expect(inMask(zone!.alpha, 150, 140)).toBe(true);
    expect(inMask(zone!.alpha, 20, 20)).toBe(false);
    expect(zone!.coverage).toBeCloseTo(60 / H, 1);
  });

  it('falls back to the photo (letters filled in) when the frame does not line up', () => {
    const frame = picture(() => undefined);
    const [zone] = zoneMasks(photo, frame, [{ name: 'accent', color: '#c62828' }], OPTS);
    expect(zone!.source).toBe('photo');
    expect(inMask(zone!.alpha, 41, 125)).toBe(true);
    expect(inMask(zone!.alpha, 100, 102)).toBe(true);
    expect(inMask(zone!.alpha, 100, 170)).toBe(false);
  });

  it('uses the frame colour when the redraw kept it, gives each pixel to its nearest zone and drops absent colours', () => {
    const two = picture((x, y) => (y >= 100 && y < 160 ? (x < 100 ? RED : [30, 90, 180]) : undefined));
    const zones = zoneMasks(two, two, [
      { name: 'red', color: '#c62828' },
      { name: 'blue', color: '#1e5bb8' },
      { name: 'green', color: '#2e7d32' },
    ], OPTS);
    expect(zones.map((z) => `${z.name}:${z.source}`)).toEqual(['red:frame-color', 'blue:frame-color']);
    expect(inMask(zones[0]!.alpha, 50, 130)).toBe(true);
    expect(inMask(zones[0]!.alpha, 150, 130)).toBe(false);
    expect(inMask(zones[1]!.alpha, 150, 130)).toBe(true);
  });

  it('morphology: dilation grows and erosion shrinks a square, the card edge does not erode', () => {
    const m = new Uint8Array(10 * 10);
    m[5 * 10 + 5] = 1;
    expect(dilate(m, 10, 10, 1).reduce((n, v) => n + v, 0)).toBe(9);
    expect(erode(dilate(m, 10, 10, 1), 10, 10, 1).reduce((n, v) => n + v, 0)).toBe(1);
    expect(erode(new Uint8Array(100).fill(1), 10, 10, 2).reduce((n, v) => n + v, 0)).toBe(100);
  });

  it('neutralises the frame under a zone: the median goes white, shading stays, the rest is untouched', () => {
    const frame = picture((x, y) => (y >= 100 && y < 160 ? (x < 120 ? RED : DARK_RED) : undefined));
    const alpha = Uint8Array.from({ length: W * H }, (_, i) => (Math.floor(i / W) >= 100 && Math.floor(i / W) < 160 ? 255 : 0));
    const out = neutralise(frame, [alpha]);
    const px = (x: number, y: number) => [...out.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
    expect(px(50, 130)).toEqual([255, 255, 255]);
    const shade = px(150, 130);
    expect(shade[0]).toBe(shade[1]);
    expect(shade[0]).toBeLessThan(255);
    expect(shade[0]).toBeGreaterThan(150);
    expect(px(50, 50)).toEqual(PAPER);
  });

  it('builds the files from pictures: masks with alpha, the neutral frame at full size, warnings', async () => {
    const png = (img: RawRgb) => sharp(Buffer.from(img.data), { raw: { width: img.width, height: img.height, channels: 3 } }).png().toBuffer();
    const frame = picture((_x, y) => (y >= 100 && y < 160 ? GREY : undefined));
    const built = await buildZones(await png(frame), await png(photo), [
      { name: 'accent', color: '#c62828', description: 'the band' },
      { name: 'gem', color: '#2e7d32', description: 'a green gem' },
    ], { workSize: 140 });
    expect(built.zones).toEqual([{ name: 'accent', color: '#c62828', description: 'the band', mask: 'zones/accent.png', coverage: expect.any(Number), source: 'frame-grey' }]);
    expect(built.warnings.join('\n')).toMatch(/„gem” .*nie znaleziono/);
    const mask = await sharp(built.masks.get('accent')!).raw().toBuffer({ resolveWithObject: true });
    expect(mask.info.channels).toBe(4);
    expect(mask.info.height).toBe(140);
    const alphaAt = (x: number, y: number) => mask.data[(y * mask.info.width + x) * 4 + 3]!;
    expect(alphaAt(50, 65)).toBe(255);
    expect(alphaAt(50, 20)).toBe(0);
    const meta = await sharp(built.frame).metadata();
    expect([meta.width, meta.height]).toEqual([W, H]);
    expect((await sharp(built.overview).metadata()).height).toBe(140);
  });

  it('Lab conversion: white, black and red', () => {
    expect(rgbToLab(255, 255, 255)[0]).toBeCloseTo(100, 0);
    expect(rgbToLab(0, 0, 0)[0]).toBeCloseTo(0, 5);
    const [L, a, b] = rgbToLab(255, 0, 0);
    expect(L).toBeCloseTo(53.2, 0);
    expect(a).toBeCloseTo(80.1, 0);
    expect(b).toBeCloseTo(67.2, 0);
  });
});

describe('card-read roles and zones', () => {
  it('names the fields by role and keeps kinds consistent with roles', () => {
    const r = parseCardRead(fakeCardRead({}));
    expect(r.slots.map((s) => `${s.field}:${s.slotRole}:${s.kind}`)).toEqual(['title:title:text', 'cost:cost:value', 'art:art:art', 'body:body:richtext']);
    expect(roleAndKind('icons', 'text')).toEqual({ role: 'icons', kind: 'list' });
    expect(roleAndKind('other', 'art')).toEqual({ role: 'art', kind: 'art' });
    expect(roleAndKind('body', 'text')).toEqual({ role: 'body', kind: 'richtext' });
    expect(roleAndKind('value', 'value')).toEqual({ role: 'value', kind: 'value' });
  });

  it('gives a second slot of a role a numbered name and `other` its own name', () => {
    const a = fakeCardRead({}) as { slots: Record<string, unknown>[] };
    const box = { x: 0.1, y: 0.9, w: 0.2, h: 0.05 };
    // A second value elsewhere (one in the same place would be a duplicate and dropped).
    const box2 = { x: 0.7, y: 0.9, w: 0.2, h: 0.05 };
    a.slots.push(
      { id: 'v', role: 'value', kind: 'value', field: '', box, align: 'center', valign: 'middle', fontRole: 'number', color: '#000', sampleText: '4' },
      { id: 'v2', role: 'value', kind: 'value', field: '', box: box2, align: 'center', valign: 'middle', fontRole: 'number', color: '#000', sampleText: '5' },
      { id: 'set', role: 'other', kind: 'text', field: 'Set name', box, align: 'left', valign: 'middle', fontRole: 'body', color: '#000', sampleText: 'Podstawka' },
    );
    expect(parseCardRead(a).slots.slice(4).map((s) => s.field)).toEqual(['value', 'value_2', 'set_name']);
  });

  it('normalises zones: real colours, unique names, no palette var names, at most MAX_ZONES', () => {
    const a = fakeCardRead({}) as Record<string, unknown>;
    a.zones = [
      { name: 'Band', color: 'C62828', description: 'the band' },
      { name: 'band', color: '#1e5bb8', description: 'the gem' },
      { name: 'again', color: '#c62828', description: 'same colour again' },
      { name: 'color-1', color: '#2e7d32', description: 'corners' },
      { name: 'x', color: 'nope', description: '' },
      { name: 'more', color: '#e6b800', description: '' },
    ];
    const r = parseCardRead(a);
    expect(r.zones.map((z) => `${z.name} ${z.color}`)).toEqual(['band #c62828', 'band-2 #1e5bb8', 'color-1-zone #2e7d32']);
    expect(r.zones).toHaveLength(MAX_ZONES);
    expect(neutralZonesRule(r.zones)).toMatch(/neutral light grey.*the band \(now #c62828\)/);
    expect(neutralZonesRule([])).toBe('');
  });
});

describe('default grow', () => {
  const size = { width: 63, height: 88 };
  it('titles grow sideways up to the next slot, body text down to the next slot', () => {
    // Title at 6..36 mm, a cost box at 50 mm in the same row: room up to 50 mm, capped at 1.6x.
    expect(defaultGrow({ slotRole: 'title', kind: 'text', align: 'left', valign: 'middle' }, [6, 3, 30, 7], [[50, 3, 7, 7]], size)).toEqual({ axis: 'x', max: 44 });
    // Centred: both ways, limited by the nearer side (safe area at 3 mm).
    expect(defaultGrow({ slotRole: 'title', kind: 'text', align: 'center', valign: 'middle' }, [16, 3, 31, 7], [], size)).toEqual({ axis: 'x', max: 49.6 });
    // Body text 50..70 mm, flavour below at 75 mm.
    expect(defaultGrow({ slotRole: 'body', kind: 'richtext', align: 'left', valign: 'top' }, [6, 50, 51, 20], [[6, 75, 51, 6]], size)).toEqual({ axis: 'y', max: 25 });
    // No room, numbers and art never grow.
    expect(defaultGrow({ slotRole: 'title', kind: 'text', align: 'left', valign: 'middle' }, [6, 3, 30, 7], [[36.2, 3, 7, 7]], size)).toBeUndefined();
    expect(defaultGrow({ slotRole: 'cost', kind: 'value', align: 'center', valign: 'middle' }, [50, 3, 7, 7], [], size)).toBeUndefined();
    expect(defaultGrow({ slotRole: 'art', kind: 'art', align: 'left', valign: 'top' }, [5, 12, 53, 35], [], size)).toBeUndefined();
  });
});

describe('a design with zones', () => {
  const zones: ZoneMask[] = [{ name: 'accent', color: '#c62828', description: 'the band', mask: 'zones/accent.png', coverage: 0.2, source: 'frame-grey' }];
  const read = parseCardRead(fakeCardRead({}));
  const size = { width: 63, height: 88 };
  const template = buildTemplate(read, { size, name: read.name, frame: 'frame.png', reference: 'reference.png', icons: ['coin'], zones });
  const deck = buildSampleDeck(read, { template: 'projekt', deck: 'projekt-sample' }, read.name, ['coin'], zones);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M2 2L22 2L22 22Z"/></svg>';
  const lib = () =>
    new Library([
      { path: 'templates/projekt/template.yaml', origin: 'public', text: stringify(template) },
      { path: 'templates/projekt/frame.png', origin: 'public', url: 'file:///frame.png' },
      { path: 'templates/projekt/reference.png', origin: 'public', url: 'file:///reference.png' },
      { path: 'templates/projekt/zones/accent.png', origin: 'public', url: 'file:///accent.png' },
      { path: 'templates/projekt/icons/coin.svg', origin: 'public', text: svg },
      { path: 'decks/projekt-sample/deck.yaml', origin: 'public', text: stringify(deck) },
    ]);

  it('loads with the zone wired to a var whose default is the original colour, and the sample (incl. the recoloured card) validates', async () => {
    const t = await loadTemplate(lib(), 'projekt');
    const frame = t.layers[0]!;
    expect(frame.type === 'image' && frame.zones).toEqual([{ mask: 'zones/accent.png', color: 'var(--accent)', blend: 'multiply', maskMode: 'alpha', opacity: 1 }]);
    expect(t.masks.has('zones/accent.png')).toBe(true);
    expect(t.def.vars.accent).toBe('#c62828');
    expect(t.layers.map((l) => l.id)).toEqual(['frame', 'title', 'cost', 'art', 'body']);
    const title = t.layers.find((l) => l.id === 'title')!;
    expect('grow' in title && title.grow).toMatchObject({ axis: 'x' });
    const body = t.layers.find((l) => l.id === 'body')!;
    expect('grow' in body && body.grow).toMatchObject({ axis: 'y' });
    const d = await loadDeck(lib(), 'projekt-sample');
    expect(d.cards.map((c) => c.id)).toEqual(['wzor', 'krotka', 'dluga', RECOLOUR_CARD]);
    expect(d.cards[3]!.vars).toEqual({ accent: contrastColor('#c62828') });
    expect(contrastColor('#c62828')).not.toBe('#c62828');
    expect(validateDeck(lib(), d, t)).toEqual([]);
  });

  it('summarises slots and zones for the result view', () => {
    const s = designSummary(read, { template: 'projekt', deck: 'projekt-sample' }, read.name, zones, template);
    expect(s.slots.map((x) => `${x.id}:${x.role}:${x.grow ?? '-'}`)).toEqual(['title:title:x', 'cost:cost:-', 'art:art:-', 'body:body:y']);
    expect(s.zones).toEqual([{ name: 'accent', color: '#c62828', description: 'the band', coverage: 0.2 }]);
  });

  it('a game type paints the zone from its colour variable (colorBy)', async () => {
    const t = await loadTemplate(lib(), 'projekt');
    const parsed = parseGame({
      name: 'Bomb Busters',
      private: true,
      variables: { kolor: { values: { niebieski: '#1e5bb8', zolty: '#e6b800', czerwony: '#c62828' } } },
      types: [
        {
          id: 'kabel',
          name: 'Kabel',
          design: 'projekt',
          fields: [
            { id: 'numer', label: 'Numer', kind: 'number', slot: 'title', required: true, range: [1, 12] },
            { id: 'kolor', label: 'Kolor', kind: 'choice', variable: 'kolor', required: true },
          ],
          colorBy: { accent: 'kolor' },
        },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'));
    const type = parsed.game.types[0]!;
    const design = { id: 'projekt', raw: template, loaded: t };
    // The roles are the slots a type maps its fields to; the zone is what colorBy names.
    expect(designSlots(t).map((s) => s.slot)).toEqual(['title', 'cost', 'art', 'body']);
    expect(designZones(t).map((z) => z.name)).toEqual(['accent']);
    expect(checkTypeAgainstDesign(type, design, type.bindings.podstawowy!)).toEqual([]);
    const compiled = compileType('bomb-busters', parsed.game, type, design);
    expect(compiled.template.varsBy).toEqual({ kolor: { niebieski: { accent: '#1e5bb8' }, zolty: { accent: '#e6b800' }, czerwony: { accent: '#c62828' } } });
  });

  it('a coloured dictionary drives accent and deep without colorBy', async () => {
    const t = await loadTemplate(lib(), 'projekt');
    const parsed = parseGame({
      name: 'Osada',
      private: true,
      variables: { kategoria: { values: { wojsko: '#c86420', nauka: { color: '#208040', deep: '#001100' } } } },
      types: [{ id: 'karta', name: 'Karta', design: 'projekt', fields: [{ id: 'category', label: 'Kategoria', kind: 'choice', variable: 'kategoria' }] }],
    });
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'));
    // The design has its own presets for `category` (no slot shows it) and a `deep` var.
    const raw = { ...template, vars: { ...(template.vars as object), deep: '#000000' }, varsBy: { category: { wojsko: { accent: '#ffffff' } } } };
    const loaded = { layers: t.layers, def: { ...t.def, vars: { ...t.def.vars, deep: '#000000' } } };
    const compiled = compileType('osada', parsed.game, parsed.game.types[0]!, { id: 'projekt', raw, loaded });
    expect(compiled.template.varsBy).toEqual({
      category: { wojsko: { accent: '#c86420', deep: '#824115' }, nauka: { accent: '#208040', deep: '#001100' } },
    });
  });
});
