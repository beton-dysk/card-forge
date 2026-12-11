/**
 * Stage `deck-edit` (intents edit-cards and add-cards): the model gets the template's fields
 * (templateFields), the deck YAML and the request, and answers with
 *
 *   {summary, cards: [complete card objects], remove: [card ids]}
 *
 * A card with an existing id replaces that card's values (null removes a field, an omitted
 * field stays); a new id appends a card. The edit is applied to the job's copy of deck.yaml
 * through the yaml Document API (comments survive), then checked: every changed card against
 * CardSchema and checkCard (unknown, missing and invalid fields, unknown icons), and the
 * whole deck against DeckSchema. An answer with problems is refused (and not cached).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { checkCard, templateFields, type FieldUsage, type VarsBy } from '../../../../src/fields.ts';
import { loadTemplate, type LoadedTemplate } from '../../../../src/loader.ts';
import { CardSchema, DeckSchema, RESERVED_CARD_KEYS } from '../../../../src/schema.ts';
import { parseGame, type GameDef, type GameType } from '../../../../src/game-schema.ts';
import { checkTypeCard } from '../../game-compile.ts';
import { typeDeckYaml } from '../../games.ts';
import { addCard, cardIds, cardRaw, deleteCard, mergedCard, parseDeck, sampleCard, setCardValue, type DeckDocument } from '../../../ui/deck-doc.ts';
import { jsonBlocks, registerFakeAnswer } from '../providers/fake.ts';
import { StageError, type JsonSchema, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput, type TextCall } from '../types.ts';

export const DECK_EDIT_SCHEMA_NAME = 'deck-edit';

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export const deckPath = (deck: string) => `decks/${deck}/deck.yaml`;

/** A card type of a game, when the deck is a type's deck (decks/<game>-<type>). */
export interface DeckGameType {
  gameId: string;
  game: GameDef;
  type: GameType;
}

/** JSON type of a field for the output schema (strict: nullable, null = no value). */
function fieldSchema(name: string, usage: FieldUsage, varsBy: VarsBy, gameType?: DeckGameType): Record<string, unknown> {
  const f = gameType?.type.fields.find((x) => x.id === name);
  if (f?.kind === 'number') return { type: ['number', 'null'], description: f.range ? `${f.label}: ${f.range[0]}..${f.range[1]}` : f.label };
  const k = usage.kinds;
  if (k.has('list')) return { type: ['array', 'null'], items: { type: 'string' }, description: 'row items: icon names, or icon|value' };
  if (k.size === 1 && k.has('flag')) return { type: ['boolean', 'null'] };
  if (k.size === 1 && k.has('preset')) return { type: ['string', 'null'], enum: [...Object.keys(varsBy[name] ?? {}), null] };
  if (k.has('image')) return { type: ['string', 'null'], description: 'image path relative to the deck directory' };
  if (k.has('icon') && k.size === 1) return { type: ['string', 'null'], description: 'icon name' };
  if (k.has('markup')) return { type: ['string', 'null'], description: 'text with markup (:icon: for inline icons)' };
  return { type: ['string', 'null'] };
}

export function deckEditSchema(fields: ReadonlyMap<string, FieldUsage>, varsBy: VarsBy, gameType?: DeckGameType): JsonSchema {
  const props: Record<string, unknown> = {
    id: { type: 'string', description: 'card id: a letter, then letters, digits, _ or -' },
    count: { type: ['integer', 'null'], description: 'copies in the deck (null: keep / default 1)' },
  };
  for (const [name, usage] of fields) {
    if ((RESERVED_CARD_KEYS as readonly string[]).includes(name)) continue;
    props[name] = fieldSchema(name, usage, varsBy, gameType);
  }
  return {
    name: DECK_EDIT_SCHEMA_NAME,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'cards', 'remove'],
      properties: {
        summary: { type: 'string', description: 'one sentence in Polish for the user: what changed' },
        cards: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, required: Object.keys(props), properties: props },
        },
        remove: { type: 'array', items: { type: 'string' }, description: 'ids of cards to delete (edit-cards only)' },
      },
    },
  };
}

