/**
 * The layout card-read describes (docs/studio.md, "Template pipeline"): one representative card,
 * flat and normalised (fractions 0..1 of the target card), as regions (band, title ribbon, cost
 * column, icon area, art, corner marker, ...) and slots. Helpers, all pure (no model, no files):
 *
 * - frameSourceOf: redraw the photo (same look, one card cropped to its edges) or draw a fresh
 *   frame (anything else: a new style, a perspective photo, many cards, a sketch);
 * - slot clean-up: duplicated slots of one role dropped, icon slots moved into the icon area, an
 *   art slot added when the layout has an illustration;
 * - wireframeSvg: the layout as labelled boxes at the card size, the card-type colour regions
 *   tinted, for the confirmation step before any image is paid for;
 * - freshFramePrompt: the image prompt of a fresh frame, from the regions and the style;
 * - zoneBoxes: the region boxes of each colour zone (masks from geometry, zones.ts).
 */
import type { CardReadResult, CardSlot, CardZone, FrameSource, InputKind, LayoutRegion, ReadIntent, RegionKind, SlotRole } from './image-common.ts';

export type Box = readonly [number, number, number, number];

/** Where the frame comes from: only a cropped single card wanted in the same look is redrawn. */
export function frameSourceOf(read: { input: InputKind; intent: Pick<ReadIntent, 'look'> }): FrameSource {
  return read.intent.look === 'same' && read.input === 'single-card-cropped' ? 'edit' : 'generate';
}

/* ------------------------------------------------------------------ boxes */

export const boxArea = (b: Box): number => Math.max(0, b[2]) * Math.max(0, b[3]);

/** Area of the intersection of two boxes. */
export function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Share of `inner` that lies inside `outer` (0..1). */
export const insideShare = (inner: Box, outer: Box): number => (boxArea(inner) > 0 ? overlapArea(inner, outer) / boxArea(inner) : 0);

/* ------------------------------------------------------------------ slots */

/**
 * Drops every slot that overlaps an earlier slot of the same role by more than half of the
 * smaller box (a title read twice, e.g. once on the ribbon and once on the band). Role `other`
 * is left alone: two such slots may hold different things.
 */
export function dedupeSlots<T extends { slotRole: SlotRole; box: Box }>(slots: readonly T[]): { slots: T[]; dropped: T[] } {
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const s of slots) {
    const twin = s.slotRole !== 'other' && kept.some((k) => k.slotRole === s.slotRole && overlapArea(k.box, s.box) > 0.5 * Math.min(boxArea(k.box), boxArea(s.box)));
    (twin ? dropped : kept).push(s);
  }
  return { slots: kept, dropped };
}

/**
 * Icon slots (icon, icons) belong in the layout's icon area: a slot that lies less than half
 * inside every icon-area region takes the box of the region it overlaps most (or the first).
 * Returns the fields that were moved. Without an icon area nothing changes.
 */
export function placeIcons(slots: CardSlot[], regions: readonly LayoutRegion[]): string[] {
  const areas = regions.filter((r) => r.kind === 'icon-area');
  if (!areas.length) return [];
  const moved: string[] = [];
  for (const s of slots) {
    if (s.slotRole !== 'icon' && s.slotRole !== 'icons') continue;
    if (areas.some((a) => insideShare(s.box, a.box) >= 0.5)) continue;
    const best = areas.reduce((a, b) => (overlapArea(s.box, b.box) > overlapArea(s.box, a.box) ? b : a));
    s.box = [best.box[0], best.box[1], best.box[2], best.box[3]];
    moved.push(s.field);
  }
  return moved;
}

/* ------------------------------------------------------------------ labels */

export const REGION_LABELS: Record<RegionKind, string> = {
  band: 'pas',
  'title-ribbon': 'wstęga tytułu',
  'cost-column': 'kolumna kosztu',
  'icon-area': 'pole ikon',
  art: 'ilustracja',
  'corner-marker': 'znacznik w rogu',
  panel: 'panel',
  border: 'obramowanie',
  other: 'inne',
};

const REGION_EN: Record<RegionKind, string> = {
  band: 'a band',
  'title-ribbon': 'a title ribbon',
  'cost-column': 'a cost column',
  'icon-area': 'an icon area',
  art: 'the illustration area',
  'corner-marker': 'a corner marker',
  panel: 'a panel',
  border: 'the border',
  other: 'a part',
};

