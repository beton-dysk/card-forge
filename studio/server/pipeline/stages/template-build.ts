/**
 * Stage `template-build` (template pipeline, provider `local`: no model, free): turns what
 * card-read read into files, in code:
 *
 * - templates/<id>/template.yaml (the design): the card size (router param, default 63x88), the
 *   frame as the first image layer with the colour zones the zones stage cut (`zones:` with
 *   `color: var(--<zone>)`, `blend: multiply`; the original colour is the var's default), one
 *   layer per slot named by its role (title, subtitle, body, flavour, cost, value, icon, icons,
 *   art; boxes = fractions x size, in mm; text styles from the font role, colour and box; fit
 *   shrink; titles grow in x and body text in y into the free space next to them), the icons
 *   vectorize wrote in templates/<id>/icons/ (loaded with the template, so rules text can use
 *   :name:), and the uploaded picture as `reference:` for the debug overlay;
 * - templates/<id>/reference.png (the upload, cropped to the card), and frame.png for
 *   frame-from-description;
 * - decks/<id>-sample/deck.yaml: the texts as read, plus a shorter and a longer variant, and a
 *   card with the zones in other colours (card `vars`), which shows that they recolour.
 *
 * Frames by mode: rebuild: frame.png (image-edit) or frame.svg (vectorizeFrame); trace: the
 * upload itself (reference.png; the template stays private, Publikuj refuses it); frame: the
 * frame image-gen drew. A fresh frame of mode rebuild (card-read's frame source `generate`: a
 * new style, a photo of many cards or in perspective, a sketch) gets no reference.png and no
 * `reference:` overlay: the photo was only a layout or style reference. The trim preview of
 * the card as read is left in ctx.state.trimPreview for the quality gate.
 *
 * The result is checked with the engine (loadTemplate, loadDeck, validateDeck) and rendered
 * (trim, debug with the reference overlay, the zones overview, the recoloured card) for the
 * result view, which also gets a summary of the design (StageOutput.design: slots, zones).
 * Overflowing sample text is a warning, not a failure: the user fixes the boxes in the template
 * editor with the overlay.
 */
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Document } from 'yaml';
import { CardForgeError } from '../../../../src/errors.ts';
import { loadDeck, loadTemplate, validateDeck } from '../../../../src/loader.ts';
import { openDraftSnapper, type DraftSnapper } from '../../../agent/snap.ts';
import { requestMode } from '../config.ts';
import { StageError, type DesignSummary, type PipelineMode, type Stage, type StageContext, type StageEstimate, type StageOutput } from '../types.ts';
import { imageState, type CardReadResult, type CardSlot, type SlotRole, type ZoneMask } from './image-common.ts';

/** 1 pt in mm. */
const PT_MM = 25.4 / 72;
const BLEED = 3;
const SAFE = 3;

type Mood = CardReadResult['fontsMood'];
type Role = CardSlot['role'];

/**
 * Bundled fonts (fonts/fonts.yaml) by mood and role. There is no serif family yet: serif cards
 * get the sans family (a warning says so).
 */