const OutputSchema = z.object({
  summary: z.string().default(''),
  cards: z.array(z.record(z.string(), z.unknown())),
  remove: z.array(z.string()).nullish(),
});

const SYSTEM = `You edit card decks of card-forge, a playing-card template engine.
You get the template's fields (name, kinds, required), the icons available, the deck as YAML
and the user's request. Answer with JSON only:
- cards: every card you change or add, as a complete card object: id plus every field it
  should have. null removes a field from the card. Use only the listed fields.
- For a change, keep the card's id. For a new card, use a new unique id (lowercase, letters,
  digits and -, in the deck's language, e.g. "pulapka-2").
- remove: ids of cards to delete; only when the user asks for it.
- Field kinds: text (plain), markup (text; ":name:" inserts an icon, **bold**, *italic*),
  value (short text or number), icon (an icon name from the list), list (row items: icon names
  or "icon|value"), flag (true/false), preset (one of the listed values), image (a path; leave
  null unless the user names a file), path (part of an image path, no "/").
- Write card texts in the deck's language (lang, default Polish), matching the tone, length
  and wording style of the existing cards. Texts must fit the card: keep them as short as the
  existing ones.
- summary: one short sentence in Polish describing what you did.`;

interface Prepared {
  doc: DeckDocument;
  text: string;
  template: LoadedTemplate;
  fields: Map<string, FieldUsage>;
  gameType?: DeckGameType;
  call: TextCall;
}

/** Field list for the prompt (with the card type's labels, ranges and value names when there is one). */
function describeFields(fields: ReadonlyMap<string, FieldUsage>, varsBy: VarsBy, gameType?: DeckGameType) {
  return [...fields].map(([name, u]) => {
    const f = gameType?.type.fields.find((x) => x.id === name);
    const variable = f?.variable ? gameType!.game.variables[f.variable] : undefined;
    return {
      name,
      kinds: [...u.kinds],
      required: f ? f.required : u.required,
      ...(u.kinds.has('preset') ? { values: Object.keys(varsBy[name] ?? {}) } : {}),
      ...(f ? { label: f.label, fieldKind: f.kind } : {}),
      ...(f?.range ? { range: f.range } : {}),
      ...(f?.help ? { help: f.help } : {}),
      ...(variable ? { valueLabels: Object.fromEntries(Object.entries(variable.values).map(([k, v]) => [k, v.label ?? k])) } : {}),
    };
  });
}

/** The card type whose deck this is (target game and type, deck id `<game>-<type>`), if any. */
async function deckGameType(ctx: StageContext, deck: string): Promise<DeckGameType | undefined> {
  const { game: gameId, type: typeId } = ctx.request.target;
  if (!gameId || !typeId || deck !== `${gameId}-${typeId}`) return undefined;
  const lib = await ctx.library();
  const file = `games/${gameId}/game.yaml`;
  if (!lib.has(file)) return undefined;
  const r = parseGame(parse(await lib.text(file)));
  if (!r.ok) throw new StageError(`Plik ${file} ma błędy; popraw go najpierw.`, r.problems);
  const type = r.game.types.find((t) => t.id === typeId);
  return type ? { gameId, game: r.game, type } : undefined;
}

