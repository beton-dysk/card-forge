/**
 * Shared parts of the image stages (image-prompt, image-gen, image-edit, vectorize):
 * workspace paths, the deck context of a request, image parameters from the step config, the
 * hand-over between stages (ctx.state) and picture helpers (sharp).
 *
 * Workspace layout of the results:
 *
 *   decks/<deck>/style/reference.png   style reference (intent style-reference)
 *   decks/<deck>/style/style.yaml      its description, prompt, model and params
 *   decks/<deck>/art/<card>.png        card art (intent art); the card's art field points here
 *   icons/<name>.svg                   vectorised icons (intent icons), + icons/icons.yaml entry
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { loadTemplate, type LoadedTemplate } from '../../../../src/loader.ts';
import { parseDeck, type DeckDocument } from '../../../ui/deck-doc.ts';
import { deckPath } from './deck-edit.ts';
import { StageError, type ImageBackground, type ImageQuality, type RoutedRequest, type StageContext, type StepConfig } from '../types.ts';

export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** Icon file names (src/loader.ts loads icons/<name>.svg with this pattern). */
export const ICON_NAME_RE = /^[a-z][a-z0-9_-]*$/;
/** Most icons one request may make. */
export const MAX_ICONS = 12;

export const styleDir = (deck: string) => `decks/${deck}/style`;
export const styleReferencePath = (deck: string) => `${styleDir(deck)}/reference.png`;
export const styleYamlPath = (deck: string) => `${styleDir(deck)}/style.yaml`;
/** Card art path relative to the deck directory (the value of the card's art field). */
export const artValue = (card: string) => `art/${card}.png`;
export const artPath = (deck: string, card: string) => `decks/${deck}/${artValue(card)}`;
export const ICONS_YAML = 'icons/icons.yaml';
export const iconPath = (name: string) => `icons/${name}.svg`;

/** The validated deck id of a request, or undefined. */
export function targetDeck(request: RoutedRequest): string | undefined {
  const d = request.target.deck;
  return d && ID_RE.test(d) ? d : undefined;
}

export function targetCard(request: RoutedRequest): string | undefined {
  const c = request.target.card;
  return c && ID_RE.test(c) ? c : undefined;
}

/* ------------------------------------------------------------------ state between stages */

/** One picture to make, from image-prompt. */
export interface ImagePrompt {
  /** Icon name, card id or "reference". */
  name: string;
  prompt: string;
}

/** A generated picture waiting for the next stage (icons -> vectorize). */
export interface GeneratedImage {
  name: string;
  /** Absolute path of the PNG in the job's work directory. */
  file: string;
  prompt: string;
  costUsd: number;
}

export interface ImageState {
  imagePrompts?: ImagePrompt[];
  /** Style description written by image-prompt (style-reference). */
  styleDescription?: string;
  /** Pictures for `vectorize` (icons); an empty list: nothing to trace. */
  generated?: GeneratedImage[];

  /* The template pipeline (card-read -> image-edit / image-gen -> vectorize -> template-build). */

  /** What card-read read from the picture (card-read.ts). */
  cardRead?: CardReadResult;
  /** Ids of the new template and its sample deck. */
  templateIds?: { template: string; deck: string };
  /** Card size (trim), mm. */
  templateSize?: { width: number; height: number };
  /** The size was not given: the default was assumed. */
  templateSizeAssumed?: boolean;
  /** The uploaded picture as PNG, cropped to the card (absolute path in the job's work directory). */
  reference?: string;
  /** The frame picture: drawn by image-gen (frame-from-description) or redrawn by image-edit (rebuild). */
  frame?: {
    /** Absolute path of the PNG. */
    file: string;
    costUsd: number;
    /** File name of a traced copy in the template directory (vectorizeFrame), used instead of the PNG. */
    svg?: string;
  };
  /** Where vectorize writes icons (default `icons`; the template pipeline: templates/<id>/icons). */
  iconDir?: string;
  /** Icons vectorize wrote (names). */
  iconNames?: string[];
  /** Icons card-read may list at most: image-gen's plan estimate counts this many. */
  plannedIcons?: number;
  /** Colour zones the zones stage cut out of the frame (masks in templates/<id>/zones/). */
  zones?: ZoneMask[];
  /** A debug picture of the zones (absolute path in the job's work directory), for the result view. */
  zonesPreview?: string;
}

