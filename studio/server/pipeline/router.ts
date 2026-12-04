/**
 * Router: turns the user's request (plus where they are in the studio) into
 * `{intent, target{deck, card, template}, params, question?}`. When the request is ambiguous
 * the model returns a question instead of guessing, and the panel shows it.
 *
 * The router is configured like a stage (`router:` in the pipeline config: by default Claude
 * Code with Haiku and low effort, falling back to openai-text) and runs through the same
 * runtime (cache, budget, ledger, fallback).
 */
import { z } from 'zod';
import { jsonBlocks, registerFakeAnswer } from './providers/fake.ts';
import { INTENTS, type AssistantRequest, type CallOutcome, type Intent, type JsonSchema, type StageRuntime, type StepConfig, type Target, type TextCall } from './types.ts';

const nullableString = { type: ['string', 'null'] };

/** Strict JSON Schema (OpenAI strict mode: every key required, no extra keys). */
export const ROUTER_SCHEMA: JsonSchema = {
  name: 'router',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['intent', 'target', 'params', 'question'],
    properties: {
      intent: { type: 'string', enum: [...INTENTS] },
      target: {
        type: 'object',
        additionalProperties: false,
        required: ['deck', 'card', 'template', 'game', 'type'],
        properties: { deck: nullableString, card: nullableString, template: nullableString, game: nullableString, type: nullableString },
      },
      params: {
        type: 'array',
        description: 'Extra parameters, e.g. {"name":"count","value":"5"}.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'value'],
          properties: { name: { type: 'string' }, value: { type: 'string' } },
        },
      },
      question: { ...nullableString, description: 'A short question (in Polish) when the request is ambiguous; null otherwise.' },
    },
  },
};

const RouterAnswerSchema = z.object({
  intent: z.enum(INTENTS),
  target: z
    .object({ deck: z.string().nullish(), card: z.string().nullish(), template: z.string().nullish(), game: z.string().nullish(), type: z.string().nullish() })
    .default({}),
  params: z.array(z.object({ name: z.string(), value: z.union([z.string(), z.number(), z.boolean()]) })).default([]),
  question: z.string().nullish(),
});

export interface RouteResult {
  intent: Intent;
  target: Target;
  params: Record<string, string>;
  /** Set when the assistant needs an answer before it can plan. */
  question?: string;
}

/** A game of the studio and its card types (for the router and the deck of a type). */
export interface KnownGame {
  id: string;
  name: string;
  types: { id: string; name: string }[];
}

/** What the router may refer to. */
export interface RouterKnown {
  /** Decks of the studio workspace (the ones the assistant may change). */
  decks: string[];
  templates: string[];
  /** Games of the studio; a card type's deck is decks/<game>-<type> (it may not exist yet). */
  games?: KnownGame[];
}

export const SYSTEM_PROMPT = `You are the request router of card-forge studio, a tool for making playing cards.
Classify the user's request (usually Polish) into exactly one intent:
- edit-cards: change existing cards of a deck (texts, values, icons, fields).
- add-cards: add new cards to a deck.
- style-reference: make a style reference picture for a deck (e.g. watercolour, steampunk).
- art: make an illustration for a card.
- icons: make icons (e.g. sword, shield, coin).
- template-from-reference: build a card design ("wygląd", a template) from an attached photo or scan of a card.
- frame-from-description: design a new card frame from a description.
- game-setup: describe a game and its card types (variables such as colours, which fields each
  card type has), e.g. "gra Bomb Busters ma karty kabli 1-12 w trzech kolorach i karty
  wyposażenia z nazwą, numerem i efektem". Not for making single cards.
- unknown: none of these.

Rules:
- target.deck, target.card, target.template: ids from the context or the lists given; the
  context's deck/card/template apply unless the user names another one. Use null when unknown.
- target.game, target.type: a game id and one of its card type ids from the games list (the
  context's game/type apply unless the user names another type, e.g. "karty wyposażenia" ->
  the type named Wyposażenie). add-cards and edit-cards in a card type work on that type's cards.
- game-setup: params name (the game's name) when the user says it.
- params: what the request specifies, as name/value strings (e.g. count=5, subjects=sword,shield).
- template-from-reference and frame-from-description: params size (real card size in mm, e.g.
  "63x88"), mode ("trace": use the picture itself as the frame, private, when the user wants it
  exactly as in the picture, e.g. "jak na zdjęciu", "odrysuj"; "rebuild": redraw the frame without
  text, the default) and name (a short template name) when the user says them. For
  template-from-reference a picture must be attached; if the card size is not given, ask for it
  in the question and offer the default ("Jaki jest rozmiar karty w mm? Domyślnie 63×88."),
  unless the user already answered that question: then params size is the size they answered
  (e.g. "Odpowiedź: 65x100" -> size 65x100), or 63x88 when they accept the default.
- If the request is ambiguous (several intents fit, or the deck/card it is about is unclear and
  not in the context), set question to one short question in Polish and do not guess.
  Otherwise question is null.`;