async function prepare(ctx: StageContext): Promise<Prepared> {
  const deck = ctx.request.target.deck;
  if (!deck || !ID_RE.test(deck)) throw new StageError('Nie wiadomo, której talii dotyczy prośba.');
  const file = join(ctx.filesDir, deckPath(deck));
  const gameType = await deckGameType(ctx, deck);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    // A card type without cards yet: its first cards create the deck.
    if (!gameType) throw new StageError(`Talia „${deck}” nie istnieje w studiu.`);
    if (!Object.keys(gameType.type.designs).length) throw new StageError(`Typ „${gameType.type.name}” nie ma jeszcze wyglądu; wybierz wygląd, zanim dodasz karty.`);
    text = typeDeckYaml(gameType.gameId, gameType.game, gameType.type, []);
  }
  const doc = parseDeck(text);
  if (doc.errors.length) throw new StageError(`Plik talii „${deck}” nie jest poprawnym YAML-em; popraw go najpierw.`, doc.errors.map((e) => e.message));
  const def = (doc.toJS() ?? {}) as { template?: string; styles?: Record<string, { template?: string }>; lang?: string; defaults?: unknown };
  // With styles the cards are shared: the fields of the first style whose template exists describe them.
  const lib = await ctx.library();
  const styleTemplates = Object.values(def.styles ?? {}).flatMap((s) => (s?.template ? [s.template] : []));
  const templateId = def.template ?? styleTemplates.find((t) => lib.has(`templates/${t}/template.yaml`)) ?? styleTemplates[0];
  if (!templateId) throw new StageError(`Talia „${deck}” nie ma szablonu.`);
  let template: LoadedTemplate;
  try {
    template = await loadTemplate(lib, templateId);
  } catch (err) {
    throw new StageError(`Nie udało się wczytać szablonu „${templateId}”.`, [err instanceof Error ? err.message : String(err)]);
  }
  const varsBy = template.def.varsBy ?? {};
  const fields = templateFields(template.layers, varsBy);
  const input = {
    intent: ctx.request.intent,
    request: ctx.request.prompt,
    target: ctx.request.target,
    params: ctx.request.params,
    lang: def.lang ?? 'pl',
    ...(gameType ? { game: gameType.game.name, cardType: gameType.type.name } : {}),
    fields: describeFields(fields, varsBy, gameType),
    icons: [...template.icons.keys()].sort(),
    cardIds: cardIds(doc),
    defaults: def.defaults ?? {},
  };
  const focus = ctx.request.target.card ? `\nThe card in focus: ${ctx.request.target.card}.` : '';
  const content = [
    `Request (${ctx.request.intent}):\n${ctx.request.prompt}${focus}`,
    `Input:\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``,
    `Deck ${deckPath(deck)}:\n\`\`\`yaml\n${text}\n\`\`\``,
  ].join('\n\n');
  return {
    doc,
    text,
    template,
    fields,
    gameType,
    call: { system: SYSTEM, messages: [{ role: 'user', content }], images: ctx.images, schema: deckEditSchema(fields, varsBy, gameType) },
  };
}

export interface AppliedEdit {
  doc: DeckDocument;
  summary: string;
  /** Ids of updated and added cards. */
  changed: string[];
  added: string[];
  removed: string[];
}

/**
 * Applies a model answer to a copy of the deck and checks it. Throws StageError listing every
 * problem (unknown fields included) when the result is not a valid deck.
 */