export const MOOD_FONTS: Record<Mood, Record<Role, { family: string; weight: number }>> = {
  display: { title: { family: 'Oswald', weight: 600 }, number: { family: 'Oswald', weight: 700 }, body: { family: 'Source Sans 3', weight: 400 } },
  sans: { title: { family: 'Source Sans 3', weight: 700 }, number: { family: 'Source Sans 3', weight: 700 }, body: { family: 'Source Sans 3', weight: 400 } },
  serif: { title: { family: 'Source Sans 3', weight: 700 }, number: { family: 'Source Sans 3', weight: 700 }, body: { family: 'Source Sans 3', weight: 400 } },
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const half = (n: number) => Math.round(n * 2) / 2;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** A slot box in mm (fractions of the card x the card size), at least 0.5 mm wide and high. */
export function boxMm(box: readonly number[], size: { width: number; height: number }): [number, number, number, number] {
  const [x = 0, y = 0, w = 0, h = 0] = box;
  return [r2(x * size.width), r2(y * size.height), Math.max(0.5, r2(w * size.width)), Math.max(0.5, r2(h * size.height))];
}

/** Font size (pt) of a slot: one line filling the box for titles and numbers; body text scales with the card. */
export function fontSize(slot: Pick<CardSlot, 'role' | 'kind'>, boxHeightMm: number, size: { width: number }): number {
  const line = (boxHeightMm * 0.62) / PT_MM;
  if (slot.role === 'body') return half(clamp(Math.min(line, (8 * size.width) / 63), 5, 12));
  return half(clamp(line, 5, 36));
}

/** Roles whose text grows sideways (one line) and roles whose text grows down (wrapped). */
const GROW_X: readonly SlotRole[] = ['title', 'subtitle'];
const GROW_Y: readonly SlotRole[] = ['body', 'flavour'];
/** A title grows at most to this many times its box, body text to this many times its height. */
const GROW_X_CAP = 1.6;
const GROW_Y_CAP = 2;

const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 - 0.01 && b0 < a1 - 0.01;

/**
 * Default `grow` of a slot: titles and subtitles in x, body and flavour text in y, into the free
 * space before the next slot on that side (or the safe area), anchored by the text alignment;
 * at most GROW_X_CAP / GROW_Y_CAP times the box. Undefined when there is no room (< 0.5 mm).
 */
export function defaultGrow(
  slot: Pick<CardSlot, 'slotRole' | 'kind' | 'align' | 'valign'>,
  box: readonly number[],
  others: readonly (readonly number[])[],
  size: { width: number; height: number },
  safe = SAFE,
): { axis: 'x' | 'y'; max: number } | undefined {
  if (slot.kind !== 'text' && slot.kind !== 'richtext') return undefined;
  const [x = 0, y = 0, w = 0, h = 0] = box;
  const floor1 = (n: number) => Math.floor(n * 10) / 10;
  if (GROW_X.includes(slot.slotRole)) {
    // Obstacles: slots beside this one (their rows overlap).
    let left = safe;
    let right = size.width - safe;
    for (const [ox = 0, oy = 0, ow = 0, oh = 0] of others) {
      if (!overlaps(y, y + h, oy, oy + oh)) continue;
      if (ox + ow <= x + 0.01) left = Math.max(left, ox + ow);
      else if (ox >= x + w - 0.01) right = Math.min(right, ox);
    }
    const free = slot.align === 'center' ? 2 * Math.min(x + w / 2 - left, right - x - w / 2) : slot.align === 'right' ? x + w - left : right - x;
    const max = floor1(Math.min(free, w * GROW_X_CAP));
    return max >= w + 0.5 ? { axis: 'x', max } : undefined;
  }
  if (GROW_Y.includes(slot.slotRole)) {
    let top = safe;
    let bottom = size.height - safe;
    for (const [ox = 0, oy = 0, ow = 0, oh = 0] of others) {
      if (!overlaps(x, x + w, ox, ox + ow)) continue;
      if (oy + oh <= y + 0.01) top = Math.max(top, oy + oh);
      else if (oy >= y + h - 0.01) bottom = Math.min(bottom, oy);
    }
    const free = slot.valign === 'middle' ? 2 * Math.min(y + h / 2 - top, bottom - y - h / 2) : slot.valign === 'bottom' ? y + h - top : bottom - y;
    const max = floor1(Math.min(free, h * GROW_Y_CAP));
    return max >= h + 0.5 ? { axis: 'y', max } : undefined;
  }
  return undefined;
}

export interface BuildOptions {
  size: { width: number; height: number };
  /** Template name. */
  name: string;
  /** The frame image (file name in the template directory). */
  frame: string;
  /** The reference picture for the debug overlay (file name), if any. */
  reference?: string;
  /** Icons in templates/<id>/icons/. */
  icons: string[];
  /** Colour zones of the frame (masks in templates/<id>/zones/). */
  zones?: readonly ZoneMask[];
}

/** The template definition (plain data, ready for YAML). */
export function buildTemplate(read: CardReadResult, o: BuildOptions): Record<string, unknown> {
  const fonts = MOOD_FONTS[read.fontsMood];
  const faces = new Map<string, { family: string; weight: number; style?: 'italic' }>();
  const face = (f: { family: string; weight: number; style?: 'italic' }) => faces.set(`${f.family}/${f.weight}/${f.style ?? ''}`, f);
  const styles: Record<string, Record<string, unknown>> = {};
  const zones = o.zones ?? [];
  const frame: Record<string, unknown> = { id: 'frame', type: 'image', src: o.frame, box: [0, 0, o.size.width, o.size.height], fit: 'fill' };
  // multiply over the neutral frame (white at the zone's median) shows the colour with its shading.
  if (zones.length) frame.zones = zones.map((z) => ({ mask: z.mask, color: `var(--${z.name})`, blend: 'multiply' }));
  const layers: Record<string, unknown>[] = [frame];
  const firstIcon = o.icons[0];
  const boxes = read.slots.map((slot) => boxMm(slot.box, o.size));

  for (const [i, slot] of read.slots.entries()) {
    const box = boxes[i]!;
    const id = slot.field;
    if (slot.kind === 'art') {
      layers.push({ id, type: 'art', field: slot.field, box, fit: 'cover', optional: true });
      continue;
    }
    if (slot.kind === 'icon') {
      layers.push({ id, type: 'icon', field: slot.field, box, color: slot.color, ...(firstIcon ? {} : { optional: true }) });
      continue;
    }
    const role: Role = slot.kind === 'value' ? 'number' : slot.role;
    const font = fonts[role];
    face(font);
    const size = fontSize({ role, kind: slot.kind }, box[3], o.size);
    styles[id] = {
      font: font.family,
      weight: font.weight,
      size,
      lineHeight: role === 'body' ? 1.15 : 1,
      color: slot.color,
      align: slot.kind === 'value' ? 'center' : slot.align,
      ...(slot.slotRole === 'flavour' ? { italic: true } : {}),
    };
    if (slot.slotRole === 'flavour') face({ family: font.family, weight: font.weight, style: 'italic' });
    if (slot.kind === 'list') {
      layers.push({ id, type: 'row', field: slot.field, box, gap: 0.8, align: slot.align === 'center' ? 'center' : slot.align === 'right' ? 'end' : 'start', style: id, color: slot.color, when: slot.field, optional: true });
      continue;
    }
    if (slot.kind === 'richtext') {
      face({ family: font.family, weight: 700 });
      face({ family: font.family, weight: font.weight, style: 'italic' });
    }
    const grow = defaultGrow(slot, box, boxes.filter((_, j) => j !== i), o.size);
    layers.push({
      id,
      type: slot.kind === 'richtext' ? 'richtext' : 'text',
      field: slot.field,
      style: id,
      box,
      valign: slot.valign,
      fit: { mode: 'shrink', min: Math.max(4, half(size * 0.5)) },
      ...(role === 'body' ? {} : { maxLines: 1 }),
      ...(grow ? { grow } : {}),
    });
  }

  const vars: Record<string, string> = {};
  read.palette.forEach((c, i) => (vars[`color-${i + 1}`] = c));
  for (const z of zones) vars[z.name] = z.color;
  return {
    name: o.name,
    description: 'Szablon z obrazu karty (studio: card-read + template-build).',
    size: o.size,
    bleed: BLEED,
    safe: SAFE,
    radius: 3,
    fonts: [...faces.values()].map((f) => ({ family: f.family, weight: f.weight, ...(f.style ? { style: f.style } : {}) })),
    ...(Object.keys(vars).length ? { vars } : {}),
    styles,
    layers,
    ...(o.reference ? { reference: { src: o.reference, opacity: 0.5 } } : {}),
  };
}

/** Escapes rich text markup in plain text, keeping :icon: references to `icons`. */
export function escapeMarkup(text: string, icons: readonly string[]): string {
  const known = new Set(icons);
  return text
    .split(/(:[a-z][a-z0-9_-]*:)/)
    .map((part) => {
      const m = /^:([a-z][a-z0-9_-]*):$/.exec(part);
      if (m && known.has(m[1]!)) return part;
      return part.replace(/[\\*[\]:~]/g, (c) => `\\${c}`);
    })
    .join('');
}

const FILLER = 'Dodatkowe zdanie sprawdza, jak tekst mieści się w polu.';

function placeholder(slot: CardSlot): string {
  if (slot.kind === 'value' || slot.role === 'number') return '1';
  return slot.role === 'title' ? 'Nazwa' : 'Tekst karty.';
}

/** Colours the recolour sample card paints the zones with: far from the original colour. */
const SAMPLE_ZONE_COLORS = ['#1e5bb8', '#e6b800', '#2e7d32', '#c62828'];

/** A sample colour for a zone, unlike its own (RGB distance). */
export function contrastColor(color: string, offset = 0): string {
  const rgb = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const [r = 0, g = 0, b = 0] = rgb(color);
  const far = SAMPLE_ZONE_COLORS.filter((c) => {
    const [r2 = 0, g2 = 0, b2 = 0] = rgb(c);
    return Math.hypot(r - r2, g - g2, b - b2) > 120;
  });
  const list = far.length ? far : SAMPLE_ZONE_COLORS;
  return list[offset % list.length]!;
}

/** The sample deck: the card as read, a shorter and a longer variant, and (with zones) the card in other colours. */
export function buildSampleDeck(
  read: CardReadResult,
  ids: { template: string; deck: string },
  name: string,
  icons: readonly string[],
  zones: readonly Pick<ZoneMask, 'name' | 'color'>[] = [],
): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  const short: Record<string, unknown> = {};
  const long: Record<string, unknown> = {};
  for (const slot of read.slots) {
    const f = slot.field;
    if (slot.kind === 'art') continue;
    if (slot.kind === 'icon') {
      if (icons[0]) base[f] = short[f] = long[f] = icons[0];
      continue;
    }
    if (slot.kind === 'list') {
      if (icons.length) {
        base[f] = icons.slice(0, 2);
        short[f] = icons.slice(0, 1);
        long[f] = icons.slice(0, 3);
      }
      continue;
    }
    const raw = slot.sampleText || placeholder(slot);
    // Plain text layers print the text as it is; only rich text has markup.
    const text = slot.kind === 'richtext' ? escapeMarkup(raw, icons) : raw;
    base[f] = text;
    if (slot.kind === 'value' || slot.role === 'number') {
      short[f] = long[f] = text;
      continue;
    }
    const words = text.split(/\s+/);
    short[f] = slot.role === 'title' ? words[0]! : words.slice(0, Math.max(1, Math.ceil(words.length / 2))).join(' ');
    long[f] = slot.role === 'title' ? `${text} ${words.at(-1)}` : `${text} ${FILLER}`;
  }
  return {
    name: `${name} — próbka`,
    template: ids.template,
    lang: 'pl',
    cards: [
      { id: 'wzor', ...base },
      { id: 'krotka', ...short },
      { id: 'dluga', ...long },
      ...(zones.length ? [{ id: RECOLOUR_CARD, ...base, vars: Object.fromEntries(zones.map((z, i) => [z.name, contrastColor(z.color, i)])) }] : []),
    ],
  };
}

