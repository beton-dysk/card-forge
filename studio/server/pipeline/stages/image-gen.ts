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
 * - frame-from-description: one empty card frame (no text) into the job's work directory, for
 *   `template-agent`. Defaults: 1024x1536, quality medium.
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
import { imageOutputTokens } from '../runtime.ts';
import { StageError, type ImageOutcome, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput } from '../types.ts';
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

/** Rough prompt length for plan-time estimates (the prompt is written by image-prompt). */
const PROMPT_CHARS = 900;

function genDefaults(request: RoutedRequest): ImageParams {
  return request.intent === 'icons' ? { size: '1024x1024', quality: 'low', background: 'transparent' } : { size: '1024x1536', quality: 'medium' };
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
    if (ctx.request.intent !== 'style-reference' && ctx.request.intent !== 'icons' && ctx.request.intent !== 'frame-from-description') throw new StageError(`Etap image-gen nie obsługuje zadania „${ctx.request.intent}”.`);
    const params = imageParams(ctx.step, genDefaults(ctx.request));
    return ctx.runtime.estimateImages(ctx.step, { count: expectedImages(ctx.request), promptChars: PROMPT_CHARS, refs: 0, outputImageTokens: estimateTokens(params, params.size) });
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const intent = ctx.request.intent;
    const params = imageParams(ctx.step, genDefaults(ctx.request));
    const size = concreteSize(params.size, undefined);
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
      imageState(ctx).generated = [{ name: 'frame', file, prompt: prompt.prompt, costUsd: out.costUsd }];
      return { summary: 'Ramka narysowana; szablon w następnym etapie.', details: [`frame.png (${out.cached ? 'z cache' : cost(out.costUsd)})`] };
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
    if (!deck) return [];
    const out = [deckPath(deck), styleReferencePath(deck), styleYamlPath(deck)];
    const card = targetCard(request);
    if (card) out.push(artPath(deck, card));
    return out;
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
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

/** The deck's style reference (job copy). */
async function reference(ctx: StageContext, deck: string): Promise<Buffer> {
  try {
    return await readFile(join(ctx.filesDir, styleReferencePath(deck)));
  } catch {
    throw new StageError(`Talia „${deck}” nie ma jeszcze grafiki referencyjnej stylu. Najpierw poproś np. „Styl talii: akwarela”.`);
  }
}
