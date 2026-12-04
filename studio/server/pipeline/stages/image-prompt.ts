/**
 * Stage `image-prompt` (intents style-reference, art, icons, frame-from-description): a text model turns the user's
 * request plus the deck and template context into prompts for the image model:
 *
 *   {summary, style, images: [{name, prompt}]}
 *
 * - style-reference: one picture (name "reference"); `style` is a short description of the
 *   visual style, saved in style.yaml and reused by later art and icon prompts.
 * - art: one picture for the card in focus, in the deck's style description, composed for the
 *   art box's aspect ratio.
 * - frame-from-description: one card frame without any text (name "frame"), portrait, with
 *   empty panels where the template's slots will go (template-agent builds them).
 * - icons: one picture per icon (names: lowercase, letters, digits, _ or -), a solid black
 *   glyph on a transparent background, ready for vectorize.
 *
 * No prompt may ask for text or lettering (NO_TEXT_RULE is appended to every prompt by the
 * image stages too). The prompts are left in ctx.state for image-gen / image-edit.
 */
import { z } from 'zod';
import { cardIds, mergedCard } from '../../../ui/deck-doc.ts';
import { jsonBlocks, registerFakeAnswer } from '../providers/fake.ts';
import { StageError, type JsonSchema, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput, type TextCall } from '../types.ts';
import { deckPath } from './deck-edit.ts';
import {
  deckContext,
  ICON_NAME_RE,
  ICONS_YAML,
  imageState,
  MAX_ICONS,
  NO_TEXT_RULE,
  readStyle,
  styleYamlPath,
  targetCard,
  targetDeck,
  type DeckContext,
  type ImagePrompt,
} from './image-common.ts';

export const IMAGE_PROMPT_SCHEMA_NAME = 'image-prompt';

export const IMAGE_PROMPT_SCHEMA: JsonSchema = {
  name: IMAGE_PROMPT_SCHEMA_NAME,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'style', 'images'],
    properties: {
      summary: { type: 'string', description: 'one short sentence in Polish for the user: what will be drawn' },
      style: { type: ['string', 'null'], description: 'style-reference only: a reusable description of the visual style (English, max 60 words); null otherwise' },
      images: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'prompt'],
          properties: {
            name: { type: 'string', description: 'icons: the icon name (lowercase a-z, digits, - or _); art: the card id; style-reference: "reference"; frame-from-description: "frame"' },
            prompt: { type: 'string', description: 'the full prompt for the image model, in English' },
          },
        },
      },
    },
  },
};

const OutputSchema = z.object({
  summary: z.string().default(''),
  style: z.string().nullish(),
  images: z.array(z.object({ name: z.string(), prompt: z.string().min(1) })).min(1),
});

const SYSTEM = `You write prompts for an image model that makes pictures for playing cards (card-forge).
You get the user's request (usually Polish), the intent and the deck/template context.
Answer with JSON only. Write prompts in English. Every prompt must be self-contained.
${NO_TEXT_RULE} The card frame and texts come from the template; the picture is art only.

Intent style-reference: one image named "reference": a single illustration that establishes the
deck's visual style (medium, palette, lighting, line quality, level of detail, mood), showing a
typical subject of the deck. Also set "style" to a reusable description of that style (English,
at most 60 words) that later prompts can repeat.

Intent art: one image named with the card id: an illustration of the card's subject (from its
name and texts). Follow the deck's style description exactly when one is given. Compose for the
given art box aspect ratio, subject centred with some margin, since the frame may crop edges.
style is null.

Intent frame-from-description: one image named "frame": the empty frame of a playing card, seen
flat and straight, filling the whole canvas edge to edge (portrait, card proportions, no background
around the card, no perspective). Describe the requested style, materials, ornaments and colours,
and plain empty panels (a title bar at the top, a large art window, a text box for rules, small
plates for cost or stats as fitting) with clear edges and even, light or dark fills so text can sit
on them. Absolutely no text, letters, numbers or symbols in the panels. style is null.

Intent icons: one image per requested icon (at most ${MAX_ICONS}). name: a short lowercase
English name (a-z, digits, -), not one of the existing icon names. Prompt: a single bold, flat,
solid black glyph of the subject on a fully transparent background, centred, filling about 80%
of the canvas, thick simple shapes, no outlines-only thin strokes, no shading, no gradients, no
background, no text. Keep all icons of one request consistent. style is null.`;