export function routerCall(request: AssistantRequest, known: RouterKnown): TextCall {
  const context = {
    request: request.prompt,
    context: request.context,
    attachments: request.attachments,
    studioDecks: known.decks,
    templates: known.templates,
    games: known.games ?? [],
  };
  return {
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: `Request:\n${request.prompt}\n\nContext:\n\`\`\`json\n${JSON.stringify(context, null, 2)}\n\`\`\`` }],
    schema: ROUTER_SCHEMA,
  };
}

/** Intents that change a studio deck: the deck in context applies, and it must exist in the studio. */
const CARD_INTENTS: readonly Intent[] = ['edit-cards', 'add-cards', 'style-reference', 'art'];

/** Validates and normalises a router answer. Throws on a malformed answer (the fallback is tried then). */
export function parseRouterAnswer(data: unknown, request: AssistantRequest, known?: RouterKnown): RouteResult {
  const a = RouterAnswerSchema.parse(data);
  const clean = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const target: Target = {};
  // A card type (named, or the one in context) means its deck.
  const games = known?.games ?? [];
  const gameId = clean(a.target.game) ?? request.context.game;
  const game = games.find((g) => g.id === gameId);
  const namedType = clean(a.target.type);
  const typeId = namedType ?? (gameId === request.context.game ? request.context.type : undefined);
  const type = game?.types.find((t) => t.id === typeId);
  const typeDeck = CARD_INTENTS.includes(a.intent) && game && type ? `${game.id}-${type.id}` : undefined;
  const deck = typeDeck && !clean(a.target.deck) ? typeDeck : clean(a.target.deck) ?? (CARD_INTENTS.includes(a.intent) ? request.context.deck : undefined);
  const card = clean(a.target.card) ?? (deck && deck === request.context.deck ? request.context.card : undefined);
  const template = clean(a.target.template) ?? request.context.template;
  if (deck) target.deck = deck;
  if (card) target.card = card;
  if (template) target.template = template;
  if (gameId && (game || !known)) target.game = gameId;
  if (type && target.deck === `${gameId}-${type.id}`) target.type = type.id;
  const params: Record<string, string> = {};
  for (const p of a.params) if (p.name.trim()) params[p.name.trim()] = String(p.value);

  const result: RouteResult = { intent: a.intent, target, params };
  const question = clean(a.question);
  if (question) return { ...result, question };
  if (a.intent === 'unknown') {
    return { ...result, question: 'Nie jestem pewien, o co chodzi. Czy chodzi o zmianę kart, nowe karty, grafikę, ikony czy szablon?' };
  }
  if (CARD_INTENTS.includes(a.intent)) {
    if (!target.deck) return { ...result, question: 'Której talii dotyczy prośba? Otwórz talię albo podaj jej id.' };
    // A card type's deck may not exist yet: its first cards create it.
    if (known && !known.decks.includes(target.deck) && !target.type) {
      return { ...result, question: `Nie ma talii „${target.deck}” w studiu. Której talii dotyczy prośba?` };
    }
  }
  return result;
}

