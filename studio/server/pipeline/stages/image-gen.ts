/**
 * Stages `image-gen` and `image-edit`: the image model draws the prompts image-prompt left in
 * ctx.state. Every call goes through the runtime (cache, budget, ledger, fallback); the cost
 * of each picture is reported per file (StageOutput.fileCosts) for the diff view.
 *
 * image-gen
 * - style-reference: decks/<deck>/style/reference.png + style.yaml (description, prompt,
 *   provider, model, params). Defaults: 1024x1536, quality medium.
 * - icons: one transparent PNG per icon into the job's work directory, for `vectorize`.
 *   Defaults: 1024x1024, quality low, background transparent.
 * - frame-from-description (step param subject: frame, the default there): one empty card
 *   frame (no text) into the job's work directory, for card-read and template-build.
 *   Defaults: 1024x1536, quality medium.
 * - template icons (template-from-reference, or frame-from-description with subject: icons):
 *   one transparent PNG per component card-read listed, from its prompts (no image-prompt
 *   stage), for `vectorize`. Defaults: 1024x1024, quality low, background transparent; step
 *   param concurrency (default 2) calls at a time.
 *
 * image-edit (template-from-reference, mode rebuild): the frame. card-read decided where it
 *   comes from (ctx.state.frameSource, layout.ts frameSourceOf):
 *   - `edit` (one card cropped to its edges, same look): the redraw. The upload (cropped to the
 *     card by card-read, scaled to fit 1024x1536) is the input picture, card-read's
 *     frameEditPrompt the instruction (plus: paint the accent zones neutral light grey, so the
 *     zones stage can make them recolourable).
 *   - `generate` (a new style, a photo with a background or in perspective, many cards, a
 *     sketch): a FRESH frame, generated with no input picture (the photo is never its base) by
 *     the step param generateModel (gpt-image-2.5-flare in the default config; else the step's
 *     model), from layout.ts freshFramePrompt: card-read's framePrompt, the style, every region
 *     with its place, the card-type colour regions neutral light grey, the art area a plain
 *     placeholder. The Image API takes no reference picture for generation, so the photo is not
 *     sent at all.
 *   The result is templates/<id>/frame.png. Defaults: size from the card's orientation
 *   (1024x1536 or 1536x1024), quality medium. Step param vectorizeFrame (default false, edit
 *   path) also traces it in colour into frame.svg, which the template then uses; a painted
 *   frame traced by vtracer loses detail, and the PNG is ~300 DPI anyway.
 *
 * image-edit (art)
 * - The deck's style reference, scaled to 512x768 (sharp), is the input picture; the result
 *   goes to decks/<deck>/art/<card>.png and the card's art field (the template's art layer)
 *   is set to art/<card>.png. A preview of the card is rendered with the new art.
 *   Defaults: size match-art (the API size closest to the art box), quality low.
 *
 * Step params (pipeline.yaml): size, quality, background, outputFormat, extra (other API
 * parameters as they are), outputTokens (estimate). null drops a parameter.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Document } from 'yaml';
import { cardIds, mergedCard, parseDeck, setCardValue } from '../../../ui/deck-doc.ts';
import { requestMode } from '../config.ts';
import { imageOutputTokens } from '../runtime.ts';
import { StageError, type ImageOutcome, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput, type StepConfig } from '../types.ts';
import { freshFramePrompt } from './layout.ts';
import { DEFAULT_MAX_ICONS, neutralZonesRule } from './card-read.ts';
import { deckPath } from './deck-edit.ts';
import {
  artPath,
  artValue,
  asPng,
  deckContext,
  downscale,
  imageParams,
  imageState,
  NO_TEXT_RULE,
  previewDataUrl,
  REFERENCE_INPUT,
  sizeForBox,
  styleReferencePath,
  styleYamlPath,
  targetCard,
  targetDeck,
  type ImageParams,
  type ImagePrompt,
} from './image-common.ts';
import { expectedImages } from './image-prompt.ts';
import { cardSize } from './template-agent.ts';
import { traceFrame } from './vectorize.ts';

/** Rough prompt length for plan-time estimates (the prompt is written by image-prompt). */
const PROMPT_CHARS = 900;
/** Rough length of a component prompt from card-read, with ICON_RULE. */
const ICON_PROMPT_CHARS = 500;

/** What an image-gen step draws. */
export type GenSubject = 'style' | 'icons' | 'frame' | 'template-icons';

