/**
 * Stage `game-setup` (intent game-setup): one model call drafts games/<id>/game.yaml from a
 * description such as „gra Bomb Busters ma karty kabli 1-12 w trzech kolorach i karty
 * wyposażenia z nazwą, numerem i efektem”: the game's variables (e.g. kolor with its values
 * and colours) and its card types with their fields.
 *
 * The model answers with a strict schema (lists instead of maps); the stage turns that into
 * game.yaml, validates it (GameSchema) and checks every design it picked against the library.
 * A type whose design does not fit keeps its fields without a design (a warning says so): the
 * user picks the design and the slots in the type wizard. Nothing is written to the workspace
 * until „Zachowaj”; then the studio compiles the types that have a design.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Library } from '../../../../src/library.ts';
import { loadTemplate } from '../../../../src/loader.ts';
import { GAME_FIELD_KINDS, migrateGameRaw, parseGame, type GameDef } from '../../../../src/schema.ts';
import { checkTypeAgainstDesign, designSlots, designZones, GENERATED_MARK, slug, styleBindings } from '../../game-compile.ts';
import { gameFile, gameYaml } from '../../games.ts';
import { jsonBlocks, registerFakeAnswer } from '../providers/fake.ts';
import { StageError, type JsonSchema, type RoutedRequest, type Stage, type StageContext, type StageEstimate, type StageOutput, type TextCall } from '../types.ts';

export const GAME_SETUP_SCHEMA_NAME = 'game-setup';

const nullable = (type: string, extra: Record<string, unknown> = {}) => ({ type: [type, 'null'], ...extra });
const ID_PATTERN = '^[a-z][a-z0-9_-]*$';

/** Strict JSON Schema (OpenAI strict mode: every key required, no extra keys; maps as lists). */
export const GAME_SETUP_SCHEMA: JsonSchema = {
  name: GAME_SETUP_SCHEMA_NAME,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'game'],
    properties: {
      summary: { type: 'string', description: 'one sentence in Polish for the user: what the draft contains' },
      game: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'description', 'private', 'variables', 'types'],
        properties: {
          id: { type: 'string', description: 'lowercase ASCII id of the game (a-z, digits, -), e.g. bomb-busters' },
          name: { type: 'string', description: 'the game name as the user writes it' },
          description: nullable('string'),
          private: { type: 'boolean', description: 'true for an existing published game of someone else (third-party cards stay private)' },
          variables: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label', 'values'],
              properties: {
                id: { type: 'string', description: 'lowercase ASCII id, e.g. kolor' },
                label: { type: 'string', description: 'Polish label, e.g. Kolor' },
                values: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['key', 'label', 'color'],
                    properties: {
                      key: { type: 'string', description: 'lowercase ASCII key without Polish letters, e.g. zolty' },
                      label: { type: 'string', description: 'Polish label, e.g. Żółty' },
                      color: nullable('string', { description: '#rrggbb when the value is a colour, else null' }),
                    },
                  },
                },
              },
            },
          },
          types: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name', 'design', 'fields', 'colorBy'],
              properties: {
                id: { type: 'string', description: 'lowercase ASCII id of the card type (singular), e.g. kabel' },
                name: { type: 'string', description: 'Polish name (singular), e.g. Kabel' },
                design: nullable('string', { description: 'id of a listed design that fits, or null' }),
                fields: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['id', 'label', 'kind', 'variable', 'slot', 'required', 'grow', 'range', 'help'],
                    properties: {
                      id: { type: 'string', description: 'ASCII field id, e.g. numer, nazwa, efekt, kolor' },
                      label: { type: 'string', description: 'Polish label, e.g. Numer' },
                      kind: { type: 'string', enum: [...GAME_FIELD_KINDS] },
                      variable: nullable('string', { description: 'for kind choice: the variable id' }),
                      slot: nullable('string', { description: 'a slot of the chosen design that fits the field, else null' }),
                      required: { type: 'boolean' },
                      grow: nullable('string', { enum: ['x', 'y', 'both', 'none', null], description: 'x for names on a plate, y for rules text; null: as designed' }),
                      range: {
                        type: ['object', 'null'],
                        additionalProperties: false,
                        required: ['min', 'max'],
                        properties: { min: { type: 'number' }, max: { type: 'number' } },
                      },
                      help: nullable('string'),
                    },
                  },
                },
                colorBy: {
                  type: 'array',
                  description: 'zone or var of the chosen design -> variable whose colour paints it',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['target', 'variable'],
                    properties: { target: { type: 'string' }, variable: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

const AnswerSchema = z.object({
  summary: z.string().default(''),
  game: z.object({
    id: z.string().nullish(),
    name: z.string(),
    description: z.string().nullish(),
    private: z.boolean().nullish(),
    variables: z.array(z.object({ id: z.string(), label: z.string().nullish(), values: z.array(z.object({ key: z.string(), label: z.string().nullish(), color: z.string().nullish() })) })).default([]),
    types: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          design: z.string().nullish(),
          fields: z.array(
            z.object({
              id: z.string(),
              label: z.string(),
              kind: z.string(),
              variable: z.string().nullish(),
              slot: z.string().nullish(),
              required: z.boolean().nullish(),
              grow: z.string().nullish(),
              range: z.object({ min: z.number(), max: z.number() }).nullish(),
              help: z.string().nullish(),
            }),
          ),
          colorBy: z.array(z.object({ target: z.string(), variable: z.string() })).nullish(),
        }),
      )
      .default([]),
  }),
});
type Answer = z.output<typeof AnswerSchema>;

