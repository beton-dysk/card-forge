import { describe, expect, it } from 'vitest';
import { CardForgeError } from '../src/errors.ts';
import { checkCard, presetVars, templateFields } from '../src/fields.ts';
import { followBox, growAnchors, growBox, layoutBoxes, type Size } from '../src/grow.ts';
import { Library } from '../src/library.ts';
import { loadDeck, loadTemplate, validateDeck } from '../src/loader.ts';
import { followCycle, TemplateSchema, type Box } from '../src/schema.ts';

const BASE = { styles: { s: { font: 'X', size: 8 } }, fonts: [{ family: 'X' }] };

function parse(layers: unknown[], extra: Record<string, unknown> = {}) {
  return TemplateSchema.safeParse({ ...BASE, ...extra, layers });
}

function messages(r: ReturnType<typeof parse>): string[] {
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('zones schema', () => {
  it('defaults blend, maskMode and opacity, and keeps zones empty when absent', () => {
    const r = parse([
      { type: 'image', src: 'frame.svg', box: [0, 0, 63, 88], zones: [{ mask: 'masks/band.png', color: 'var(--kolor)' }] },
      { type: 'image', src: 'art.png', box: [0, 0, 63, 88] },
    ]);
    expect(r.success).toBe(true);
    const [a, b] = r.data!.layers;
    expect(a!.type === 'image' && a!.zones).toEqual([{ mask: 'masks/band.png', color: 'var(--kolor)', blend: 'color', maskMode: 'alpha', opacity: 1 }]);
    expect(b!.type === 'image' && b!.zones).toEqual([]);
  });

  it('rejects unknown blend modes and zones without a colour', () => {
    expect(parse([{ type: 'image', src: 'f.svg', box: [0, 0, 1, 1], zones: [{ mask: 'm.png', color: 'red', blend: 'screen' }] }]).success).toBe(false);
    expect(parse([{ type: 'image', src: 'f.svg', box: [0, 0, 1, 1], zones: [{ mask: 'm.png' }] }]).success).toBe(false);
    expect(parse([{ type: 'text', field: 'a', style: 's', box: [0, 0, 1, 1], zones: [] }]).success).toBe(false);
  });

  it('adds no card fields (the studio form stays the same)', () => {
    const r = parse(
      [
        { type: 'image', src: 'frame.svg', box: [0, 0, 63, 88], zones: [{ mask: 'm.svg', color: 'var(--kolor)' }] },
        { id: 'name', type: 'text', field: 'nazwa', style: 's', box: [10, 5, 20, 6], grow: { max: 40 } },
        { type: 'image', src: 'plate.svg', box: [9, 4, 22, 8], follow: { layer: 'name' } },
      ],
      { vars: { kolor: '#888' }, varsBy: { kolor: { czerwony: { kolor: '#c62828' } } } },
    );
    expect(r.success).toBe(true);
    const fields = templateFields(r.data!.layers, r.data!.varsBy);
    expect([...fields.keys()].sort()).toEqual(['kolor', 'nazwa']);
    expect(fields.get('kolor')!.kinds).toEqual(new Set(['preset']));
  });
});

describe('grow and follow schema', () => {
  it('accepts grow on text, richtext and badges with defaults', () => {
    const r = parse([
      { id: 't', type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5], grow: { max: 30 } },
      { type: 'richtext', field: 'b', style: 's', box: [0, 10, 10, 5], grow: { axis: 'y', max: 20, anchor: 'end' } },
      { type: 'badge', field: 'c', icon: 'coin', style: 's', box: [0, 20, 5, 5], grow: { axis: 'both', max: [9, 6], anchor: ['center', 'start'] } },
    ]);
    expect(messages(r)).toEqual([]);
    const [t] = r.data!.layers;
    expect(t!.type === 'text' && t!.grow).toEqual({ axis: 'x', max: 30 });
  });

  it('rejects grow on other layers and max below the box', () => {
    expect(parse([{ type: 'image', src: 'x.svg', box: [0, 0, 1, 1], grow: { max: 5 } }]).success).toBe(false);
    expect(messages(parse([{ type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5], grow: { max: 8 } }]))).toEqual([
      'layers.0.grow.max: max width 8 is smaller than the box width 10',
    ]);
    expect(messages(parse([{ type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5], grow: { axis: 'both', max: [12, 4] } }]))).toEqual([
      'layers.0.grow.max: max height 4 is smaller than the box height 5',
    ]);
    // The other axis is not checked.
    expect(parse([{ type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5], grow: { axis: 'y', max: 6 } }]).success).toBe(true);
    expect(parse([{ type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5], grow: {} }]).success).toBe(false);
  });

  it('defaults follow edges to all four, and checks edges and the followed layer', () => {
    const ok = parse([
      { id: 'name', type: 'text', field: 'a', style: 's', box: [0, 0, 10, 5] },
      { type: 'image', src: 'p.svg', box: [0, 0, 12, 7], follow: { layer: 'name', pad: 1 } },
      { type: 'icon', name: 'coin', box: [0, 0, 3, 3], follow: { layer: 'image-1', edges: ['right'] } },
    ]);
    expect(messages(ok)).toEqual([]);
    expect(ok.data!.layers[1]!.follow).toEqual({ layer: 'name', edges: ['left', 'right', 'top', 'bottom'], pad: 1, move: false });
    expect(messages(parse([{ type: 'image', src: 'p.svg', box: [0, 0, 1, 1], follow: { layer: 'nope' } }]))).toEqual([
      'layers.0.follow.layer: unknown layer "nope" (layers: image-0)',
    ]);
    expect(parse([{ id: 'a', type: 'image', src: 'p.svg', box: [0, 0, 1, 1] }, { type: 'image', src: 'q.svg', box: [0, 0, 1, 1], follow: { layer: 'a', edges: ['middle'] } }]).success).toBe(false);
    expect(parse([{ id: 'a', type: 'image', src: 'p.svg', box: [0, 0, 1, 1] }, { type: 'image', src: 'q.svg', box: [0, 0, 1, 1], follow: { layer: 'a', edges: ['left', 'left'] } }]).success).toBe(false);
    expect(messages(parse([{ id: 'a', type: 'image', src: 'p.svg', box: [0, 0, 1, 1] }, { type: 'image', src: 'q.svg', box: [0, 0, 1, 1], follow: { layer: 'a', move: true, pad: 1 } }]))).toEqual([
      'layers.1.follow.pad: `pad` only applies when stretching (not with `move`)',
    ]);
  });

  it('rejects follow cycles, also through several layers and onto itself', () => {
    const img = (id: string, follows: string) => ({ id, type: 'image', src: 'p.svg', box: [0, 0, 1, 1], follow: { layer: follows } });
    expect(messages(parse([img('a', 'b'), img('b', 'c'), img('c', 'a')]))).toEqual(['layers.0.follow: follow cycle: a -> b -> c -> a']);
    expect(messages(parse([img('a', 'a')]))).toEqual(['layers.0.follow: follow cycle: a -> a']);
    expect(parse([img('a', 'b'), { id: 'b', type: 'image', src: 'p.svg', box: [0, 0, 1, 1] }, img('c', 'a')]).success).toBe(true);
  });

  it('followCycle ends chains at unknown layers', () => {
    expect(followCycle([{ id: 'a', follows: 'x' }, { id: 'b', follows: 'a' }])).toBeNull();
    expect(followCycle([{ id: 'a', follows: 'b' }, { id: 'b', follows: 'c' }, { id: 'c', follows: 'b' }])).toEqual(['b', 'c', 'b']);
  });
});

