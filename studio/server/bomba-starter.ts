/**
 * The Bomba starter set: the editable missions, wires, markers, print aids, mission modules and
 * dog helpers a Bomba game starts from (docs/studio.md, "Bomba starter set"). It plugs into
 * `Games` through the `starters` option (see `StarterSet`), so the generic game store holds no
 * Bomba knowledge. The component data lives in bomba-components.ts and bomba-modules.ts.
 */
import { loadDeck } from '../../src/loader.ts';
import { designRef, migrateGameRaw, parseGame, typeAssetId, type GameDef, type GameType } from '../../src/game-schema.ts';
import { addCard as appendCard, cardIds, cardRaw, parseDeck, setCardValue, type DeckDocument } from '../ui/deck-doc.ts';
import { BOMBA_COMPONENTS, BOMBA_LEGACY_SEEDS, BOMBA_PRINT_AIDS } from './bomba-components.ts';
import { gameFile, gameYaml, typeDeckFile, typeDeckYaml, typeStyles, type StarterContext, type StarterSet } from './games.ts';
import { StudioError } from './paths.ts';

/** The id of the game the starter set belongs to. */
export const BOMBA_ID = 'bomba';

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True when every card of a component deck is an unedited card of an earlier seed version. */
function isLegacySeed(componentId: string, doc: DeckDocument): boolean {
  const ids = cardIds(doc);
  if (!ids.length) return false;
  return (BOMBA_LEGACY_SEEDS[componentId] ?? []).some((seed) => ids.every((_, i) => {
    const raw = cardRaw(doc, i);
    const keys = Object.keys(raw).filter((key) => raw[key] !== undefined);
    return seed.some((card) => keys.length === Object.keys(card).length && keys.every((key) => String(raw[key]) === String(card[key])));
  }));
}