export const SLOT_LABELS: Record<SlotRole, string> = {
  title: 'tytuł',
  subtitle: 'podtytuł',
  body: 'tekst zasad',
  flavour: 'tekst fabularny',
  cost: 'koszt',
  value: 'liczba',
  icon: 'ikona',
  icons: 'rząd ikon',
  art: 'ilustracja',
  other: 'inne',
};

export const INPUT_LABELS: Record<InputKind, string> = {
  'single-card-cropped': 'jedna karta przycięta do krawędzi',
  'single-card-photo': 'zdjęcie jednej karty (z tłem lub w perspektywie)',
  'many-cards': 'zdjęcie wielu kart',
  sketch: 'szkic',
  'not-a-card': 'to nie wygląda na kartę',
};

const PHOTO_USE_LABELS: Record<ReadIntent['photoUse'], string> = { layout: 'wzór układu', look: 'wzór wyglądu', both: 'wzór układu i wyglądu' };

/* ------------------------------------------------------------------ wireframe */

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
const n2 = (n: number) => String(Math.round(n * 100) / 100);
const SAFE_COLOR = /^#[0-9a-f]{6}$/;

/**
 * The layout as an SVG wireframe at the card size (mm): regions as boxes (the ones that take
 * the card-type colour filled with their zone colour, the art area shaded), slots as blue boxes
 * labelled with their role. Every text is escaped; colours are checked hex values.
 */