/** A recolourable zone of the frame, as the zones stage wrote it. */
export interface ZoneMask {
  /** Zone name (also the CSS var and the mask file name): `colorBy` of a card type names it. */
  name: string;
  /** The zone's colour on the original card (#rrggbb): the default of its var. */
  color: string;
  description: string;
  /** Mask file relative to the template directory (zones/<name>.png). */
  mask: string;
  /** Share of the card the zone covers (0..1). */
  coverage: number;
  /** Where the mask came from: the redrawn frame's grey or coloured areas, or the photo alone. */
  source: 'frame-grey' | 'frame-color' | 'photo';
}

/** A text slot kind card-read may report. */
export const SLOT_KINDS = ['text', 'richtext', 'value', 'icon', 'art', 'list'] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];

/**
 * Generic slot roles: what a slot is for on any card, so a design's slots map to a game's
 * fields by meaning (the field name of a slot is its role: title, body, cost, value, ...).
 */
export const SLOT_ROLES = ['title', 'subtitle', 'body', 'flavour', 'cost', 'value', 'icon', 'icons', 'art', 'other'] as const;
export type SlotRole = (typeof SLOT_ROLES)[number];

/** One slot of the card, as card-read normalised it. */
export interface CardSlot {
  /** Field name (valid for the engine, unique): the role, `value_2` for a second one, the model's name for `other`. */
  field: string;
  /** What the slot is for. */
  slotRole: SlotRole;
  kind: SlotKind;
  /** [x, y, w, h] as fractions 0..1 of the card. */
  box: [number, number, number, number];
  align: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
  role: 'title' | 'body' | 'number';
  /** #rrggbb. */
  color: string;
  /** The text as printed on the card (may be empty). */
  sampleText: string;
}

/** An icon or symbol of the card to draw (image-gen) and vectorise. */
export interface CardComponent {
  /** Icon name (ICON_NAME_RE, unique). */
  name: string;
  kind: 'icon' | 'symbol';
  description: string;
  /** English prompt for the image model. */
  prompt: string;
}

/** An accent-coloured area of the frame, as card-read reported it. */
export interface CardZone {
  /** Lowercase name (a-z, digits, -), unique, not a palette var. */
  name: string;
  /** #rrggbb as printed. */
  color: string;
  /** Which parts of the frame it covers (English, also used in the frame redraw prompt). */
  description: string;
}

export interface CardReadResult {
  /** A short name for the template. */
  name: string;
  /** Width / height of the card as seen. */
  aspect: number;
  /** The picture shows only the card, cut at its edge. */
  croppedToEdge: boolean;
  /** Where the card is in the picture, fractions [x, y, w, h]. */
  cardBox: [number, number, number, number];
  slots: CardSlot[];
  /** #rrggbb colours of the card. */
  palette: string[];
  fontsMood: 'serif' | 'sans' | 'display';
  components: CardComponent[];
  /** Components left out by the maxIcons cap (names). */
  dropped: string[];
  /** Areas of the frame in an accent colour that changes per card type or colour (recolourable zones). */
  zones: CardZone[];
  /** Instruction for the image model to redraw the frame without text and symbols. */
  frameEditPrompt: string;
}

export const imageState = (ctx: StageContext): ImageState => ctx.state as ImageState;

/* ------------------------------------------------------------------ image params */

export interface ImageParams {
  size?: string;
  quality?: ImageQuality;
  background?: ImageBackground;
  outputFormat?: string;
  extra?: Record<string, unknown>;
  /** Expected image output tokens per picture (estimate). */
  outputTokens?: number;
}

const QUALITIES = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
const BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);

/**
 * Image parameters of a step: `params` from the config over the stage's defaults. A value of
 * null in the config drops the parameter (the API's default applies), so a parameter a model
 * refuses is removed in pipeline.yaml, not in code.
 */
export function imageParams(step: StepConfig, defaults: ImageParams): ImageParams {
  const p = step.params;
  const pick = <T>(key: string, fallback: T | undefined, ok: (v: unknown) => boolean): T | undefined => {
    if (!Object.hasOwn(p, key)) return fallback;
    const v = p[key];
    if (v === null) return undefined;
    if (!ok(v)) throw new StageError(`Błędna konfiguracja etapu ${step.stage}: params.${key} = ${JSON.stringify(v)}.`);
    return v as T;
  };
  const extra = pick<Record<string, unknown>>('extra', defaults.extra, (v) => typeof v === 'object' && v !== null && !Array.isArray(v));
  return {
    size: pick('size', defaults.size, (v) => typeof v === 'string' && (/^\d{2,4}x\d{2,4}$/.test(v) || v === 'auto' || v === 'match-art')),
    quality: pick('quality', defaults.quality, (v) => typeof v === 'string' && QUALITIES.has(v)),
    background: pick('background', defaults.background, (v) => typeof v === 'string' && BACKGROUNDS.has(v)),
    outputFormat: pick('outputFormat', defaults.outputFormat, (v) => v === 'png' || v === 'webp' || v === 'jpeg'),
    extra,
    outputTokens: pick('outputTokens', defaults.outputTokens, (v) => typeof v === 'number' && v > 0),
  };
}