/** Id of the sample card that shows the zones in other colours. */
export const RECOLOUR_CARD = 'inny-kolor';

/** What the result view shows about a new design (StageOutput.design). */
export function designSummary(
  read: CardReadResult,
  ids: { template: string; deck: string },
  name: string,
  zones: readonly ZoneMask[],
  template: Record<string, unknown>,
): DesignSummary {
  const layers = (template.layers ?? []) as { id: string; grow?: { axis: 'x' | 'y' } }[];
  return {
    template: ids.template,
    deck: ids.deck,
    name,
    slots: read.slots.map((s) => {
      const grow = layers.find((l) => l.id === s.field)?.grow?.axis;
      return { id: s.field, role: s.slotRole, kind: s.kind, sample: s.sampleText.slice(0, 80), ...(grow ? { grow } : {}) };
    }),
    zones: zones.map((z) => ({ name: z.name, color: z.color, description: z.description, coverage: z.coverage })),
    ...(read.understanding ? { understanding: read.understanding } : {}),
  };
}

const yamlText = (data: unknown, comment: string) => {
  const doc = new Document(data);
  doc.commentBefore = comment;
  return doc.toString({ lineWidth: 0 });
};

export interface TemplateBuildDeps {
  /** Renders the job's files (default: a render session over the directory). */
  openSnapper: (dir: string) => Promise<DraftSnapper>;
}

