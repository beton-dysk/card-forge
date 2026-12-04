/**
 * Layout of growing boxes (`grow`) and the layers that follow them (`follow`). Pure math in
 * mm; measuring the content is injected, so this runs in Node too. See docs/design.md.
 */
import type { Box, Edge, Grow, GrowAnchor } from './schema.ts';

/** What a layer's `follow` needs for layout (schema: FollowSchema). */
export interface FollowSpec {
  layer: string;
  edges: readonly Edge[];
  pad?: number;
  move?: boolean;
}

export interface Size {
  width: number;
  height: number;
}

/** Anchor per axis: [x, y]. */
export type Anchors = readonly [GrowAnchor, GrowAnchor];

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max);

/**
 * Anchors of a growing box: `grow.anchor` when given, else x from the text align
 * (left/justify = start, center, right = end) and y from valign (top, middle, bottom).
 */
export function growAnchors(grow: Pick<Grow, 'anchor'>, align?: string, valign?: string): Anchors {
  if (grow.anchor !== undefined) return typeof grow.anchor === 'string' ? [grow.anchor, grow.anchor] : grow.anchor;
  const x: GrowAnchor = align === 'center' ? 'center' : align === 'right' ? 'end' : 'start';
  const y: GrowAnchor = valign === 'middle' ? 'center' : valign === 'bottom' ? 'end' : 'start';
  return [x, y];
}

/** Largest [width, height] of a growing box (a number applies to both axes). */
export function growMax(grow: Pick<Grow, 'max'>): [number, number] {
  return typeof grow.max === 'number' ? [grow.max, grow.max] : [grow.max[0], grow.max[1]];
}

function place(start: number, size: number, grown: number, anchor: GrowAnchor): number {
  if (anchor === 'start') return start;
  if (anchor === 'end') return start + size - grown;
  return start + (size - grown) / 2;
}

/**
 * The box grown to its content. `measure(null)` gives the content's natural size without
 * wrapping, `measure(width)` its size wrapped at `width` (mm). The designed box is the
 * minimum and `grow.max` the maximum; the anchor side stays put (center grows both ways).
 * Content larger than `max` is left to text fitting.
 */
export function growBox(base: Box, grow: Pick<Grow, 'axis' | 'max'>, anchors: Anchors, measure: (width: number | null) => Size): Box {
  const [x, y, w, h] = base;
  const [maxW, maxH] = growMax(grow);
  let width = w;
  let height = h;
  if (grow.axis !== 'y') width = clamp(measure(null).width, w, Math.max(w, maxW));
  if (grow.axis !== 'x') height = clamp(measure(width).height, h, Math.max(h, maxH));
  return [r4(place(x, w, width, anchors[0])), r4(place(y, h, height, anchors[1])), r4(width), r4(height)];
}

interface Edges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const edgesOf = ([x, y, w, h]: Box): Edges => ({ left: x, right: x + w, top: y, bottom: y + h });

/** Outward distance from the leader's edge to the follower's edge. */
function gap(edge: Edge, own: Edges, leader: Edges): number {
  return edge === 'left' || edge === 'top' ? leader[edge] - own[edge] : own[edge] - leader[edge];
}

/**
 * The follower's box after its leader moved or grew from `leaderBase` to `leader`.
 * Stretch: every listed edge keeps its designed distance to the same edge of the leader (or
 * `pad` mm, outwards); the other edges stay; width and height never go below 0.01 mm.
 * `move`: the box keeps its size and moves by the movement of the listed leader edges (the
 * average when both edges of an axis are listed, i.e. the leader's centre).
 */
export function followBox(own: Box, leaderBase: Box, leader: Box, follow: Omit<FollowSpec, 'layer'>): Box {
  const base = edgesOf(own);
  const from = edgesOf(leaderBase);
  const to = edgesOf(leader);
  if (follow.move) {
    const shift = (edges: Edge[]) => {
      const listed = edges.filter((e) => follow.edges.includes(e));
      return listed.length ? listed.reduce((sum, e) => sum + to[e] - from[e], 0) / listed.length : 0;
    };
    return [r4(own[0] + shift(['left', 'right'])), r4(own[1] + shift(['top', 'bottom'])), own[2], own[3]];
  }
  const out = { ...base };
  for (const edge of follow.edges) {
    const d = follow.pad ?? gap(edge, base, from);
    out[edge] = edge === 'left' || edge === 'top' ? to[edge] - d : to[edge] + d;
  }
  const width = Math.max(out.right - out.left, 0.01);
  const height = Math.max(out.bottom - out.top, 0.01);
  return [r4(out.left), r4(out.top), r4(width), r4(height)];
}

export interface LayoutLayer {
  id: string;
  box: Box;
  follow?: FollowSpec;
}

/**
 * Final boxes of all layers, independent of their order: a followed layer is laid out
 * before its followers. Each layer first follows its leader (if any), then `grow(layer,
 * box)` may grow it (return null to keep the box). Throws on a follow cycle (the loader
 * rejects those). A follower of an unknown layer keeps its box.
 */
export function layoutBoxes<L extends LayoutLayer>(layers: readonly L[], grow: (layer: L, box: Box) => Box | null): Map<string, Box> {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const out = new Map<string, Box>();
  const busy = new Set<string>();
  const visit = (layer: L): Box => {
    const done = out.get(layer.id);
    if (done) return done;
    if (busy.has(layer.id)) throw new Error(`follow cycle at layer "${layer.id}"`);
    busy.add(layer.id);
    let box = layer.box;
    const leader = layer.follow ? byId.get(layer.follow.layer) : undefined;
    if (leader && layer.follow) box = followBox(box, leader.box, visit(leader), layer.follow);
    box = grow(layer, box) ?? box;
    busy.delete(layer.id);
    out.set(layer.id, box);
    return box;
  };
  layers.forEach(visit);
  return out;
}

export const sameBox = (a: Box, b: Box): boolean => a.every((v, i) => Math.abs(v - b[i]!) < 1e-4);