/** `match-art`: the API size closest to the art box's aspect ratio. */
export function sizeForBox(box: readonly number[] | undefined): string {
  const [, , w = 1, h = 1] = box ?? [];
  const ratio = w / h;
  if (ratio > 1.15) return '1536x1024';
  if (ratio < 0.87) return '1024x1536';
  return '1024x1024';
}

/* ------------------------------------------------------------------ deck context */

export interface DeckContext {
  deck: string;
  text: string;
  doc: DeckDocument;
  def: { name?: string; template?: string; lang?: string; styles?: Record<string, { template?: string }> };
  template: LoadedTemplate;
  /** Field of the template's first art layer, and its box (mm). */
  art?: { field: string; box: number[] };
  /** Description from decks/<deck>/style/style.yaml, when the deck has a style reference. */
  style?: string;
}

/** Reads the job's copy of the deck, its template and its style description. */
export async function deckContext(ctx: StageContext, deck: string): Promise<DeckContext> {
  let text: string;
  try {
    text = await readFile(join(ctx.filesDir, deckPath(deck)), 'utf8');
  } catch {
    throw new StageError(`Talia „${deck}” nie istnieje w studiu.`);
  }
  const doc = parseDeck(text);
  if (doc.errors.length) throw new StageError(`Plik talii „${deck}” nie jest poprawnym YAML-em; popraw go najpierw.`, doc.errors.map((e) => e.message));
  const def = (doc.toJS() ?? {}) as DeckContext['def'];
  const templateId = def.template ?? Object.values(def.styles ?? {}).find((s) => s?.template)?.template;
  if (!templateId) throw new StageError(`Talia „${deck}” nie ma szablonu.`);
  let template: LoadedTemplate;
  try {
    template = await loadTemplate(await ctx.library(), templateId);
  } catch (err) {
    throw new StageError(`Nie udało się wczytać szablonu „${templateId}”.`, [err instanceof Error ? err.message : String(err)]);
  }
  const layer = template.layers.find((l) => l.type === 'art') as { field: string; box: number[] } | undefined;
  return { deck, text, doc, def, template, art: layer ? { field: layer.field, box: [...layer.box] } : undefined, style: await readStyle(ctx, deck) };
}

/** The `description` of the deck's style.yaml (job copy), if any. */
export async function readStyle(ctx: StageContext, deck: string): Promise<string | undefined> {
  try {
    const raw = parse(await readFile(join(ctx.filesDir, styleYamlPath(deck)), 'utf8')) as { description?: unknown } | null;
    return typeof raw?.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ pictures */

/** Width and height the style reference is reduced to before it goes to image-edit. */
export const REFERENCE_INPUT = { width: 512, height: 768 } as const;

/** Writes `src` scaled (and centre-cropped) to width x height as PNG; returns the PNG. */
export async function downscale(src: Buffer, width: number = REFERENCE_INPUT.width, height: number = REFERENCE_INPUT.height): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  return sharp(src).resize(width, height, { fit: 'cover', position: 'centre' }).png().toBuffer();
}

/** The picture as PNG (providers may answer webp or jpeg when configured so). */
export async function asPng(data: Buffer, mediaType: string): Promise<Buffer> {
  if (mediaType === 'image/png') return data;
  const { default: sharp } = await import('sharp');
  return sharp(data).png().toBuffer();
}

/** A small JPEG data URL of a picture (card previews: the job's files are not in the render library). */
export async function previewDataUrl(data: Buffer, width = 480): Promise<string> {
  const { default: sharp } = await import('sharp');
  const jpeg = await sharp(data).resize({ width, withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

/** Shared rule of every image prompt. */
export const NO_TEXT_RULE = 'No text, letters, numbers, captions, signatures, watermarks, logos, card frames or borders anywhere in the picture.';