export function applyDeckEdit(text: string, data: unknown, template: Pick<LoadedTemplate, 'layers' | 'def' | 'icons'>, gameType?: DeckGameType): AppliedEdit {
  const parsed = OutputSchema.safeParse(data);
  if (!parsed.success) throw new StageError('Odpowiedź modelu ma zły format.', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  const out = parsed.data;
  const doc = parseDeck(text);
  const varsBy = template.def.varsBy ?? {};
  const fields = templateFields(template.layers, varsBy);
  const allowed = new Set<string>([...RESERVED_CARD_KEYS, ...fields.keys()]);
  const problems: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];

  for (const id of out.remove ?? []) {
    const i = cardIds(doc).indexOf(id);
    if (i < 0) {
      problems.push(`remove: nie ma karty „${id}”`);
      continue;
    }
    try {
      deleteCard(doc, i);
      removed.push(id);
    } catch {
      problems.push('remove: talia musi mieć co najmniej jedną kartę');
    }
  }

  for (const [n, card] of out.cards.entries()) {
    const id = card.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      problems.push(`cards[${n}]: niepoprawne id ${JSON.stringify(id)}`);
      continue;
    }
    const unknown = Object.keys(card).filter((k) => !allowed.has(k));
    if (unknown.length) {
      problems.push(`${id}: nieznane pola ${unknown.map((k) => `„${k}”`).join(', ')} (szablon ich nie używa)`);
      continue;
    }
    const at = cardIds(doc).indexOf(id);
    if (at < 0) {
      const fresh: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(card)) if (v !== null && v !== undefined) fresh[k] = v;
      addCard(doc, fresh);
      added.push(id);
    } else {
      for (const [k, v] of Object.entries(card)) {
        if (k === 'id') continue;
        setCardValue(doc, at, k, v === null ? undefined : v);
      }
      if (!changed.includes(id)) changed.push(id);
    }
  }

  // Check every touched card, then the whole deck.
  const ids = cardIds(doc);
  for (const id of [...changed, ...added]) {
    const i = ids.indexOf(id);
    if (i < 0) continue;
    const raw = cardRaw(doc, i);
    const schema = CardSchema.safeParse(raw);
    if (!schema.success) for (const issue of schema.error.issues) problems.push(`${id}.${issue.path.join('.') || 'card'}: ${issue.message}`);
    if (gameType) {
      // The card type's own rules (number ranges, values of choices); numbers written as text become numbers.
      const typed = checkTypeCard(gameType.game, gameType.type, raw);
      for (const p of typed.problems) problems.push(`${id}: ${p}`);
      for (const [k, v] of Object.entries(typed.card)) if (typeof v === 'number' && typeof raw[k] === 'string') setCardValue(doc, i, k, v);
    }
    const check = checkCard(template.layers, mergedCard(doc, i), { varsBy, structured: template.def.structured });
    for (const f of check.unknownFields) problems.push(`${id}: nieznane pole „${f}”`);
    for (const f of check.missingFields) problems.push(`${id}: brak wymaganego pola „${f}”`);
    for (const f of check.invalidFields) problems.push(`${id}.${f.field}: ${f.message}`);
    for (const icon of check.iconsUsed) if (!template.icons.has(icon)) problems.push(`${id}: nieznana ikona „${icon}”`);
  }
  const deck = DeckSchema.safeParse(doc.toJS());
  if (!deck.success) for (const issue of deck.error.issues) problems.push(`${issue.path.join('.') || 'deck'}: ${issue.message}`);
  if (!changed.length && !added.length && !removed.length) problems.push('Model nie zmienił żadnej karty.');
  if (problems.length) throw new StageError('Wynik modelu nie przeszedł walidacji talii.', problems);
  return { doc, summary: out.summary.trim(), changed, added, removed };
}

export const deckEditStage: Stage = {
  id: 'deck-edit',

  inputs(request: RoutedRequest): string[] {
    return request.target.deck && ID_RE.test(request.target.deck) ? [deckPath(request.target.deck)] : [];
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    const { call } = await prepare(ctx);
    const count = Math.min(50, Math.max(1, Number.parseInt(ctx.request.params.count ?? '', 10) || 1));
    return ctx.runtime.estimateText(ctx.step, call, 250 + count * 300);
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const deck = ctx.request.target.deck!;
    const { call, template, text, gameType } = await prepare(ctx);
    const file = join(ctx.filesDir, deckPath(deck));
    const count = Math.min(50, Math.max(1, Number.parseInt(ctx.request.params.count ?? '', 10) || 1));
    ctx.progress('Model przygotowuje zmiany w talii…');
    let applied: AppliedEdit | undefined;
    await ctx.runtime.complete(ctx.step, call, {
      signal: ctx.signal,
      workdir: ctx.workDir,
      outputTokens: 250 + count * 300,
      validate: (r) => {
        applied = applyDeckEdit(text, r.data, template, gameType);
      },
    });
    const result = applied!;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, result.doc.toString());
    const ids = cardIds(result.doc);
    const previewCards = [...result.added, ...result.changed].map((id) => {
      const i = ids.indexOf(id);
      return mergedCard(result.doc, i) as Record<string, unknown>;
    });
    const parts: string[] = [];
    if (result.changed.length) parts.push(`zmienione: ${result.changed.join(', ')}`);
    if (result.added.length) parts.push(`nowe: ${result.added.join(', ')}`);
    if (result.removed.length) parts.push(`usunięte: ${result.removed.join(', ')}`);
    return {
      summary: result.summary || `Talia ${deck}: ${parts.join('; ')}.`,
      details: parts,
      previews: previewCards.length ? [{ deck, template: template.id, cards: previewCards }] : [],
    };
  },
};