/** Routes a request through the runtime (cache, budget, ledger, fallback). */
export async function routeRequest(
  runtime: StageRuntime,
  step: StepConfig,
  request: AssistantRequest,
  known: RouterKnown,
  signal?: AbortSignal,
): Promise<{ route: RouteResult; call: CallOutcome }> {
  let route: RouteResult | undefined;
  const call = await runtime.complete(step, routerCall(request, known), {
    signal,
    outputTokens: 150,
    validate: (r) => {
      route = parseRouterAnswer(r.data, request, known);
    },
  });
  return { route: route ?? parseRouterAnswer(call.data, request, known), call };
}

/* ------------------------------------------------------------------ fake answer */

/** Deterministic keyword router for the fake provider (tests, CI, e2e). */
export function fakeRoute(prompt: string, context: Target, games: KnownGame[] = []): z.input<typeof RouterAnswerSchema> {
  const text = prompt.toLowerCase();
  const target = { deck: context.deck ?? null, card: context.card ?? null, template: context.template ?? null, game: context.game ?? null, type: context.type ?? null };
  // A card type named in the request („karty wyposażenia”): the first five letters of its name or id.
  const folded = fold(text);
  for (const g of games.filter((x) => !context.game || x.id === context.game)) {
    const t = g.types.find((x) => [fold(x.name), x.id].some((n) => n.length >= 3 && folded.includes(n.slice(0, 5))));
    if (t) {
      target.game = g.id;
      target.type = t.id;
      break;
    }
  }
  const count = /\d+/.exec(text)?.[0];
  const pick = (intent: Intent, params: { name: string; value: string }[] = []) => ({ intent, target, params, question: null });
  if (!text.trim() || text.includes('??')) return { intent: 'unknown', target, params: [], question: 'O co dokładnie chodzi?' };
  const game = /\bgr(?:a|ę|y)\s+(.+?)\s+(?:ma|mają|składa się|zawiera)\b/i.exec(prompt);
  if (game || /typ(?:y)? kart/.test(text)) return pick('game-setup', game ? [{ name: 'name', value: game[1]!.trim() }] : []);
  if (/\b(dodaj|add)\b|now(e|ych|a) kart/.test(text)) return pick('add-cards', count ? [{ name: 'count', value: count }] : []);
  // The last size wins: an answer („Odpowiedź: 65x100”) follows the question that offered the default.
  const size = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:mm)?\s*[x×]\s*(\d+(?:[.,]\d+)?)/g)].at(-1);
  const cardParams = [
    ...(size ? [{ name: 'size', value: `${size[1]}x${size[2]}` }] : []),
    ...(/przerys|rebuild|\bsvg\b/.test(text) ? [{ name: 'mode', value: 'rebuild' }] : /trace|odrys|jak na zdj/.test(text) ? [{ name: 'mode', value: 'trace' }] : []),
  ];
  if (/ramk|frame/.test(text)) return pick('frame-from-description', cardParams);
  if (/szablon|template|wygl[aą]d|design/.test(text)) return pick('template-from-reference', cardParams);
  if (/ikon|icon/.test(text)) return pick('icons');
  if (/styl|style/.test(text)) return pick('style-reference');
  if (/ilustrac|grafik|obraz|\bart\b/.test(text)) return pick('art');
  if (/zmień|zmien|popraw|edytuj|zamień|change|edit|fix/.test(text)) return pick('edit-cards');
  return { intent: 'unknown', target, params: [], question: 'Nie wiem, co zrobić. Czy chodzi o zmianę kart, nowe karty czy grafikę?' };
}

/** Lowercase ASCII (Polish letters folded), for the fake router's name matching. */
function fold(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ł/g, 'l');
}

registerFakeAnswer(ROUTER_SCHEMA.name, (req) => {
  const block = jsonBlocks(req.messages.at(-1)?.content ?? '')[0] as { request?: string; context?: Target; games?: KnownGame[] } | undefined;
  return fakeRoute(block?.request ?? '', block?.context ?? {}, block?.games ?? []);
});