export function wireframeSvg(read: Pick<CardReadResult, 'regions' | 'slots' | 'zones'>, size: { width: number; height: number }): string {
  const { width: W, height: H } = size;
  const zoneColor = new Map(read.zones.map((z) => [z.name, SAFE_COLOR.test(z.color) ? z.color : '#888888']));
  const font = (h: number) => n2(Math.min(2.6, Math.max(1.3, h * 0.45)));
  const parts: string[] = [];
  parts.push(`<rect x="0" y="0" width="${n2(W)}" height="${n2(H)}" rx="2.5" fill="#ffffff" stroke="#333333" stroke-width="0.4"/>`);
  // Big regions first, so small ones stay visible on top.
  const regions = [...read.regions].sort((a, b) => boxArea(b.box) - boxArea(a.box));
  for (const r of regions) {
    const [x, y, w, h] = [r.box[0] * W, r.box[1] * H, r.box[2] * W, r.box[3] * H];
    const tint = r.zone ? zoneColor.get(r.zone) : undefined;
    const fill = tint ? `fill="${tint}" fill-opacity="0.35" stroke="${tint}"` : r.kind === 'art' ? 'fill="#e3e9f2" stroke="#8a9bb5"' : 'fill="#f3f3f3" stroke="#999999" stroke-dasharray="1 0.6"';
    const label = `${REGION_LABELS[r.kind]}${r.zone ? ` · kolor typu (${r.zone})` : ''}`;
    parts.push(
      `<g class="region" data-kind="${r.kind}"${r.zone ? ` data-zone="${escapeXml(r.zone)}"` : ''}><rect x="${n2(x)}" y="${n2(y)}" width="${n2(w)}" height="${n2(h)}" ${fill} stroke-width="0.3"/>` +
        `<text x="${n2(x + 0.8)}" y="${n2(y + 2)}" font-size="1.6" fill="#555555">${escapeXml(label)}</text></g>`,
    );
  }
  for (const s of read.slots) {
    const [x, y, w, h] = [s.box[0] * W, s.box[1] * H, s.box[2] * W, s.box[3] * H];
    parts.push(
      `<g class="slot" data-role="${s.slotRole}"><rect x="${n2(x)}" y="${n2(y)}" width="${n2(w)}" height="${n2(h)}" fill="#1e5bb8" fill-opacity="0.08" stroke="#1e5bb8" stroke-width="0.35"/>` +
        `<text x="${n2(x + w / 2)}" y="${n2(y + h / 2)}" font-size="${font(h)}" fill="#1e3f80" text-anchor="middle" dominant-baseline="middle">${escapeXml(SLOT_LABELS[s.slotRole])}</text></g>`,
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n2(W)}mm" height="${n2(H)}mm" viewBox="0 0 ${n2(W)} ${n2(H)}" font-family="sans-serif">${parts.join('')}</svg>`;
}

/* ------------------------------------------------------------------ confirmation */

/** Short Polish facts for the confirmation step. */
export function confirmFacts(read: CardReadResult, size: { width: number; height: number }, source: FrameSource): string[] {
  const zones = read.regions.filter((r) => r.zone).length;
  return [
    `Obraz: ${INPUT_LABELS[read.input]}; służy jako ${PHOTO_USE_LABELS[read.intent.photoUse]}.`,
    `Wygląd: ${read.intent.look === 'same' ? 'jak na obrazie' : `nowy styl (${read.intent.style || 'z prośby'})`}.`,
    `Ramka: ${source === 'edit' ? 'przerysowana ze zdjęcia, bez tekstów i symboli' : 'narysowana od nowa według tego układu; zdjęcie nie jest jej podstawą'}.`,
    `Rozmiar: ${size.width}×${size.height} mm.`,
    `Układ: ${read.regions.length} obszarów (${zones} w kolorze typu karty), ${read.slots.length} pól: ${read.slots.map((s) => SLOT_LABELS[s.slotRole]).join(', ')}.`,
  ];
}

/** Things worth a look before „Dalej” (Polish). */
export function confirmWarnings(read: CardReadResult, source: FrameSource): string[] {
  const out = [...read.fixes];
  if (read.input === 'not-a-card') out.push('Załącznik nie wygląda na kartę: układ pochodzi głównie z opisu w prośbie.');
  if (!read.regions.length) out.push('Model nie opisał obszarów układu; ramka powstanie tylko z opisu.');
  if (source === 'generate') {
    const placed = new Set(read.regions.map((r) => r.zone).filter(Boolean));
    for (const z of read.zones) if (!placed.has(z.name)) out.push(`Strefa koloru „${z.name}” nie ma obszaru w układzie, więc zostanie pominięta.`);
  }
  return out;
}

/* ------------------------------------------------------------------ fresh frame */

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** The neutral grey rule of the regions that take the card-type colour. */
export const TYPE_COLOR_RULE = 'paint it flat neutral light grey (about #d0d0d0), keeping only its shading and texture, so it can be recoloured per card type';

/**
 * The prompt of a fresh frame (image generation, no input picture): card-read's framePrompt,
 * the style, every region with its place on the card, the type-colour regions in neutral grey,
 * the art area left as a plain placeholder, every panel empty.
 */
export function freshFramePrompt(read: Pick<CardReadResult, 'framePrompt' | 'intent' | 'regions'>, size: { width: number; height: number }): string {
  const orientation = size.width > size.height ? 'landscape' : 'portrait';
  const lines = read.regions.map((r) => {
    const [x, y, w, h] = r.box;
    const extra = r.zone ? ` — ${TYPE_COLOR_RULE}` : r.kind === 'art' ? ' — leave it as a plain, empty, softly shaded placeholder: no illustration, no scene' : '';
    return `- ${REGION_EN[r.kind]} at x ${pct(x)}–${pct(x + w)}, y ${pct(y)}–${pct(y + h)}: ${r.description || REGION_EN[r.kind]}${extra}`;
  });
  return [
    read.framePrompt.trim() || `A blank ${orientation} playing card frame for a board game, seen flat and straight.`,
    read.intent.style ? `Art style: ${read.intent.style}.` : '',
    lines.length ? `Layout of the ${orientation} card (${size.width}×${size.height} mm), as shares of its width and height from the top-left corner:\n${lines.join('\n')}` : '',
    'Every band, ribbon, panel and box stays empty: no text, no letters, no numbers, no icons, no symbols. An original design: do not copy any existing card or artwork.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/* ------------------------------------------------------------------ zones */

/** The region boxes of each zone (zones without a region are left out). */
export function zoneBoxes(read: { regions: readonly LayoutRegion[]; zones: readonly CardZone[] }): Map<string, Box[]> {
  const out = new Map<string, Box[]>();
  for (const z of read.zones) {
    const boxes = read.regions.filter((r) => r.zone === z.name).map((r) => r.box);
    if (boxes.length) out.set(z.name, boxes);
  }
  return out;
}