const SYSTEM = `You set up games in card-forge studio, a tool for designing playing cards.
The user (usually Polish) describes a game: its card types and what is printed on them.
Answer with JSON only: the game definition.
- variables: values shared by cards that change their look or data, e.g. a colour
  (kolor: niebieski #1e5bb8, zolty #e6b800, czerwony #c62828) or a suit. Value keys are
  lowercase ASCII without Polish letters; labels are Polish with diacritics.
- types: one per kind of card (singular names, e.g. Kabel, Wyposażenie). Every card of a type
  has the same fields:
  text (a name or short text), richtext (rules or effect text, may use :icon: and **bold**),
  number (a number; set range when the user gives one, e.g. 1-12), value (a short value or
  cost), icons (icon names), art (an illustration), choice (one value of a variable; set
  variable). A field is required when every card has it.
- design: only when one of the listed designs clearly fits the type; then map each field to a
  slot of that design whose kind accepts it (slots list the field kinds they accept), and
  colorBy a zone or var of the design to the colour variable. Otherwise design null, slots
  null and colorBy empty: the user picks a design later.
- grow: x for names on a plate (a longer name widens it), y for effect or rules text; null
  when the design decides.
- private: true when the game is an existing published game by someone else.
- When an existing game is given, change only what the request asks and keep the rest.
- summary: one short Polish sentence about the draft.`;

interface DesignSummary {
  id: string;
  name?: string;
  slots: { slot: string; type: string; accepts: readonly string[] }[];
  zones: string[];
  vars: string[];
}

/** Designs the model may pick (workspace and committed templates that are not derived), at most 30. */
async function designSummaries(lib: Library): Promise<DesignSummary[]> {
  const out: DesignSummary[] = [];
  for (const id of lib.templateIds()) {
    if (out.length >= 30) break;
    try {
      if ((await lib.text(`templates/${id}/template.yaml`)).startsWith(GENERATED_MARK)) continue;
      const t = await loadTemplate(lib, id);
      out.push({
        id,
        name: t.def.name,
        slots: designSlots(t).map((s) => ({ slot: s.slot, type: s.type, accepts: s.accepts })),
        zones: designZones(t).map((z) => z.name),
        vars: Object.keys(t.def.vars),
      });
    } catch {
      // Broken templates are not offered.
    }
  }
  return out;
}

