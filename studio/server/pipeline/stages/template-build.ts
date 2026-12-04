/**
 * Stage `template-build` (template pipeline, provider `local`: no model, free): turns what
 * card-read read into files, in code:
 *
 * - templates/<id>/template.yaml: the card size (router param, default 63x88), the frame as the
 *   first image layer, one layer per slot (boxes = fractions x size, in mm; text styles from
 *   the font role, colour and box; fit shrink), the icons vectorize wrote in
 *   templates/<id>/icons/ (loaded with the template, so rules text can use :name:), and the
 *   uploaded picture as `reference:` for the debug overlay;
 * - templates/<id>/reference.png (the upload, cropped to the card), and frame.png for
 *   frame-from-description;
 * - decks/<id>-sample/deck.yaml: the texts as read, plus a shorter and a longer variant.
 *
 * Frames by mode: rebuild: frame.png (image-edit) or frame.svg (vectorizeFrame); trace: the
 * upload itself (reference.png; the template stays private, Publikuj refuses it); frame: the
 * frame image-gen drew.
 *
 * The result is checked with the engine (loadTemplate, loadDeck, validateDeck) and rendered
 * (debug with the reference overlay, and trim) for the diff view. Overflowing sample text is a
 * warning, not a failure: the user fixes the boxes in the template editor with the overlay.
 */
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Document } from 'yaml';
import { CardForgeError } from '../../../../src/errors.ts';
import { loadDeck, loadTemplate, validateDeck } from '../../../../src/loader.ts';
import { openDraftSnapper, type DraftSnapper } from '../../../agent/snap.ts';
import { requestMode } from '../config.ts';
import { StageError, type PipelineMode, type Stage, type StageContext, type StageEstimate, type StageOutput } from '../types.ts';
import { imageState, type CardReadResult, type CardSlot } from './image-common.ts';

/** 1 pt in mm. */
const PT_MM = 25.4 / 72;
const BLEED = 3;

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
}

/** The template definition (plain data, ready for YAML). */
export function buildTemplate(read: CardReadResult, o: BuildOptions): Record<string, unknown> {
  const fonts = MOOD_FONTS[read.fontsMood];
  const faces = new Map<string, { family: string; weight: number; style?: 'italic' }>();
  const face = (f: { family: string; weight: number; style?: 'italic' }) => faces.set(`${f.family}/${f.weight}/${f.style ?? ''}`, f);
  const styles: Record<string, Record<string, unknown>> = {};
  const layers: Record<string, unknown>[] = [{ id: 'frame', type: 'image', src: o.frame, box: [0, 0, o.size.width, o.size.height], fit: 'fill' }];
  const firstIcon = o.icons[0];

  for (const slot of read.slots) {
    const box = boxMm(slot.box, o.size);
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
    styles[id] = { font: font.family, weight: font.weight, size, lineHeight: role === 'body' ? 1.15 : 1, color: slot.color, align: slot.kind === 'value' ? 'center' : slot.align };
    if (slot.kind === 'list') {
      layers.push({ id, type: 'row', field: slot.field, box, gap: 0.8, align: slot.align === 'center' ? 'center' : slot.align === 'right' ? 'end' : 'start', style: id, color: slot.color, when: slot.field, optional: true });
      continue;
    }
    if (slot.kind === 'richtext') {
      face({ family: font.family, weight: 700 });
      face({ family: font.family, weight: font.weight, style: 'italic' });
    }
    layers.push({
      id,
      type: slot.kind === 'richtext' ? 'richtext' : 'text',
      field: slot.field,
      style: id,
      box,
      valign: slot.valign,
      fit: { mode: 'shrink', min: Math.max(4, half(size * 0.5)) },
      ...(role === 'body' ? {} : { maxLines: 1 }),
    });
  }

  const vars: Record<string, string> = {};
  read.palette.forEach((c, i) => (vars[`color-${i + 1}`] = c));
  return {
    name: o.name,
    description: 'Szablon z obrazu karty (studio: card-read + template-build).',
    size: o.size,
    bleed: BLEED,
    safe: 3,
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

/** The sample deck: the card as read, a shorter and a longer variant. */
export function buildSampleDeck(read: CardReadResult, ids: { template: string; deck: string }, name: string, icons: readonly string[]): Record<string, unknown> {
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
    ],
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

      // The pictures: the reference (upload) and the frame.
      let reference: string | undefined;
      if (mode !== 'frame') {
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
      const template = buildTemplate(read, { size, name, frame, reference, icons });
      const deck = buildSampleDeck(read, ids, name, icons);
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

      // Previews (trim + debug with the reference overlay); overflow is only a warning.
      ctx.progress('Renderuję karty przykładowe…');
      const snapshots: NonNullable<StageOutput['snapshots']> = [];
      const renderProblems: string[] = [];
      let snapper: DraftSnapper | undefined;
      try {
        snapper = await deps.openSnapper(ctx.filesDir);
        const previewDir = join(ctx.workDir, 'build-previews');
        await mkdir(previewDir, { recursive: true });
        const trim = await snapper.snap({ deck: ids.deck, card: sample.cards[0]!.id, mode: 'trim', width: 600 });
        await writeFile(join(previewDir, 'trim.png'), trim.png);
        snapshots.push({ deck: ids.deck, card: sample.cards[0]!.id, file: join(previewDir, 'trim.png') });
        for (const card of sample.cards) {
          const shot = await snapper.snap({ deck: ids.deck, card: card.id, mode: 'debug', width: 600 });
          renderProblems.push(...shot.problems);
          const file = join(previewDir, `${card.id}-debug.png`);
          await writeFile(file, shot.png);
          snapshots.push({ deck: ids.deck, card: `${card.id} (debug)`, file });
        }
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
        summary: `Szablon „${ids.template}” gotowy (${read.slots.length} pól${icons.length ? `, ${icons.length} ikon` : ''}).`,
        details: [`Szablon ${tdir}/ (tryb ${mode}, ${size.width}×${size.height} mm), talia przykładowa decks/${ids.deck}/ (${sample.cards.length} karty)`],
        warnings,
        snapshots,
        fileCosts,
      };
    },
  };
}

export const templateBuildStage = createTemplateBuildStage();