/** The subject of an image-gen step: from the intent, or the step param `subject` (frame-from-description). */
export function genSubject(request: RoutedRequest, params: Record<string, unknown>): GenSubject {
  switch (request.intent) {
    case 'style-reference':
      return 'style';
    case 'icons':
      return 'icons';
    case 'template-from-reference':
      return 'template-icons';
    case 'frame-from-description':
      return params.subject === 'icons' ? 'template-icons' : 'frame';
    default:
      throw new StageError(`Etap image-gen nie obsługuje zadania „${request.intent}”.`);
  }
}

function genDefaults(subject: GenSubject): ImageParams {
  return subject === 'icons' || subject === 'template-icons' ? { size: '1024x1024', quality: 'low', background: 'transparent' } : { size: '1024x1536', quality: 'medium' };
}

/** Appended to the prompts of template icons: a shape vectorize can trace as one colour. */
export const ICON_RULE =
  'Draw it as one bold, solid black silhouette glyph on a fully transparent background, centred, filling about 80% of the canvas: thick simple shapes, no thin outlines, no shading, no gradients, no background, no text.';

/**
 * Runs `fn` over `items`, at most `limit` at a time, keeping the order of the results. After a
 * failure no further item is started (the calls are paid), and the first error is thrown.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

const EDIT_DEFAULTS: ImageParams = { size: 'match-art', quality: 'low' };

function prompts(ctx: StageContext): ImagePrompt[] {
  const p = imageState(ctx).imagePrompts;
  if (!p?.length) throw new StageError(`Etap ${ctx.step.stage} potrzebuje opisu obrazu: dodaj przed nim etap image-prompt.`);
  return p;
}

/** The prompt as sent: the no-text rule is always repeated at the end. */
const finalPrompt = (prompt: string, intent?: string) => `${prompt}\n\n${intent === 'frame-from-description' ? FRAME_RULE : NO_TEXT_RULE}`;

/** The frame variant of NO_TEXT_RULE: a frame is wanted, text still is not. */
export const FRAME_RULE =
  'No text, letters, numbers, captions, symbols, signatures, watermarks or logos anywhere, not even placeholder text: every panel stays empty. The card frame fills the whole picture edge to edge, flat and straight, no background around it.';

async function put(ctx: StageContext, path: string, data: Buffer | string): Promise<void> {
  const file = join(ctx.filesDir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data);
}

/** Resolves `match-art` (needs the art box) and `auto`. */
function concreteSize(size: string | undefined, box: readonly number[] | undefined): string | undefined {
  if (size === 'match-art') return sizeForBox(box);
  return size;
}

function estimateTokens(params: ImageParams, size: string | undefined): number {
  return params.outputTokens ?? imageOutputTokens(size, params.quality);
}

const cost = (n: number) => `${n.toFixed(4).replace('.', ',')} $`;