/* ------------------------------------------------------------------ fake answer */

interface FakeInput {
  intent?: string;
  request?: string;
  target?: { card?: string };
  params?: { count?: string };
  fields?: { name: string; kinds: string[]; required: boolean; values?: string[]; label?: string; fieldKind?: string; range?: [number, number] }[];
  icons?: string[];
  cardIds?: string[];
}

/** Deterministic deck edit for the fake provider: adds placeholder cards or marks a card as changed. */
export function fakeDeckEdit(input: FakeInput, deckYaml: string): unknown {
  const fields = new Map<string, FieldUsage>((input.fields ?? []).map((f) => [f.name, { kinds: new Set(f.kinds) as FieldUsage['kinds'], required: f.required }]));
  const varsBy: VarsBy = Object.fromEntries((input.fields ?? []).filter((f) => f.values).map((f) => [f.name, Object.fromEntries(f.values!.map((v) => [v, {}]))]));
  const ids = new Set(input.cardIds ?? []);
  if (input.intent === 'add-cards') {
    const count = Math.min(20, Math.max(1, Number.parseInt(input.params?.count ?? '', 10) || 1));
    const cards: Record<string, unknown>[] = [];
    for (let n = 1; cards.length < count; n++) {
      const id = `nowa-${n}`;
      if (ids.has(id)) continue;
      const card = sampleCard(fields, input.icons ?? [], varsBy, id);
      if (fields.has('name')) card.name = `Nowa karta ${cards.length + 1}`;
      // A card type's fields: numbers in range, a value for every choice, texts by label.
      for (const f of input.fields ?? []) {
        if (f.fieldKind === 'number') card[f.name] = f.range ? f.range[0] + (cards.length % (f.range[1] - f.range[0] + 1)) : cards.length + 1;
        else if (f.fieldKind === 'choice' && f.values?.length) card[f.name] = f.values[cards.length % f.values.length];
        else if ((f.fieldKind === 'text' || f.fieldKind === 'richtext' || f.fieldKind === 'value') && f.label) card[f.name] = `${f.label} ${cards.length + 1}`;
      }
      if (input.fields?.some((f) => f.fieldKind)) for (const k of Object.keys(card)) if (card[k] === null || card[k] === undefined) delete card[k];
      cards.push(card);
    }
    return { summary: `Dodano ${count} ${count === 1 ? 'kartę' : 'karty'}.`, cards, remove: [] };
  }
  const doc = parseDeck(deckYaml);
  const all = cardIds(doc);
  const id = input.target?.card && all.includes(input.target.card) ? input.target.card : all[0];
  const raw = id ? cardRaw(doc, all.indexOf(id)) : {};
  const textField = fields.has('name') ? 'name' : [...fields].find(([, u]) => u.kinds.has('text') || u.kinds.has('markup'))?.[0];
  const card: Record<string, unknown> = { ...raw, id };
  if (textField) card[textField] = `${String(raw[textField] ?? '').trim()} (poprawione)`.trim();
  return { summary: `Poprawiono kartę ${id}.`, cards: [card], remove: [] };
}

registerFakeAnswer(DECK_EDIT_SCHEMA_NAME, (req) => {
  const content = req.messages.at(-1)?.content ?? '';
  const input = (jsonBlocks(content)[0] ?? {}) as FakeInput;
  const yaml = /```yaml\n([\s\S]*?)\n```/.exec(content)?.[1] ?? '';
  return fakeDeckEdit(input, yaml);
});