interface Prepared {
  call: TextCall;
  existing: { id: string; text: string } | null;
  lib: Library;
}

async function prepare(ctx: StageContext): Promise<Prepared> {
  const lib = await ctx.library();
  const target = ctx.request.target.game;
  let existing: Prepared['existing'] = null;
  if (target) {
    try {
      existing = { id: target, text: await readFile(join(ctx.filesDir, gameFile(target)), 'utf8') };
    } catch {
      existing = null;
    }
  }
  const input = {
    request: ctx.request.prompt,
    params: ctx.request.params,
    designs: await designSummaries(lib),
    existingGames: lib.gameIds(),
  };
  const content = [
    `Request:\n${ctx.request.prompt}`,
    `Input:\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``,
    ...(existing ? [`Existing game ${gameFile(existing.id)}:\n\`\`\`yaml\n${existing.text}\n\`\`\``] : []),
  ].join('\n\n');
  return { call: { system: SYSTEM, messages: [{ role: 'user', content }], schema: GAME_SETUP_SCHEMA }, existing, lib };
}

const nonEmpty = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The model's answer as a game.yaml object (maps restored, nulls dropped). */
export function answerToGame(a: Answer['game']): Record<string, unknown> {
  const variables: Record<string, unknown> = {};
  for (const v of a.variables) {
    const values: Record<string, unknown> = {};
    for (const x of v.values) values[x.key] = { ...(nonEmpty(x.label) ? { label: x.label!.trim() } : {}), ...(nonEmpty(x.color) ? { color: x.color!.trim() } : {}) };
    variables[v.id] = { ...(nonEmpty(v.label) ? { label: v.label!.trim() } : {}), values };
  }
  const types = a.types.map((t) => {
    const out: Record<string, unknown> = { id: t.id, name: t.name };
    if (nonEmpty(t.design)) out.design = t.design!.trim();
    out.fields = t.fields.map((f) => {
      const field: Record<string, unknown> = { id: f.id, label: f.label, kind: f.kind };
      if (nonEmpty(f.variable)) field.variable = f.variable!.trim();
      if (nonEmpty(f.slot)) field.slot = f.slot!.trim();
      if (f.required) field.required = true;
      if (nonEmpty(f.grow)) field.grow = f.grow;
      if (f.range) field.range = [f.range.min, f.range.max];
      if (nonEmpty(f.help)) field.help = f.help!.trim();
      return field;
    });
    if (t.colorBy?.length) out.colorBy = Object.fromEntries(t.colorBy.map((c) => [c.target, c.variable]));
    return out;
  });
  return {
    name: a.name.trim(),
    ...(nonEmpty(a.description) ? { description: a.description!.trim() } : {}),
    ...(a.private ? { private: true } : {}),
    variables,
    types,
  };
}

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A drafted game in the current game.yaml format: the existing game's styles (or the default
 * style), each type's design in the default style, and the designs an existing type has in
 * other styles kept.
 */
export function withGameStyles(value: Record<string, unknown>, existingText?: string): Record<string, unknown> {
  let prev: Record<string, unknown> | null = null;
  try {
    const raw = existingText ? migrateGameRaw(parse(existingText)).raw : null;
    prev = isPlain(raw) ? raw : null;
  } catch {
    prev = null;
  }
  const styles = prev && isPlain(prev.styles) && Object.keys(prev.styles).length ? prev.styles : undefined;
  const ordered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'variables' && styles) ordered.styles = styles;
    ordered[k] = v;
  }
  const out = migrateGameRaw(ordered).raw as Record<string, unknown>;
  const prevTypes = Array.isArray(prev?.types) ? prev.types.filter(isPlain) : [];
  if (Array.isArray(out.types)) {
    out.types = out.types.map((t: unknown) => {
      const old = isPlain(t) ? prevTypes.find((x) => x.id === t.id) : undefined;
      if (!isPlain(t) || !old || !isPlain(old.designs)) return t;
      return { ...t, designs: { ...old.designs, ...(isPlain(t.designs) ? t.designs : {}) } };
    });
  }
  return out;
}