export const imageGenStage: Stage = {
  id: 'image-gen',

  inputs(request: RoutedRequest): string[] {
    const deck = targetDeck(request);
    if (request.intent === 'style-reference' && deck) return [styleReferencePath(deck), styleYamlPath(deck)];
    return [];
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    const subject = genSubject(ctx.request, ctx.step.params);
    const params = imageParams(ctx.step, genDefaults(subject));
    const icons = subject === 'template-icons';
    // Template icons: as many as card-read may list (its maxIcons) at plan time; after the read (the confirmation step) as many as it listed.
    const read = imageState(ctx).cardRead;
    const count = icons ? (read ? read.components.length : (imageState(ctx).plannedIcons ?? DEFAULT_MAX_ICONS)) : expectedImages(ctx.request);
    if (count <= 0) return { usd: 0, planUsd: 0, cached: false, calls: [] };
    const est = ctx.runtime.estimateImages(ctx.step, { count, promptChars: icons ? ICON_PROMPT_CHARS : PROMPT_CHARS, refs: 0, outputImageTokens: estimateTokens(params, params.size) });
    const label = subject === 'frame' ? 'ramka' : subject === 'style' ? 'grafika stylu' : 'ikona';
    return { ...est, calls: [{ label, model: ctx.step.model, count, usd: est.usd }] };
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const intent = ctx.request.intent;
    const subject = genSubject(ctx.request, ctx.step.params);
    const params = imageParams(ctx.step, genDefaults(subject));
    const size = concreteSize(params.size, undefined);
    if (subject === 'template-icons') return templateIcons(ctx, params, size);
    const list = prompts(ctx);
    const outcomes: { prompt: ImagePrompt; out: ImageOutcome }[] = [];
    for (const [i, p] of list.entries()) {
      ctx.progress(list.length > 1 ? `Rysuję ${i + 1}/${list.length}: ${p.name}…` : 'Rysuję obraz…');
      const out = await ctx.runtime.image(
        ctx.step,
        { op: 'generate', prompt: finalPrompt(p.prompt, intent), size, quality: params.quality, background: params.background, outputFormat: params.outputFormat, extra: params.extra },
        { outputImageTokens: estimateTokens(params, size), signal: ctx.signal },
      );
      outcomes.push({ prompt: p, out });
    }

    if (intent === 'style-reference') {
      const deck = targetDeck(ctx.request);
      if (!deck) throw new StageError('Której talii dotyczy prośba?');
      const { prompt, out } = outcomes[0]!;
      const png = await asPng(out.images[0]!.data, out.images[0]!.mediaType);
      await put(ctx, styleReferencePath(deck), png);
      const doc = new Document({
        description: imageState(ctx).styleDescription ?? prompt.prompt.slice(0, 300),
        image: 'reference.png',
        prompt: prompt.prompt,
        provider: out.provider,
        model: out.model,
        params: { size: size ?? null, quality: params.quality ?? null, background: params.background ?? null },
      });
      doc.commentBefore = ' Style reference of the deck (card-forge studio assistant).\n The art and icon prompts repeat `description`; edit it to steer them.';
      await put(ctx, styleYamlPath(deck), doc.toString());
      return {
        summary: `Grafika referencyjna stylu talii „${deck}” gotowa.`,
        details: [`${styleReferencePath(deck)} (${out.cached ? 'z cache' : cost(out.costUsd)})`],
        fileCosts: { [styleReferencePath(deck)]: out.costUsd },
      };
    }

    if (intent === 'frame-from-description') {
      const { prompt, out } = outcomes[0]!;
      const file = join(ctx.workDir, 'frame.png');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, await asPng(out.images[0]!.data, out.images[0]!.mediaType));
      const state = imageState(ctx);
      state.frame = { file, costUsd: out.costUsd };
      // The optional template-agent plugin finds the frame here.
      state.generated = [{ name: 'frame', file, prompt: prompt.prompt, costUsd: out.costUsd }];
      return { summary: 'Ramka narysowana; szablon w następnych etapach.', details: [`frame.png (${out.cached ? 'z cache' : cost(out.costUsd)})`] };
    }

    if (intent === 'icons') {
      const state = imageState(ctx);
      state.generated = [];
      for (const { prompt, out } of outcomes) {
        const file = join(ctx.workDir, 'icons', `${prompt.name}.png`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, await asPng(out.images[0]!.data, out.images[0]!.mediaType));
        state.generated.push({ name: prompt.name, file, prompt: prompt.prompt, costUsd: out.costUsd });
      }
      return {
        summary: `Narysowano ${outcomes.length} ${outcomes.length === 1 ? 'ikonę' : 'ikony'}; wektoryzacja w następnym etapie.`,
        details: outcomes.map(({ prompt, out }) => `${prompt.name} (${out.cached ? 'z cache' : cost(out.costUsd)})`),
      };
    }
    throw new StageError(`Etap image-gen nie obsługuje zadania „${intent}”.`);
  },
};