/** A fake measurement: `chars` characters 2 mm wide, 4 mm per line, wrapped at the width. */
const textOf = (chars: number) => (width: number | null): Size => {
  const perLine = width === null ? chars : Math.max(1, Math.floor(width / 2));
  return { width: width === null ? chars * 2 : Math.min(width, chars * 2), height: Math.ceil(chars / perLine) * 4 };
};

describe('growBox', () => {
  const base: Box = [10, 20, 20, 5];

  it('keeps the designed box as the minimum', () => {
    expect(growBox(base, { axis: 'x', max: 40 }, ['start', 'start'], textOf(4))).toEqual(base);
    expect(growBox(base, { axis: 'both', max: [40, 20] }, ['center', 'center'], textOf(4))).toEqual(base);
  });

  it('grows along x up to max, from the anchor', () => {
    expect(growBox(base, { axis: 'x', max: 40 }, ['start', 'start'], textOf(15))).toEqual([10, 20, 30, 5]);
    expect(growBox(base, { axis: 'x', max: 40 }, ['end', 'start'], textOf(15))).toEqual([0, 20, 30, 5]);
    expect(growBox(base, { axis: 'x', max: 40 }, ['center', 'start'], textOf(15))).toEqual([5, 20, 30, 5]);
    // Longer than max: the box stops at max, the rest is up to text fitting.
    expect(growBox(base, { axis: 'x', max: 40 }, ['center', 'start'], textOf(50))).toEqual([0, 20, 40, 5]);
  });

  it('grows along y with the text wrapped at the box width', () => {
    // 20 mm wide = 10 chars per line; 25 chars = 3 lines = 12 mm.
    expect(growBox(base, { axis: 'y', max: 30 }, ['start', 'start'], textOf(25))).toEqual([10, 20, 20, 12]);
    expect(growBox(base, { axis: 'y', max: 30 }, ['start', 'end'], textOf(25))).toEqual([10, 13, 20, 12]);
    expect(growBox(base, { axis: 'y', max: 8 }, ['start', 'center'], textOf(25))).toEqual([10, 18.5, 20, 8]);
  });

  it('grows both ways: width first, then height at that width', () => {
    // max width 30 = 15 chars per line; 40 chars = 3 lines = 12 mm.
    expect(growBox(base, { axis: 'both', max: [30, 30] }, ['start', 'start'], textOf(40))).toEqual([10, 20, 30, 12]);
    expect(growBox(base, { axis: 'both', max: 30 }, ['end', 'end'], textOf(40))).toEqual([0, 13, 30, 12]);
  });
});