export interface DraftedGame {
  id: string;
  value: Record<string, unknown>;
  game: GameDef;
  summary: string;
  warnings: string[];
}

/**
 * Validates an answer: the schema, then each type's design (a design that does not fit is
 * dropped with its slots and colorBy, so the draft stays usable). Throws StageError.
 */
export async function draftGame(data: unknown, lib: Library, opts: { existingId?: string; takenIds: string[] }): Promise<DraftedGame> {
  const parsed = AnswerSchema.safeParse(data);
  if (!parsed.success) throw new StageError('Odpowiedź modelu ma zły format.', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  const value = answerToGame(parsed.data.game);
  const warnings: string[] = [];
  const types = value.types as Record<string, unknown>[];
  for (const t of types) {
    if (typeof t.design !== 'string') continue;
    const drop = (why: string) => {
      warnings.push(`Typ „${String(t.name)}”: ${why}; wybierz wygląd i miejsca pól w kreatorze typu.`);
      delete t.design;
      for (const f of t.fields as Record<string, unknown>[]) delete f.slot;
      delete t.colorBy;
    };
    const file = `templates/${t.design}/template.yaml`;
    if (!lib.has(file) || (await lib.text(file)).startsWith(GENERATED_MARK)) {
      drop(`nie ma wyglądu „${t.design}”`);
      continue;
    }
    const r = parseGame({ ...value, types: [t] });
    if (!r.ok) continue; // reported below for the whole game
    try {
      const design = await loadTemplate(lib, t.design);
      const type = r.game.types[0]!;
      const problems = checkTypeAgainstDesign(type, { id: design.id, raw: parse(await lib.text(file)) as Record<string, unknown>, loaded: design }, styleBindings(type));
      if (problems.length) drop(`wygląd „${t.design}” nie pasuje (${problems.join('; ')})`);
    } catch {
      drop(`wygląd „${t.design}” ma błędy`);
    }
  }
  const r = parseGame(value);
  if (!r.ok) throw new StageError('Szkic gry nie przeszedł walidacji.', r.problems);
  let id = opts.existingId;
  if (!id) {
    const base = slug(nonEmpty(parsed.data.game.id ?? undefined) ?? r.game.name, 40).replace(/^[^a-z]+/, '') || 'gra';
    id = base;
    for (let n = 2; opts.takenIds.includes(id); n++) id = `${base}-${n}`;
  }
  return { id, value, game: r.game, summary: parsed.data.summary.trim(), warnings };
}

export const gameSetupStage: Stage = {
  id: 'game-setup',

  inputs(request: RoutedRequest): string[] {
    return request.target.game ? [gameFile(request.target.game)] : [];
  },

  async estimate(ctx: StageContext): Promise<StageEstimate> {
    const { call } = await prepare(ctx);
    return ctx.runtime.estimateText(ctx.step, call, 1500);
  },

  async run(ctx: StageContext): Promise<StageOutput> {
    const { call, existing, lib } = await prepare(ctx);
    ctx.progress('Model szkicuje grę i typy kart…');
    const answer = await ctx.runtime.complete(ctx.step, call, {
      signal: ctx.signal,
      workdir: ctx.workDir,
      outputTokens: 1500,
      validate: (r) => {
        // Checked again below with the library (designs); here only the shape, synchronously.
        const parsed = AnswerSchema.safeParse(r.data);
        if (!parsed.success) throw new StageError('Odpowiedź modelu ma zły format.');
        const g = parseGame(answerToGame(parsed.data.game));
        if (!g.ok) throw new StageError('Szkic gry nie przeszedł walidacji.', g.problems);
      },
    });
    const d = await draftGame(answer.data, lib, { existingId: existing?.id, takenIds: lib.gameIds() });
    const file = join(ctx.filesDir, gameFile(d.id));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, gameYaml(withGameStyles(d.value, existing?.text), existing?.text));
    const types = d.game.types.map((t) => `${t.name} (${t.fields.map((f) => f.label).join(', ')})`);
    const variables = Object.entries(d.game.variables).map(([id, v]) => `${v.label ?? id}: ${Object.entries(v.values).map(([k, x]) => x.label ?? k).join(', ')}`);
    return {
      summary: d.summary || `Szkic gry „${d.game.name}”: ${d.game.types.length} ${d.game.types.length === 1 ? 'typ' : 'typy'} kart.`,
      details: [`games/${d.id}/game.yaml`, ...types.map((t) => `typ: ${t}`), ...variables.map((v) => `zmienna ${v}`)],
      warnings: d.warnings,
    };
  },
};