/** Installs the editable Bomba starter set, keeping any existing types and card data. */
async function install(id: string, ctx: StarterContext): Promise<void> {
  const typeId = 'missions';
    const { game, raw, text } = await ctx.readValid(id);
    const { lib } = await ctx.library();
    const sample = await loadDeck(lib, 'wire-coop-mission-sample');
    const defaultStyle = Object.keys(game.styles)[0]!;
    const diagramField = { id: 'diagram', label: 'Diagram przygotowania', kind: 'art' };
    const fields = [
      { id: 'number', label: 'Numer misji', kind: 'number', required: true, range: [1, 999] },
      { id: 'title', label: 'Tytuł', kind: 'text' },
      { id: 'story', label: 'Wprowadzenie fabularne', kind: 'text', required: true },
      { id: 'components', label: 'Potrzebne elementy', kind: 'richtext', required: true },
      { id: 'setup', label: 'Przygotowanie', kind: 'richtext', required: true },
      diagramField,
      { id: 'two_players', label: 'Zmiany dla dwóch osób', kind: 'richtext' },
      { id: 'rules', label: 'Zasady (rewers)', kind: 'richtext', required: true },
      { id: 'min_players', label: 'Silnik: minimum graczy', kind: 'number', required: true, range: [2, 5] },
      { id: 'max_players', label: 'Silnik: maksimum graczy', kind: 'number', required: true, range: [2, 5] },
      { id: 'wire_copies', label: 'Silnik: liczba kabli na wartość', kind: 'number', required: true, range: [1, 4] },
      { id: 'hazard_copies', label: 'Silnik: czerwone kable zagrożenia', kind: 'number', range: [0, 1] },
      { id: 'neutral_copies', label: 'Silnik: żółte kable neutralne', kind: 'number', range: [0, 2] },
      { id: 'failure_limit', label: 'Silnik: limit błędów', kind: 'number', required: true, range: [1, 999] },
    ];
    const migrated = migrateGameRaw(raw).raw;
    const base = isPlain(migrated) ? migrated : {};
    const types = Array.isArray(base.types) ? [...base.types] : [];
    const existing = types.find((type) => isPlain(type) && type.id === typeId);
    if (!existing) {
      types.push({
        id: typeId, name: 'Karty misji', back: 'wire-coop-mission-back', fields,
        designs: { [defaultStyle]: { design: 'wire-coop-mission-front', bind: {
          number: 'number', title: 'title', story: 'story', components: 'components', setup: 'setup', diagram: 'diagram', 'two-players': 'two_players',
        } } },
      });
    } else if (isPlain(existing) && Array.isArray(existing.fields) && isPlain(existing.designs)) {
      const bound = Object.entries(existing.designs).filter(([, value]) => designRef(value).design === 'wire-coop-mission-front');
      for (const id of ['hazard_copies', 'neutral_copies']) {
        const field = fields.find((candidate) => candidate.id === id)!;
        if (!existing.fields.some((candidate) => isPlain(candidate) && candidate.id === id)) existing.fields.push(field);
      }
      if (bound.length && !existing.fields.some((field) => isPlain(field) && field.id === diagramField.id)) {
        existing.fields.push(diagramField);
        for (const [style, value] of bound) {
          const design = designRef(value);
          existing.designs[style] = { design: design.design, bind: { ...design.bind, diagram: 'diagram' } };
        }
      }
    }
    if (!game.types.some((type) => type.id === 'wires')) types.push({
      id: 'wires', name: 'Kable numerowane',
      fields: [{ id: 'number', label: 'Numer kabla', kind: 'number', required: true, range: [1, 12] }],
      designs: { [defaultStyle]: { design: 'wire-coop-numbered-wire', bind: { number: 'number' } } },
    });
    const markerValues = Array.from({ length: 12 }, (_, index) => index + 1);
    if (!game.types.some((type) => type.id === 'markers')) types.push({
      id: 'markers', name: 'Żetony oznaczenia kabli', kind: 'tokens',
      fields: [{ id: 'number', label: 'Wartość', kind: 'number', required: true, range: [1, 12] }],
      designs: { [defaultStyle]: { design: 'wire-coop-mark-token', bind: { number: 'number' } } },
    });
    for (const component of BOMBA_PRINT_AIDS) {
      if (game.types.some((type) => type.id === component.id)) continue;
      types.push({
        id: component.id, name: component.name, kind: component.kind,
        fields: component.fields,
        designs: { [defaultStyle]: { design: component.design, bind: 'bind' in component ? component.bind : Object.fromEntries(component.fields.map(({ id: field }) => [field, field])) } },
      });
    }
    for (const component of BOMBA_COMPONENTS) {
      const present = types.find((type) => isPlain(type) && type.id === component.id);
      if (isPlain(present) && Array.isArray(present.fields) && isPlain(present.designs)) {
        const added = component.fields.filter((field) => !(present.fields as unknown[]).some((own) => isPlain(own) && own.id === field.id));
        present.fields.push(...added);
        for (const [style, value] of Object.entries(present.designs)) {
          const design = designRef(value);
          if (design.design !== component.design || !added.length) continue;
          present.designs[style] = { design: design.design, bind: { ...design.bind, ...Object.fromEntries(added.map(({ id: field }) => [field, field])) } };
        }
      }
      if (game.types.some((type) => type.id === component.id)) continue;
      types.push({
        id: component.id, name: component.name, fields: component.fields,
        ...('back' in component ? { back: component.back } : {}),
        designs: { [defaultStyle]: { design: component.design, bind: Object.fromEntries(component.fields.map(({ id: field }) => [field, field])) } },
      });
    }
    const next = { ...base, types };
    const parsed = parseGame(next);
    if (!parsed.ok) throw new StudioError(422, 'Nie da się dodać przykładowej misji.', parsed.problems);
    const problems = await ctx.checkDesigns(lib, parsed.game);
    if (problems.length) throw new StudioError(422, 'Przykładowa misja nie pasuje do wyglądu.', problems);
    const type = ctx.typeOf(parsed.game, id, typeId);
    const file = typeDeckFile(id, typeId);
    const saved = await ctx.deckDoc(id, type);
    const compatible = fields.filter((field) => 'required' in field && field.required)
      .every((field) => type.fields.some((own) => own.id === field.id && own.kind === field.kind));
    if (compatible && typeStyles(parsed.game, type).length) {
      const rows = sample.cards.map((card) => Object.fromEntries([
        ['id', card.id],
        ...type.fields.map(({ id: field }) => [field, card[field]]).filter(([, value]) => value !== undefined),
      ]));
      const doc = saved ?? parseDeck(typeDeckYaml(id, parsed.game, type, []));
      for (const row of rows) {
        const index = cardIds(doc).indexOf(String(row.id));
        if (index >= 0) {
          const previous = cardRaw(doc, index);
          for (const key of ['diagram', 'hazard_copies', 'neutral_copies'] as const) {
            if (row[key] !== undefined && previous[key] === undefined) setCardValue(doc, index, key, row[key]);
          }
          continue;
        }
        if (!cardIds(doc).some((_, i) => Number(cardRaw(doc, i).number) === row.number)) appendCard(doc, row);
      }
      for (const row of rows) {
        if (typeof row.diagram !== 'string') continue;
        const dest = `decks/${typeAssetId(id, typeId)}/${row.diagram}`;
        if (!(await ctx.workspace.has(dest))) await ctx.workspace.write(dest, await ctx.fileBytes(lib, `${sample.dir}/${row.diagram}`));
      }
      const deck = doc.toString();
      if (!saved || deck !== await ctx.workspace.readText(file)) await ctx.workspace.write(file, deck);
    }
    const wires = ctx.typeOf(parsed.game, id, 'wires');
    const wireFile = typeDeckFile(id, wires.id);
    const hasDesign = (type: GameType, design: string) =>
      Object.values(type.designs).some((value) => designRef(value).design === design);
    const wireDesign = hasDesign(wires, 'wire-coop-numbered-wire');
    if (wireDesign && !(await ctx.workspace.has(wireFile))) {
      const cards = Array.from({ length: 12 }, (_, i) => ({ id: `wire-${i + 1}`, number: i + 1, count: 4 }));
      await ctx.workspace.write(wireFile, typeDeckYaml(id, parsed.game, wires, cards));
    }
    const markers = ctx.typeOf(parsed.game, id, 'markers');
    const markerFile = typeDeckFile(id, markers.id);
    if (hasDesign(markers, 'wire-coop-mark-token') && !(await ctx.workspace.has(markerFile))) {
      await ctx.workspace.write(markerFile, typeDeckYaml(id, parsed.game, markers, markerValues.map((number) => ({
        id: `mark-${number}`, number, count: 2,
      }))));
    }
    for (const component of BOMBA_PRINT_AIDS) {
      const type = ctx.typeOf(parsed.game, id, component.id);
      if (!hasDesign(type, component.design)) continue;
      const file = typeDeckFile(id, type.id);
      if (await ctx.workspace.has(file)) continue;
      await ctx.workspace.write(file, typeDeckYaml(id, parsed.game, type, [...component.cards]));
    }
    for (const component of BOMBA_COMPONENTS) {
      const type = ctx.typeOf(parsed.game, id, component.id);
      if (!hasDesign(type, component.design)) continue;
      const file = typeDeckFile(id, type.id);
      if (await ctx.workspace.has(file) && !isLegacySeed(component.id, parseDeck(await ctx.workspace.readText(file)))) continue;
      for (const card of component.cards) {
        const asset = `decks/${typeAssetId(id, type.id)}/${card.art}`;
        if (!(await ctx.workspace.has(asset))) {
          await ctx.workspace.write(asset, await ctx.fileBytes(lib, `decks/wire-coop-component-art/${card.art}`));
        }
      }
      await ctx.workspace.write(file, typeDeckYaml(id, parsed.game, type, [...component.cards]));
    }
    await ctx.workspace.write(gameFile(id), gameYaml(next, text));
}