export const imageEditStage: Stage = {
  id: 'image-edit',

  inputs(request: RoutedRequest): string[] {
    const deck = targetDeck(request);
    if (!deck || request.intent !== 'art') return [];
    const out = [deckPath(deck), styleReferencePath(deck), styleYamlPath(deck)];
    const card = targetCard(request);
    if (card) out.push(artPath(deck, card));
    return out;
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    if (ctx.request.intent === 'template-from-reference') {
      // Trace keeps the photo as the frame: nothing to redraw (normally the step's modes skip it).
      if (requestMode(ctx.request) !== 'rebuild') return { usd: 0, planUsd: 0, cached: false };
      return frameEstimate(ctx);
    }
    if (ctx.request.intent !== 'art') throw new StageError(`Etap image-edit nie obsługuje zadania „${ctx.request.intent}”.`);
    const deck = targetDeck(ctx.request);
    if (!deck) throw new StageError('Której talii dotyczy prośba? Otwórz talię albo podaj jej id.');
    const d = await deckContext(ctx, deck);
    await reference(ctx, deck);
    const params = imageParams(ctx.step, EDIT_DEFAULTS);
    const size = concreteSize(params.size, d.art?.box);
    return ctx.runtime.estimateImages(ctx.step, { count: 1, promptChars: PROMPT_CHARS, refs: 1, outputImageTokens: estimateTokens(params, size) });
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    if (ctx.request.intent === 'template-from-reference') {
      if (requestMode(ctx.request) !== 'rebuild') return { summary: 'Tryb trace: ramki nie przerysowuję.' };
      return frameRedraw(ctx);
    }
    const deck = targetDeck(ctx.request);
    const card = targetCard(ctx.request);
    if (!deck || !card) throw new StageError('Do której karty zrobić ilustrację? Otwórz kartę albo podaj jej id.');
    const d = await deckContext(ctx, deck);
    if (!d.art) throw new StageError(`Szablon „${d.template.id}” nie ma pola na ilustrację (warstwy typu art).`);
    const index = cardIds(d.doc).indexOf(card);
    if (index < 0) throw new StageError(`W talii „${deck}” nie ma karty „${card}”.`);
    const params = imageParams(ctx.step, EDIT_DEFAULTS);
    const size = concreteSize(params.size, d.art.box);

    // The style reference, reduced: cheaper input tokens, same style.
    const small = await downscale(await reference(ctx, deck));
    const refFile = join(ctx.workDir, `style-reference-${REFERENCE_INPUT.width}x${REFERENCE_INPUT.height}.png`);
    await mkdir(dirname(refFile), { recursive: true });
    await writeFile(refFile, small);

    const prompt = prompts(ctx)[0]!;
    ctx.progress('Rysuję ilustrację w stylu talii…');
    const out = await ctx.runtime.image(
      ctx.step,
      {
        op: 'edit',
        prompt: `${prompt.prompt}\n\nMatch the visual style of the reference picture (medium, palette, lighting, detail); do not copy its subject or composition.\n${NO_TEXT_RULE}`,
        refs: [{ path: refFile, name: `${styleReferencePath(deck)} (${REFERENCE_INPUT.width}x${REFERENCE_INPUT.height})`, mediaType: 'image/png' }],
        size,
        quality: params.quality,
        background: params.background,
        outputFormat: params.outputFormat,
        extra: params.extra,
      },
      { outputImageTokens: estimateTokens(params, size), signal: ctx.signal },
    );
    const png = await asPng(out.images[0]!.data, out.images[0]!.mediaType);
    const file = artPath(deck, card);
    await put(ctx, file, png);

    // The card's art field -> art/<card>.png (comments of deck.yaml survive).
    const doc = parseDeck(await readFile(join(ctx.filesDir, deckPath(deck)), 'utf8'));
    setCardValue(doc, index, d.art.field, artValue(card));
    await writeFile(join(ctx.filesDir, deckPath(deck)), doc.toString());

    // Preview: the job's files are not in the render library, so the art goes in as a data URL.
    const previewCard = { ...(mergedCard(doc, index) as Record<string, unknown>), [d.art.field]: await previewDataUrl(png) };
    return {
      summary: `Ilustracja karty „${card}” gotowa.`,
      details: [`${file} (${out.cached ? 'z cache' : cost(out.costUsd)})`, `${card}.${d.art.field} = ${artValue(card)}`],
      previews: [{ deck, template: d.template.id, cards: [previewCard] }],
      fileCosts: { [file]: out.costUsd },
    };
  },
};

/** Template icons: one picture per component card-read listed, `concurrency` calls at a time. */
async function templateIcons(ctx: StageContext, params: ImageParams, size: string | undefined): Promise<StageOutput> {
  const state = imageState(ctx);
  if (!state.cardRead) throw new StageError('Etap image-gen (ikony szablonu) potrzebuje odczytu karty: dodaj przed nim etap card-read.');
  const components = state.cardRead.components;
  state.generated = [];
  if (!components.length) return { summary: 'Karta nie ma symboli do narysowania.' };
  const concurrency = typeof ctx.step.params.concurrency === 'number' ? Math.min(4, Math.max(1, Math.round(ctx.step.params.concurrency))) : 2;
  let started = 0;
  const outcomes = await mapLimit(components, concurrency, async (c) => {
    ctx.progress(`Rysuję ikonę ${++started}/${components.length}: ${c.name}…`);
    const out = await ctx.runtime.image(
      ctx.step,
      { op: 'generate', prompt: `${c.prompt}\n\n${ICON_RULE}`, size, quality: params.quality, background: params.background, outputFormat: params.outputFormat, extra: params.extra },
      { outputImageTokens: estimateTokens(params, size), signal: ctx.signal },
    );
    const file = join(ctx.workDir, 'icons', `${c.name}.png`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, await asPng(out.images[0]!.data, out.images[0]!.mediaType));
    return { name: c.name, file, prompt: c.prompt, costUsd: out.costUsd, cached: out.cached };
  });
  state.generated = outcomes.map(({ cached: _c, ...g }) => g);
  return {
    summary: `Narysowano ${outcomes.length} ${outcomes.length === 1 ? 'ikonę' : 'ikony'}; wektoryzacja w następnym etapie.`,
    details: outcomes.map((o) => `${o.name} (${o.cached ? 'z cache' : cost(o.costUsd)})`),
  };
}