describe('growAnchors', () => {
  it('follows the text align and valign unless given', () => {
    expect(growAnchors({}, undefined, 'top')).toEqual(['start', 'start']);
    expect(growAnchors({}, 'center', 'middle')).toEqual(['center', 'center']);
    expect(growAnchors({}, 'right', 'bottom')).toEqual(['end', 'end']);
    expect(growAnchors({}, 'justify', undefined)).toEqual(['start', 'start']);
    expect(growAnchors({ anchor: 'end' }, 'center', 'middle')).toEqual(['end', 'end']);
    expect(growAnchors({ anchor: ['center', 'start'] }, 'right', 'bottom')).toEqual(['center', 'start']);
  });
});

describe('followBox', () => {
  const leader: Box = [10, 10, 20, 5];
  const plate: Box = [8, 9, 24, 7]; // 2 mm left/right, 1 mm top/bottom around the leader

  it('keeps the designed distances on the listed edges', () => {
    const grown: Box = [5, 10, 30, 5];
    expect(followBox(plate, leader, grown, { edges: ['left', 'right', 'top', 'bottom'] })).toEqual([3, 9, 34, 7]);
    expect(followBox(plate, leader, grown, { edges: ['right'] })).toEqual([8, 9, 29, 7]);
    expect(followBox(plate, leader, [10, 10, 20, 9], { edges: ['bottom'] })).toEqual([8, 9, 24, 11]);
  });

  it('uses pad instead of the designed distance', () => {
    expect(followBox(plate, leader, [5, 10, 30, 5], { edges: ['left', 'right', 'top', 'bottom'], pad: 1.5 })).toEqual([3.5, 8.5, 33, 8]);
  });

  it('stretches a box when only one of its edges follows', () => {
    const badge: Box = [32, 10, 4, 5];
    expect(followBox(badge, leader, [10, 10, 26, 5], { edges: ['right'] })).toEqual([32, 10, 10, 5]);
  });

  it('moves instead of stretching with `move`', () => {
    const below: Box = [10, 16, 20, 4];
    // The title wrapped to a second line: the text below moves down with its bottom edge.
    expect(followBox(below, leader, [10, 10, 20, 9], { edges: ['bottom'], move: true })).toEqual([10, 20, 20, 4]);
    // A badge right of a name that grew to the right.
    expect(followBox([32, 10, 4, 5], leader, [10, 10, 26, 5], { edges: ['right'], move: true })).toEqual([38, 10, 4, 5]);
    // Both edges of an axis: the leader's centre (a centred name grew 6 mm each way: no move).
    expect(followBox([32, 10, 4, 5], leader, [4, 10, 32, 5], { edges: ['left', 'right'], move: true })).toEqual([32, 10, 4, 5]);
    expect(followBox([32, 10, 4, 5], leader, [4, 10, 32, 5], { edges: ['left'], move: true })).toEqual([26, 10, 4, 5]);
  });

  it('never collapses below 0.01 mm', () => {
    expect(followBox([0, 0, 5, 5], [0, 0, 5, 5], [0, 0, 1, 1], { edges: ['left'], pad: -10 })[2]).toBe(0.01);
  });
});