const pageMessage = (err: unknown) =>
  (err instanceof Error ? err.message : String(err))
    .split('\n')
    .filter((l) => !/^\s+at /.test(l))
    .join(' ')
    .slice(0, 300);

export function createTemplateBuildStage(overrides: Partial<TemplateBuildDeps> = {}): Stage {
  const deps: TemplateBuildDeps = { openSnapper: overrides.openSnapper ?? ((dir) => openDraftSnapper(dir)) };
  return {
    id: 'template-build',

    // Everything it writes is new (fresh ids from card-read).
    inputs: () => [],

    async estimate(): Promise<StageEstimate> {
      return { usd: 0, planUsd: 0, cached: false };
    },

    async run(ctx: StageContext): Promise<StageOutput> {
      const state = imageState(ctx);
      const read = state.cardRead;
      const ids = state.templateIds;
      const size = state.templateSize;
      if (!read || !ids || !size) throw new StageError('Etap template-build potrzebuje odczytu karty: dodaj przed nim etap card-read.');
      const mode: PipelineMode = requestMode(ctx.request) ?? 'rebuild';
      const tdir = `templates/${ids.template}`;
      const put = async (path: string, data: string) => {
        await mkdir(dirname(join(ctx.filesDir, path)), { recursive: true });
        await writeFile(join(ctx.filesDir, path), data);
      };
      const copy = async (from: string, path: string) => {
        await mkdir(dirname(join(ctx.filesDir, path)), { recursive: true });
        if (from !== join(ctx.filesDir, path)) await copyFile(from, join(ctx.filesDir, path));
      };
      const warnings: string[] = [];
      const fileCosts: Record<string, number> = {};

      // The pictures: the reference (upload) and the frame. A fresh frame (drawn from the read
      // layout, not from the photo) gets no photo overlay: the photo may show many cards, a
      // perspective, another style, and someone else's art should not ship with the design.
      let reference: string | undefined;
      const fresh = mode === 'rebuild' && state.frameSource === 'generate' && Boolean(state.frame);
      if (mode !== 'frame' && !fresh) {
        if (!state.reference) throw new StageError('Brak zdjęcia karty do szablonu.');
        await copy(state.reference, `${tdir}/reference.png`);
        reference = 'reference.png';
      }
      let frame: string;
      if (mode === 'trace') frame = 'reference.png';
      else if (state.frame) {
        frame = state.frame.svg ?? 'frame.png';
        await copy(state.frame.file, `${tdir}/frame.png`);
        if (mode === 'frame') fileCosts[`${tdir}/frame.png`] = state.frame.costUsd;
      } else {
        // A pipeline without the frame step (an override): the upload stands in, like trace.
        frame = 'reference.png';
        warnings.push('Brak przerysowanej ramki: tłem jest zdjęcie karty, więc szablon zostaje prywatny.');
      }

      const icons = state.iconNames ?? [];
      const name = read.name || ids.template;
      // Zones only on a frame of our own (never on the traced photo).
      const zones = frame === 'frame.png' ? (state.zones ?? []) : [];
      const template = buildTemplate(read, { size, name, frame, reference, icons, zones });
      const deck = buildSampleDeck(read, ids, name, icons, zones);
      await put(`${tdir}/template.yaml`, yamlText(template, ` Built by card-forge studio from a card picture (card-read + template-build, mode ${mode}).\n Geometry in mm from the trim top-left, font sizes in pt; fix boxes in the template editor with the debug overlay.`));
      await put(`decks/${ids.deck}/deck.yaml`, yamlText(deck, ` Sample deck of ${ids.template}: the card as read, a shorter and a longer variant.`));

      // Engine validation.
      const lib = await ctx.library();
      let loaded;
      let sample;
      try {
        loaded = await loadTemplate(lib, ids.template);
        sample = await loadDeck(lib, ids.deck);
      } catch (err) {
        const details = err instanceof CardForgeError ? err.message.split('\n') : [String(err)];
        throw new StageError('Zbudowany szablon nie przeszedł walidacji.', details);
      }
      const problems = validateDeck(lib, sample, loaded).map((p) => `${p.path}: ${p.message}`);
      if (problems.length) throw new StageError('Talia przykładowa nie pasuje do szablonu.', problems);

      // Previews: trim and debug (reference overlay) of the card as read, the zones overview, the
      // recoloured card, then the short and long variants in debug; overflow is only a warning.
      ctx.progress('Renderuję karty przykładowe…');
      state.trimPreview = undefined;
      const snapshots: NonNullable<StageOutput['snapshots']> = [];
      const renderProblems: string[] = [];
      let snapper: DraftSnapper | undefined;
      try {
        const snap = (snapper = await deps.openSnapper(ctx.filesDir));
        const previewDir = join(ctx.workDir, 'build-previews');
        await mkdir(previewDir, { recursive: true });
        const shoot = async (card: string, mode: 'trim' | 'debug', label: string) => {
          const shot = await snap.snap({ deck: ids.deck, card, mode, width: 600 });
          if (mode === 'debug') renderProblems.push(...shot.problems);
          const file = join(previewDir, `${card}-${mode}.png`);
          await writeFile(file, shot.png);
          snapshots.push({ deck: ids.deck, card: label, file, mode });
          // The quality gate looks at the card as read, in trim.
          if (mode === 'trim' && !state.trimPreview) state.trimPreview = file;
        };
        const [first, ...rest] = sample.cards.filter((c) => c.id !== RECOLOUR_CARD);
        await shoot(first!.id, 'trim', first!.id);
        await shoot(first!.id, 'debug', `${first!.id} (debug)`);
        if (zones.length && state.zonesPreview) snapshots.push({ deck: ids.deck, card: 'strefy koloru', file: state.zonesPreview, mode: 'zones' });
        if (zones.length) await shoot(RECOLOUR_CARD, 'trim', 'w innym kolorze');
        for (const card of rest) await shoot(card.id, 'debug', `${card.id} (debug)`);
      } catch (err) {
        warnings.push(`Podgląd szablonu nie powstał: ${pageMessage(err)}`);
      } finally {
        await snapper?.close().catch(() => undefined);
      }
      if (renderProblems.length) warnings.push(`Do poprawienia w edytorze szablonu (nakładka debug): ${[...new Set(renderProblems)].slice(0, 8).join('; ')}`);

      if (mode === 'trace' || frame === 'reference.png') warnings.push('Tryb trace: tłem jest zdjęcie cudzej karty, więc szablon zostaje prywatny (Publikuj go odrzuci).');
      if (state.templateSizeAssumed) warnings.push(`Przyjęto rozmiar karty ${size.width}×${size.height} mm (nie podano innego).`);
      if (read.fontsMood === 'serif') warnings.push('Karta ma szeryfowe litery, a studio nie ma jeszcze kroju szeryfowego: użyto Source Sans 3.');
      return {
        summary: `Wygląd „${ids.template}” gotowy (${read.slots.length} pól${zones.length ? `, ${zones.length} ${zones.length === 1 ? 'strefa' : 'strefy'} koloru` : ''}${icons.length ? `, ${icons.length} ikon` : ''}).`,
        details: [`Wygląd ${tdir}/ (tryb ${mode}, ${size.width}×${size.height} mm), talia przykładowa decks/${ids.deck}/ (${sample.cards.length} karty)`],
        warnings,
        snapshots,
        fileCosts,
        design: designSummary(read, ids, name, zones, template),
      };
    },
  };
}

export const templateBuildStage = createTemplateBuildStage();
