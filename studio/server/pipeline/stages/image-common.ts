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
  generated?: GeneratedImage[];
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