/* ------------------------------------------------------------------ fake answer */

const COLOURS: Record<string, [string, string]> = {
  niebieski: ['Niebieski', '#1e5bb8'],
  zolty: ['Żółty', '#e6b800'],
  czerwony: ['Czerwony', '#c62828'],
  zielony: ['Zielony', '#2e7d32'],
};

const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ł/g, 'l');

/** Deterministic draft for the fake provider: types from „karty X …”, fields from keywords. */
export function fakeGameSetup(request: string, params: Record<string, string> = {}): unknown {
  const text = fold(request);
  const name = params.name ?? /\bgr[aey]\s+(.+?)\s+(?:ma|maja|sklada sie|zawiera)\b/i.exec(request)?.[1]?.trim() ?? 'Nowa gra';
  const colours = /kolor|niebiesk|czerwon|zolt/.test(text);
  const variables = colours
    ? [{ id: 'kolor', label: 'Kolor', values: ['niebieski', 'zolty', 'czerwony'].map((key) => ({ key, label: COLOURS[key]![0], color: COLOURS[key]![1] })) }]
    : [];
  const types: Answer['game']['types'] = [];
  for (const m of text.matchAll(/kart(?:y|e|a)?\s+([a-z]+)(.*?)(?=\s+i\s+kart|,\s*kart|$)/g)) {
    const word = m[1]!;
    const rest = m[2] ?? '';
    const fields: Answer['game']['types'][number]['fields'] = [];
    const field = (id: string, label: string, kind: string, extra: Partial<(typeof fields)[number]> = {}) =>
      fields.push({ id, label, kind, variable: null, slot: null, required: true, grow: null, range: null, help: null, ...extra });
    if (/nazw/.test(rest)) field('nazwa', 'Nazwa', 'text', { grow: 'x' });
    const range = /(\d+)\s*-\s*(\d+)/.exec(rest);
    if (range || /numer/.test(rest)) field('numer', 'Numer', 'number', range ? { range: { min: Number(range[1]), max: Number(range[2]) } } : {});
    if (colours && /kolor/.test(rest)) field('kolor', 'Kolor', 'choice', { variable: 'kolor' });
    if (/efekt|opis|zdolnos/.test(rest)) field('efekt', 'Efekt', 'richtext', { grow: 'y', required: false });
    if (!fields.length) field('nazwa', 'Nazwa', 'text');
    const label = word.charAt(0).toUpperCase() + word.slice(1);
    types.push({ id: word, name: label, design: null, fields, colorBy: [] });
  }
  return {
    summary: `Szkic gry „${name}” z ${types.length} ${types.length === 1 ? 'typem' : 'typami'} kart.`,
    game: { id: null, name, description: null, private: false, variables, types },
  };
}

registerFakeAnswer(GAME_SETUP_SCHEMA_NAME, (req) => {
  const content = req.messages.at(-1)?.content ?? '';
  const input = (jsonBlocks(content)[0] ?? {}) as { request?: string; params?: Record<string, string> };
  return fakeGameSetup(input.request ?? '', input.params ?? {});
});