interface Prepared {
  call: TextCall;
  deck?: DeckContext;
  existingIcons: Set<string>;
}

/** Text values of a card, for the art prompt (images, flags and lists left out). */
function cardTexts(card: Record<string, unknown>, skip: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(card)) {
    if (k === skip || k === 'count' || k === 'vars' || k === 'back') continue;
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 400);
  }
  return out;
}

async function prepare(ctx: StageContext): Promise<Prepared> {
  const { intent } = ctx.request;
  const deckId = targetDeck(ctx.request);
  if ((intent === 'style-reference' || intent === 'art') && !deckId) throw new StageError('Której talii dotyczy prośba? Otwórz talię albo podaj jej id.');
  // Icons do not need a deck; one in context only lends its style and template icons.
  const optionalDeck = intent === 'icons' || intent === 'frame-from-description';
  const deck = deckId ? await deckContext(ctx, deckId).catch((err: unknown) => (optionalDeck ? undefined : Promise.reject(err))) : undefined;
  const lib = await ctx.library();
  const existingIcons = new Set(lib.paths('icons/').map((p) => /^icons\/([a-z][a-z0-9_-]*)\.svg$/.exec(p)?.[1]).filter((n): n is string => Boolean(n)));
  for (const name of deck?.template.icons.keys() ?? []) existingIcons.add(name);

  const input: Record<string, unknown> = {
    intent,
    request: ctx.request.prompt,
    params: ctx.request.params,
  };
  if (deck) {
    input.deck = { id: deck.deck, name: deck.def.name ?? deck.deck, lang: deck.def.lang ?? 'pl' };
    input.template = { id: deck.template.id, name: deck.template.def.name, description: deck.template.def.description };
    if (deck.style) input.styleDescription = deck.style;
  }
  if (intent === 'art') {
    const card = targetCard(ctx.request);
    if (!card) throw new StageError('Do której karty zrobić ilustrację? Otwórz kartę albo podaj jej id.');
    const ids = cardIds(deck!.doc);
    const i = ids.indexOf(card);
    if (i < 0) throw new StageError(`W talii „${deck!.deck}” nie ma karty „${card}”.`);
    if (!deck!.art) throw new StageError(`Szablon „${deck!.template.id}” nie ma pola na ilustrację (warstwy typu art).`);
    const [, , w = 1, h = 1] = deck!.art.box;
    input.card = { id: card, ...cardTexts(mergedCard(deck!.doc, i) as Record<string, unknown>, deck!.art.field) };
    input.artBox = { widthMm: w, heightMm: h, orientation: w > h * 1.15 ? 'landscape' : h > w * 1.15 ? 'portrait' : 'square' };
  }
  if (intent === 'icons') {
    input.existingIcons = [...existingIcons].sort();
    if (deckId && !deck?.style) {
      const style = await readStyle(ctx, deckId);
      if (style) input.styleDescription = style;
    }
  }
  const content = `Request (${intent}):\n${ctx.request.prompt}\n\nInput:\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;
  return { call: { system: SYSTEM, messages: [{ role: 'user', content }], images: ctx.images, schema: IMAGE_PROMPT_SCHEMA }, deck, existingIcons };
}

export interface ParsedPrompts {
  summary: string;
  style?: string;
  images: ImagePrompt[];
}

/** Checks a model answer for an intent; icon names are normalised and made unique. */
export function parseImagePrompts(data: unknown, intent: string, opts: { card?: string; existingIcons?: ReadonlySet<string> } = {}): ParsedPrompts {
  const parsed = OutputSchema.safeParse(data);
  if (!parsed.success) throw new StageError('Odpowiedź modelu ma zły format.', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  const out = parsed.data;
  const style = out.style?.trim() || undefined;
  if (intent === 'style-reference') {
    if (!style) throw new StageError('Model nie opisał stylu.');
    return { summary: out.summary.trim(), style, images: [{ name: 'reference', prompt: out.images[0]!.prompt.trim() }] };
  }
  if (intent === 'art') return { summary: out.summary.trim(), images: [{ name: opts.card ?? out.images[0]!.name, prompt: out.images[0]!.prompt.trim() }] };
  if (intent === 'frame-from-description') return { summary: out.summary.trim(), images: [{ name: 'frame', prompt: out.images[0]!.prompt.trim() }] };
  if (intent !== 'icons') throw new StageError(`Etap image-prompt nie obsługuje zadania „${intent}”.`);
  if (out.images.length > MAX_ICONS) throw new StageError(`Najwyżej ${MAX_ICONS} ikon naraz.`);
  const taken = new Set(opts.existingIcons ?? []);
  const images: ImagePrompt[] = [];
  for (const img of out.images) {
    const base = img.name
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/ł/g, 'l')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z]+|-+$/g, '')
      .slice(0, 40);
    if (!ICON_NAME_RE.test(base)) throw new StageError(`Niepoprawna nazwa ikony „${img.name}”.`);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    images.push({ name, prompt: img.prompt.trim() });
  }
  return { summary: out.summary.trim(), images };
}

/** Pictures an intent will make (plan-time estimate of the image stages). */
export function expectedImages(request: RoutedRequest): number {
  if (request.intent !== 'icons') return 1;
  const subjects = request.params.subjects ?? request.params.icons ?? request.params.names;
  if (subjects) return Math.min(MAX_ICONS, Math.max(1, subjects.split(/[,;]/).filter((s) => s.trim()).length));
  const count = Number.parseInt(request.params.count ?? '', 10);
  return Number.isFinite(count) && count > 0 ? Math.min(MAX_ICONS, count) : 3;
}

export const imagePromptStage: Stage = {
  id: 'image-prompt',

  inputs(request: RoutedRequest): string[] {
    const deck = targetDeck(request);
    const out: string[] = [];
    if (deck) out.push(deckPath(deck), styleYamlPath(deck));
    if (request.intent === 'icons') out.push(ICONS_YAML);
    return out;
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    const { call } = await prepare(ctx);
    return ctx.runtime.estimateText(ctx.step, call, 150 + expectedImages(ctx.request) * 200);
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const { call, existingIcons } = await prepare(ctx);
    ctx.progress('Model pisze opis obrazu…');
    let parsed: ParsedPrompts | undefined;
    await ctx.runtime.complete(ctx.step, call, {
      signal: ctx.signal,
      workdir: ctx.workDir,
      outputTokens: 150 + expectedImages(ctx.request) * 200,
      validate: (r) => {
        parsed = parseImagePrompts(r.data, ctx.request.intent, { card: targetCard(ctx.request), existingIcons });
      },
    });
    const state = imageState(ctx);
    state.imagePrompts = parsed!.images;
    if (parsed!.style) state.styleDescription = parsed!.style;
    const n = parsed!.images.length;
    return {
      summary: parsed!.summary || `Opis obrazu gotowy (${n}).`,
      details: parsed!.images.map((i) => `${i.name}: ${i.prompt.slice(0, 160)}${i.prompt.length > 160 ? '…' : ''}`),
    };
  },
};

/* ------------------------------------------------------------------ fake answer */

interface FakeInput {
  intent?: string;
  request?: string;
  params?: Record<string, string>;
  card?: { id?: string; name?: string };
  existingIcons?: string[];
}

/** Deterministic prompts for the fake provider. */
export function fakeImagePrompts(input: FakeInput): unknown {
  if (input.intent === 'style-reference') {
    return { summary: 'Grafika referencyjna stylu.', style: 'flat test style, two colours', images: [{ name: 'reference', prompt: `Style reference: ${input.request ?? ''}` }] };
  }
  if (input.intent === 'frame-from-description') {
    return { summary: 'Ramka karty bez tekstu.', style: null, images: [{ name: 'frame', prompt: `Empty card frame: ${input.request ?? ''}` }] };
  }
  if (input.intent === 'art') {
    const id = input.card?.id ?? 'card';
    return { summary: `Ilustracja karty ${id}.`, style: null, images: [{ name: id, prompt: `Illustration of ${input.card?.name ?? id}` }] };
  }
  const listed = input.params?.subjects ?? /:(.*)$/s.exec(input.request ?? '')?.[1] ?? '';
  const subjects = listed
    .split(/[,;]|\bi\b/)
    .map((s) => s.trim())
    .filter(Boolean);
  const names = subjects.length ? subjects : ['ikona'];
  return { summary: `Ikony: ${names.join(', ')}.`, style: null, images: names.map((name) => ({ name, prompt: `A solid black glyph of ${name}` })) };
}

registerFakeAnswer(IMAGE_PROMPT_SCHEMA_NAME, (req) => fakeImagePrompts((jsonBlocks(req.messages.at(-1)?.content ?? '')[0] ?? {}) as FakeInput));