export const BOMBA_STARTER: StarterSet = {
  /** Whether `install` would add or refresh anything in the Bomba game. */
  async pending(game: GameDef, ctx: StarterContext): Promise<boolean> {
    const id = BOMBA_ID;
    try {
      const wanted = ['wires', 'markers', ...BOMBA_PRINT_AIDS.map((c) => c.id), ...BOMBA_COMPONENTS.map((c) => c.id)];
      if (wanted.some((type) => !game.types.some((own) => own.id === type))) return true;
      const missions = game.types.find((type) => type.id === 'missions');
      if (!missions) return true;
      if (!['diagram', 'hazard_copies', 'neutral_copies'].every((field) => missions.fields.some((own) => own.id === field))) return true;
      for (const component of BOMBA_COMPONENTS) {
        const type = game.types.find((own) => own.id === component.id)!;
        if (component.fields.some((field) => !type.fields.some((own) => own.id === field.id))) return true;
        const doc = await ctx.deckDoc(id, type);
        if (doc && isLegacySeed(component.id, doc)) return true;
      }
      const { lib } = await ctx.library();
      const sample = await loadDeck(lib, 'wire-coop-mission-sample');
      const doc = await ctx.deckDoc(id, missions);
      const numbers = new Set(doc ? cardIds(doc).map((_, i) => Number(cardRaw(doc, i).number)) : []);
      return sample.cards.some((card) => !numbers.has(Number(card.number)));
    } catch {
      return false;
    }
  },
  install,
};