/* ------------------------------------------------------------------ frame redraw (image-edit) */

/** The API size of the frame redraw: the card's orientation (from the router's size param; default portrait). */
function frameSize(request: RoutedRequest, landscape?: boolean): string {
  const s = cardSize(request.params);
  return (landscape ?? (s ? s.width > s.height : false)) ? '1536x1024' : '1024x1536';
}

const FRAME_EDIT_DEFAULTS: ImageParams = { quality: 'medium' };

/** Appended to card-read's frameEditPrompt. */
export const FRAME_EDIT_RULE =
  'Keep the frame design exactly, but leave no text, letters, numbers, symbols, icons, logos or illustration anywhere: every panel and the art window stay empty. Fill the whole picture with the card, edge to edge, flat and straight.';

/** Rough length of a fresh frame prompt (card-read's framePrompt, the style, the regions). */
const FRESH_PROMPT_CHARS = 1800;

/**
 * The model that draws a fresh frame: step param generateModel (default: the step's model).
 * The step's provider runs it; its price comes from the price list like any model's.
 */
export function freshFrameStep(step: StepConfig): StepConfig {
  const model = typeof step.params.generateModel === 'string' && step.params.generateModel.trim() ? step.params.generateModel.trim() : step.model;
  return { ...step, model, fallback: undefined };
}

/**
 * The frame's estimate. Before card-read (plan time) it is not known whether the photo is
 * redrawn or a fresh frame is drawn: the dearer of the two counts. After it (the confirmation
 * step) the read decided: exactly that call.
 */
async function frameEstimate(ctx: StageContext): Promise<StageEstimate> {
  if (!ctx.images.length) throw new StageError('Załącz zdjęcie albo skan karty (przycięte do krawędzi), z którego mam zrobić szablon.');
  const params = imageParams(ctx.step, FRAME_EDIT_DEFAULTS);
  const s = imageState(ctx).templateSize;
  const size = params.size && params.size !== 'match-art' ? params.size : frameSize(ctx.request, s ? s.width > s.height : undefined);
  // The upload goes in at up to 1024x1536: about two 512x768 reference pictures.
  const edit = ctx.runtime.estimateImages(ctx.step, { count: 1, promptChars: PROMPT_CHARS, refs: 2, outputImageTokens: estimateTokens(params, size) });
  const fresh = freshFrameStep(ctx.step);
  const generate = ctx.runtime.estimateImages(fresh, { count: 1, promptChars: FRESH_PROMPT_CHARS, refs: 0, outputImageTokens: estimateTokens(params, size) });
  const source = imageState(ctx).frameSource;
  if (source === 'edit') return { ...edit, calls: [{ label: 'ramka (przerysowanie zdjęcia)', model: ctx.step.model, count: 1, usd: edit.usd }] };
  if (source === 'generate') return { ...generate, calls: [{ label: 'ramka (nowa, z układu)', model: fresh.model, count: 1, usd: generate.usd }] };
  const max = edit.usd >= generate.usd ? { est: edit, model: ctx.step.model } : { est: generate, model: fresh.model };
  return { ...max.est, calls: [{ label: 'ramka (przerysowanie albo nowa)', model: max.model, count: 1, usd: max.est.usd }] };
}