describe('layoutBoxes', () => {
  const grows = (sizes: Record<string, number>) => (layer: { id: string }, box: Box): Box | null =>
    sizes[layer.id] === undefined ? null : [box[0], box[1], Math.max(box[2], sizes[layer.id]!), box[3]];

  it('lays out leaders first, whatever the layer order', () => {
    const layers = [
      { id: 'plate', box: [8, 9, 24, 7] as Box, follow: { layer: 'name', edges: ['left', 'right'] as const, pad: undefined } },
      { id: 'name', box: [10, 10, 20, 5] as Box },
      { id: 'shadow', box: [9, 10, 26, 7] as Box, follow: { layer: 'plate', edges: ['right'] as const } },
    ];
    const boxes = layoutBoxes(layers, grows({ name: 30 }));
    expect(boxes.get('name')).toEqual([10, 10, 30, 5]);
    expect(boxes.get('plate')).toEqual([8, 9, 34, 7]);
    expect(boxes.get('shadow')).toEqual([9, 10, 36, 7]);
  });

  it('lets a layer follow first and then grow', () => {
    const layers = [
      { id: 'title', box: [10, 10, 20, 5] as Box },
      { id: 'sub', box: [10, 16, 10, 4] as Box, follow: { layer: 'title', edges: ['bottom'] as const, move: true } },
    ];
    const boxes = layoutBoxes(layers, (l, box) => (l.id === 'title' ? [10, 10, 20, 9] : l.id === 'sub' ? [box[0], box[1], 15, box[3]] : null));
    expect(boxes.get('sub')).toEqual([10, 20, 15, 4]);
  });

  it('keeps unchanged boxes and ignores unknown leaders', () => {
    const layers = [{ id: 'a', box: [1, 2, 3, 4] as Box, follow: { layer: 'zz', edges: ['left'] as const } }];
    expect(layoutBoxes(layers, () => null).get('a')).toEqual([1, 2, 3, 4]);
  });

  it('throws on a cycle', () => {
    const layers = [
      { id: 'a', box: [0, 0, 1, 1] as Box, follow: { layer: 'b', edges: ['left'] as const } },
      { id: 'b', box: [0, 0, 1, 1] as Box, follow: { layer: 'a', edges: ['left'] as const } },
    ];
    expect(() => layoutBoxes(layers, () => null)).toThrow(/follow cycle/);
  });
});

const ZONE_TEMPLATE = `
fonts: [{ family: Oswald }]
vars: { kolor: "#888" }
varsBy:
  kolor:
    niebieski: { kolor: "#1e5bb8" }
    czerwony: { kolor: "#c62828" }
styles:
  name: { font: Oswald, size: 9 }
layers:
  - { id: frame, type: image, src: frame.svg, box: [-3, -3, 69, 94], zones: [{ mask: masks/band.svg, color: "var(--kolor)" }] }
  - { id: plate, type: image, src: plate.svg, box: [14, 6, 35, 8], fit: fill, follow: { layer: name } }
  - { id: name, type: text, field: nazwa, style: name, align: center, box: [16, 7, 31, 6], grow: { max: 55 } }
`;

function zoneLib(template = ZONE_TEMPLATE, extra: Record<string, string> = {}) {
  const files: Record<string, string> = {
    'templates/z/template.yaml': template,
    'templates/z/frame.svg': '<svg/>',
    'templates/z/plate.svg': '<svg/>',
    'templates/z/masks/band.svg': '<svg/>',
    'decks/d/deck.yaml': 'template: z\ncards:\n  - { id: a, nazwa: Kabel, kolor: czerwony }\n',
    ...extra,
  };
  return new Library(Object.entries(files).map(([path, text]) => ({ path, origin: 'public' as const, text })));
}

describe('loading zones', () => {
  it('resolves masks to URLs', async () => {
    const t = await loadTemplate(zoneLib(), 'z');
    expect([...t.masks.keys()]).toEqual(['masks/band.svg']);
    const deck = await loadDeck(zoneLib(), 'd');
    expect(validateDeck(zoneLib(), deck, t)).toEqual([]);
  });

  it('reports a missing mask with its path', async () => {
    const lib = zoneLib(ZONE_TEMPLATE.replace('masks/band.svg', 'masks/missing.png'));
    const err = await loadTemplate(lib, 'z').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardForgeError);
    expect((err as CardForgeError).problems).toEqual([{ path: 'layers[0].zones[0].mask', message: 'mask not found: templates/z/masks/missing.png' }]);
  });

  it('rejects a follow cycle when loading', async () => {
    const lib = zoneLib(ZONE_TEMPLATE.replace('grow: { max: 55 } }', 'grow: { max: 55 }, follow: { layer: plate } }'));
    await expect(loadTemplate(lib, 'z')).rejects.toThrow(/follow cycle: plate -> name -> plate/);
  });

  it('varsBy picks the zone colour var from a card field', async () => {
    const t = await loadTemplate(zoneLib(), 'z');
    expect(presetVars(t.def.varsBy, { kolor: 'czerwony' }).vars).toEqual({ kolor: '#c62828' });
    expect(presetVars(t.def.varsBy, { kolor: 'niebieski' }).vars).toEqual({ kolor: '#1e5bb8' });
    expect(checkCard(t.layers, { nazwa: 'Kabel', kolor: 'czerwony' }, { varsBy: t.def.varsBy })).toMatchObject({ missingFields: [], unknownFields: [] });
  });
});