/** A fresh frame drawn from the read layout and style (no input picture): the photo is never its base. */
async function freshFrame(ctx: StageContext): Promise<StageOutput> {
  const state = imageState(ctx);
  const read = state.cardRead!;
  const s = state.templateSize!;
  const params = imageParams(ctx.step, FRAME_EDIT_DEFAULTS);
  const size = params.size && params.size !== 'match-art' ? params.size : frameSize(ctx.request, s.width > s.height);
  const step = freshFrameStep(ctx.step);
  ctx.progress(`Rysuję nową ramkę według układu${read.intent.style ? ` (${read.intent.style})` : ''}…`);
  const out = await ctx.runtime.image(
    step,
    { op: 'generate', prompt: `${freshFramePrompt(read, s)}\n\n${FRAME_RULE}`, size, quality: params.quality, background: params.background, outputFormat: params.outputFormat, extra: params.extra },
    { outputImageTokens: estimateTokens(params, size), signal: ctx.signal },
  );
  const tdir = `templates/${state.templateIds!.template}`;
  await put(ctx, `${tdir}/frame.png`, await asPng(out.images[0]!.data, out.images[0]!.mediaType));
  state.frame = { file: join(ctx.filesDir, tdir, 'frame.png'), costUsd: out.costUsd };
  return {
    summary: 'Nowa ramka narysowana według odczytanego układu (bez tekstów i symboli; zdjęcie nie było podstawą).',
    details: [`${tdir}/frame.png (${step.model}, ${out.cached ? 'z cache' : cost(out.costUsd)})`],
    fileCosts: { [`${tdir}/frame.png`]: out.costUsd },
  };
}

async function frameRedraw(ctx: StageContext): Promise<StageOutput> {
  const state = imageState(ctx);
  if (!state.cardRead || !state.templateIds || !state.templateSize) throw new StageError('Etap image-edit (ramka) potrzebuje odczytu karty: dodaj przed nim etap card-read.');
  // Only a single card cropped to its edges, wanted in the same look, is redrawn from the photo.
  if (state.frameSource === 'generate') return freshFrame(ctx);
  if (!state.reference) throw new StageError('Etap image-edit (ramka) potrzebuje odczytu karty: dodaj przed nim etap card-read.');
  const params = imageParams(ctx.step, FRAME_EDIT_DEFAULTS);
  const s = state.templateSize;
  const size = params.size && params.size !== 'match-art' ? params.size : frameSize(ctx.request, s.width > s.height);
  const { default: sharp } = await import('sharp');
  const input = join(ctx.workDir, 'frame-input.png');
  const [w, h] = size === '1536x1024' ? [1536, 1024] : [1024, 1536];
  await writeFile(input, await sharp(state.reference).resize(w, h, { fit: 'inside', withoutEnlargement: true }).png().toBuffer());

  ctx.progress('Przerysowuję ramkę bez tekstów…');
  const out = await ctx.runtime.image(
    ctx.step,
    {
      op: 'edit',
      prompt: [state.cardRead.frameEditPrompt, neutralZonesRule(state.cardRead.zones), FRAME_EDIT_RULE].filter(Boolean).join('\n\n'),
      refs: [{ path: input, name: 'reference.png', mediaType: 'image/png' }],
      size,
      quality: params.quality,
      background: params.background,
      outputFormat: params.outputFormat,
      extra: params.extra,
    },
    { outputImageTokens: estimateTokens(params, size), signal: ctx.signal },
  );
  const tdir = `templates/${state.templateIds.template}`;
  const png = await asPng(out.images[0]!.data, out.images[0]!.mediaType);
  await put(ctx, `${tdir}/frame.png`, png);
  state.frame = { file: join(ctx.filesDir, tdir, 'frame.png'), costUsd: out.costUsd };
  const details = [`${tdir}/frame.png (${out.cached ? 'z cache' : cost(out.costUsd)})`];
  const warnings: string[] = [];
  if (ctx.step.params.vectorizeFrame === true) {
    ctx.progress('Wektoryzuję ramkę…');
    try {
      await put(ctx, `${tdir}/frame.svg`, await traceFrame(png));
      state.frame.svg = 'frame.svg';
      details.push(`${tdir}/frame.svg (wektoryzacja)`);
    } catch (err) {
      warnings.push(`Wektoryzacja ramki nie powiodła się; szablon użyje frame.png (${err instanceof Error ? err.message : String(err)}).`);
    }
  }
  return { summary: 'Ramka przerysowana bez tekstów i symboli.', details, warnings, fileCosts: { [`${tdir}/frame.png`]: out.costUsd } };
}

/** The deck's style reference (job copy). */
async function reference(ctx: StageContext, deck: string): Promise<Buffer> {
  try {
    return await readFile(join(ctx.filesDir, styleReferencePath(deck)));
  } catch {
    throw new StageError(`Talia „${deck}” nie ma jeszcze grafiki referencyjnej stylu. Najpierw poproś np. „Styl talii: akwarela”.`);
  }
}
