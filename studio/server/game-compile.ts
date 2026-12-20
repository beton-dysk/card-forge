/**
 * Card types compiled from designs (docs/studio.md, "Games and card types"). Pure functions, no
 * file access:
 *
 * - designSlots / designZones: what a design (a template) offers a card type: its slots
 *   (layers that show a card field) and its colour zones and vars;
 * - checkTypeAgainstDesign: a style's bindings name existing slots and fields of a kind the
 *   slot takes (lookWarnings: what the design ignores, e.g. a colorBy zone it does not have);
 * - autoBind: bindings proposed for a design attached without any (by slot role and field kind);
 * - compileType: the derived template `templates/<game>-<type>-<style>/template.yaml` of one
 *   style, the style's design layers with the slots rebound to the type's fields (fields
 *   without a binding stay data only);
 * - checkTypeCard: a card's values against the type's fields (Polish messages).
 *
 * Assets of the design are referenced, not copied: image sources, zone masks, local fonts and
 * the reference picture become `/templates/<design>/...` (library-root paths), so new artwork in
 * the design shows on every card at once. Only the design's own icons are copied into
 * `templates/<game>-<type>-<style>/icons/`, because the engine loads template icons from the
 * template's directory.
 */
import type { LoadedTemplate } from '../../src/loader.ts';
import { NUMBERED_ICONS } from '../../src/structured.ts';
import { srcPlaceholders, SRC_PLACEHOLDER_RE, type Box, type Layer, type LayerType, type StructuredEffect, type StructuredField } from '../../src/schema.ts';
import { amountsValue, bindingField, bindingProblem, effectsValue, isGameSet, type Binding, type GameDef, type GameField, type GameFieldKind, type GameType, type GameVariable } from '../../src/game-schema.ts';

/** Bumped when compiled output changes, so every derived template is rebuilt once. */
export const COMPILER_VERSION = 6;

/** First line of every derived template; marks it as generated (never offered as a design). */
export const GENERATED_MARK = '# card-forge: generated card type';

/** Field kinds a slot accepts, by layer type (`icon` part: the icon of a badge). */
export const SLOT_ACCEPTS: Record<LayerType | 'badge-icon', readonly GameFieldKind[]> = {
  text: ['text', 'number', 'value', 'choice'],
  richtext: ['richtext', 'text', 'number', 'value', 'amounts', 'effects'],
  badge: ['number', 'value', 'text', 'choice'],
  'badge-icon': ['icons', 'choice'],
  icon: ['icons', 'choice'],
  row: ['icons', 'amounts'],
  art: ['art', 'effects'],
  image: ['choice', 'value', 'number', 'effects'],
  effects: ['effects'],
};

export const KIND_LABELS: Record<GameFieldKind, string> = {
  text: 'tekst',
  richtext: 'tekst z formatowaniem',
  number: 'liczba',
  value: 'wartość',
  icons: 'ikony',
  art: 'ilustracja',
  choice: 'wybór',
  amounts: 'koszt / ilości',
  effects: 'lista efektów',
};

export interface DesignSlot {
  /** Slot id for `field.slot`: the layer id, `<layer>:icon` for a badge's icon. */
  slot: string;
  layer: string;
  type: LayerType;
  /** The design's own field name in this slot. */
  field: string;
  box: Box;
  /** The slot is optional in the design (`when` or `optional`). */
  optional: boolean;
  accepts: readonly GameFieldKind[];
  /** The slot's element can grow with its content (text, richtext, badge). */
  canGrow: boolean;
}

export interface DesignZone {
  /** Name for `colorBy`: the mask file name without its extension. */
  name: string;
  layer: string;
  mask: string;
  color: string;
}

/** The field a layer shows (its main field), or undefined for decoration. */
function mainField(layer: Layer): string | undefined {
  switch (layer.type) {
    case 'text':
    case 'richtext':
    case 'art':
    case 'row':
    case 'badge':
    case 'effects':
      return layer.field;
    case 'icon':
      return layer.field;
    case 'image': {
      const p = srcPlaceholders(layer.src);
      return p.length === 1 ? p[0] : undefined;
    }
  }
}

/** Every design field a layer uses (main field, badge icon field, image placeholders), not `when`. */
function layerFields(layer: Layer): string[] {
  const out: string[] = [];
  const main = mainField(layer);
  if (main !== undefined) out.push(main);
  if (layer.type === 'badge' && layer.iconField) out.push(layer.iconField);
  if (layer.type === 'image') for (const p of srcPlaceholders(layer.src)) if (!out.includes(p)) out.push(p);
  return out;
}

export function designSlots(design: Pick<LoadedTemplate, 'layers'>): DesignSlot[] {
  const out: DesignSlot[] = [];
  for (const layer of design.layers) {
    const field = mainField(layer);
    const optional = layer.optional || layer.when !== undefined;
    const canGrow = layer.type === 'text' || layer.type === 'richtext' || layer.type === 'badge';
    if (field !== undefined) out.push({ slot: layer.id, layer: layer.id, type: layer.type, field, box: layer.box, optional, accepts: SLOT_ACCEPTS[layer.type], canGrow });
    if (layer.type === 'badge' && layer.iconField) {
      out.push({ slot: `${layer.id}:icon`, layer: layer.id, type: layer.type, field: layer.iconField, box: layer.box, optional, accepts: SLOT_ACCEPTS['badge-icon'], canGrow: false });
    }
  }
  return out;
}

const stem = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};

export function designZones(design: Pick<LoadedTemplate, 'layers'>): DesignZone[] {
  const out: DesignZone[] = [];
  for (const layer of design.layers) {
    if (layer.type !== 'image') continue;
    for (const zone of layer.zones) out.push({ name: stem(zone.mask), layer: layer.id, mask: zone.mask, color: zone.color });
  }
  return out;
}

/** The CSS var name a `var(--x)` colour refers to, or undefined. */
const varOf = (color: string) => /^var\(--([A-Za-z][A-Za-z0-9_-]*)\)$/.exec(color.trim())?.[1];

export interface DesignLike {
  id: string;
  /** template.yaml as parsed YAML (what the design author wrote). */
  raw: Record<string, unknown>;
  /** The design loaded and validated by the engine. */
  loaded: Pick<LoadedTemplate, 'layers' | 'def'>;
}

/* ------------------------------------------------------------------ bindings */

/** The bindings of a type in a style (no style: the first style that has a design). */
export function styleBindings(type: Pick<GameType, 'bindings' | 'designs'>, style?: string): Record<string, Binding> {
  if (style !== undefined) return type.bindings[style] ?? {};
  const first = Object.keys(type.designs)[0];
  return first === undefined ? {} : (type.bindings[first] ?? {});
}

/** A binding as text (`nazwa`, `koszt.coin`, `koszt bez coin`, `koszt: coin, wood`). */
export function bindingLabel(binding: Binding): string {
  if (typeof binding === 'string') return binding;
  if (binding.only) return `${binding.field}: ${binding.only.join(', ')}`;
  if (binding.without) return `${binding.field} bez ${binding.without.join(', ')}`;
  return binding.field;
}

/** A binding resolved against the type and the design. */
export interface ResolvedBinding {
  slot: string;
  layer: string;
  /** The badge's icon part (`<layer>:icon`). */
  icon: boolean;
  binding: Binding;
  field: GameField;
  /** What the slot shows: the field's kind, `number` for one count, `amounts` for part of the amounts. */
  kind: GameFieldKind;
  /** The value key of one count. */
  key?: string;
}

/** The kind a binding gives its slot. */
function boundKind(field: GameField, binding: Binding): GameFieldKind {
  if (typeof binding !== 'string') return 'amounts';
  return bindingField(binding).key !== undefined ? 'number' : field.kind;
}

/**
 * Bindings of a type against a design: the ones that fit, and Polish problems for the others
 * (an unknown slot or field, a kind the slot does not take).
 */
export function resolveBindings(type: Pick<GameType, 'fields'>, slots: readonly DesignSlot[], bind: Record<string, Binding>, designId: string): { resolved: ResolvedBinding[]; problems: string[] } {
  const resolved: ResolvedBinding[] = [];
  const problems: string[] = [];
  for (const [slotId, binding] of Object.entries(bind)) {
    const slot = slots.find((s) => s.slot === slotId);
    if (!slot) {
      problems.push(`wygląd „${designId}” nie ma miejsca „${slotId}” (wiązanie do „${bindingLabel(binding)}”; miejsca: ${slots.map((s) => s.slot).join(', ') || 'brak'})`);
      continue;
    }
    const problem = bindingProblem(type.fields, binding);
    if (problem) {
      problems.push(`miejsce „${slotId}”: ${problem}`);
      continue;
    }
    const { field: fieldId, key } = bindingField(binding);
    const field = type.fields.find((f) => f.id === fieldId)!;
    const kind = boundKind(field, binding);
    if (!slot.accepts.includes(kind)) {
      const what = kind === field.kind ? `pola typu „${KIND_LABELS[kind]}”` : `pola typu „${KIND_LABELS[kind]}” (${bindingLabel(binding)})`;
      problems.push(`miejsce „${slotId}” (${slot.type}) nie przyjmie ${what} (pole „${field.id}”; przyjmuje: ${slot.accepts.map((k) => KIND_LABELS[k]).join(', ')})`);
      continue;
    }
    resolved.push({ slot: slotId, layer: slot.layer, icon: slotId.endsWith(':icon'), binding, field, kind, ...(key !== undefined ? { key } : {}) });
  }
  return { resolved, problems };
}

/**
 * Problems of a type in one style against its design, in Polish (empty: the type fits the
 * design). Only bindings can be wrong: an unbound field is data only, an unbound slot is left out.
 */
export function checkTypeAgainstDesign(type: Pick<GameType, 'fields'>, design: DesignLike, bind: Record<string, Binding>): string[] {
  return resolveBindings(type, designSlots(design.loaded), bind, design.id).problems;
}

/** Non-blocking notes about a type in one style (Polish): what the design ignores. */
export function lookWarnings(type: Pick<GameType, 'fields' | 'colorBy'>, design: DesignLike, bind: Record<string, Binding>): string[] {
  const warnings: string[] = [];
  const slots = designSlots(design.loaded);
  const layerIds = design.loaded.layers.map((l) => l.id);
  const { resolved } = resolveBindings(type, slots, bind, design.id);
  for (const r of resolved) {
    if (r.icon) continue;
    const slot = slots.find((s) => s.slot === r.slot)!;
    const f = r.field;
    if (f.grow !== undefined && f.grow !== 'none' && !slot.canGrow) warnings.push(`pole „${f.id}”: element „${slot.layer}” (${slot.type}) nie rośnie z treścią w tym wyglądzie`);
    if (f.plate !== undefined && f.plate !== 'none' && !layerIds.includes(f.plate)) warnings.push(`pole „${f.id}”: wygląd „${design.id}” nie ma warstwy „${f.plate}” (plate)`);
  }
  // A badge whose icon comes from a field needs that field too, or the badge is left out.
  for (const s of slots) {
    if (!s.slot.endsWith(':icon')) continue;
    if (resolved.some((r) => r.slot === s.layer) && !resolved.some((r) => r.slot === s.slot)) {
      warnings.push(`miejsce „${s.layer}” pokazuje wartość na ikonie z pola; bez wiązania „${s.slot}” znika z kart`);
    }
  }
  const vars = design.loaded.def.vars;
  const zones = designZones(design.loaded);
  for (const target of Object.keys(type.colorBy)) {
    if (!Object.hasOwn(vars, target) && !zones.some((z) => z.name === target)) {
      const known = [...zones.map((z) => `strefa ${z.name}`), ...Object.keys(vars).map((v) => `zmienna ${v}`)];
      warnings.push(`colorBy.${target}: wygląd „${design.id}” nie ma takiej strefy ani zmiennej (${known.join(', ') || 'brak'}); kolor nic tu nie zmienia`);
    }
  }
  return warnings;
}

const ROLES: { role: string; re: RegExp }[] = [
  { role: 'title', re: /title|name|nazwa|tytul|naglowek|header|heading/ },
  { role: 'cost', re: /cost|koszt|price|cena|oplata/ },
  { role: 'body', re: /body|rules?|effects?|efekt|opis|desc|tresc|ability|zdolnos|text|tekst/ },
  { role: 'value', re: /value|wartosc|number|numer|points?|punkt|vp|strength|sila|power|moc|level|poziom|score/ },
];

/** The role of a slot from its layer id and design field name: title, cost, body, value, art, icon. */
export function slotRole(slot: Pick<DesignSlot, 'slot' | 'layer' | 'field' | 'type'>): string | null {
  if (slot.slot.endsWith(':icon') || slot.type === 'icon') return 'icon';
  if (slot.type === 'art') return 'art';
  if (slot.type === 'effects') return 'body';
  const name = `${slot.layer} ${slot.field}`.toLowerCase();
  return ROLES.find((r) => r.re.test(name))?.role ?? null;
}

export interface AutoBinding {
  bind: Record<string, Binding>;
  /** Slots left without a field (they are left out of the cards). */
  unboundSlots: string[];
  /** Fields the style does not show (data only); colour choices (colorBy) are not listed. */
  unboundFields: string[];
}

/**
 * Proposes bindings of a type to a design's slots: a field named like the slot first, then by
 * the slot's role and the field's kind (title <- first required text, cost <- amounts,
 * body/rules <- effects or richtext, value <- number, art <- art, icon <- icons). Every
 * field is bound once, always to a slot that takes its kind.
 */
export function autoBind(type: Pick<GameType, 'fields' | 'colorBy'>, slots: readonly DesignSlot[]): AutoBinding {
  const bind: Record<string, Binding> = {};
  const used = new Set<string>();
  const take = (slot: DesignSlot, field: GameField | undefined) => {
    if (!field || used.has(field.id) || Object.hasOwn(bind, slot.slot) || !slot.accepts.includes(field.kind)) return false;
    bind[slot.slot] = field.id;
    used.add(field.id);
    return true;
  };
  const free = (f: GameField, slot: DesignSlot) => !used.has(f.id) && slot.accepts.includes(f.kind);
  // 1. A field named like the slot (its layer id or the design's own field name).
  for (const slot of slots) {
    const names = [slot.slot.replace(/:icon$/, ''), slot.field].map((n) => n.toLowerCase());
    take(slot, type.fields.find((f) => free(f, slot) && names.includes(f.id.toLowerCase())));
  }
  // 2. By role and kind.
  const first = (slot: DesignSlot, ...tests: ((f: GameField) => boolean)[]) => {
    for (const test of tests) {
      const f = type.fields.find((x) => free(x, slot) && test(x));
      if (f) return f;
    }
    return undefined;
  };
  for (const slot of slots) {
    if (Object.hasOwn(bind, slot.slot)) continue;
    switch (slotRole(slot)) {
      case 'title':
        take(slot, first(slot, (f) => f.kind === 'text' && f.required, (f) => f.kind === 'text'));
        break;
      case 'cost':
        take(slot, first(slot, (f) => f.kind === 'amounts', (f) => (f.kind === 'value' || f.kind === 'number') && /cost|koszt|cena|price/.test(f.id)));
        break;
      case 'body':
        // A picture slot takes effects only when no other slot did (below).
        if (slot.type !== 'image') take(slot, first(slot, (f) => f.kind === 'effects', (f) => f.kind === 'richtext'));
        break;
      case 'value':
        take(slot, first(slot, (f) => f.kind === 'number', (f) => f.kind === 'value'));
        break;
      case 'art':
        take(slot, first(slot, (f) => f.kind === 'art'));
        break;
      case 'icon':
        take(slot, first(slot, (f) => f.kind === 'icons'));
        break;
    }
  }
  for (const slot of slots) {
    if (slot.type === 'image' && slotRole(slot) === 'body') take(slot, first(slot, (f) => f.kind === 'effects'));
  }
  const colours = new Set(Object.values(type.colorBy));
  return {
    bind,
    unboundSlots: slots.filter((s) => !Object.hasOwn(bind, s.slot)).map((s) => s.slot),
    unboundFields: type.fields.filter((f) => !used.has(f.id) && !(f.kind === 'choice' && f.variable !== undefined && colours.has(f.variable))).map((f) => f.id),
  };
}

/* ------------------------------------------------------------------ compile */

type RawLayer = Record<string, unknown> & { box?: number[]; when?: string; follow?: { layer?: string; edges?: string[] } };

const isAbsolute = (p: string) => p.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(p);

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Default largest size of a growing box: up to the safe area of the card (never smaller than the box). */
export function defaultGrowMax(box: Box, axis: 'x' | 'y' | 'both', size: { width: number; height: number }, safe: number): number | [number, number] {
  const w = round1(Math.max(box[2], size.width - 2 * safe));
  const h = round1(Math.max(box[3], size.height - 2 * safe));
  return axis === 'x' ? w : axis === 'y' ? h : [w, h];
}

const contains = (outer: Box, inner: Box, tolerance = 0.5) =>
  outer[0] <= inner[0] + tolerance &&
  outer[1] <= inner[1] + tolerance &&
  outer[0] + outer[2] >= inner[0] + inner[2] - tolerance &&
  outer[1] + outer[3] >= inner[1] + inner[3] - tolerance;

export interface CompiledBinding {
  slot: string;
  layer: string;
  /** The slot's box in mm (the layer's box in the design). */
  box: Box;
  /** What the slot shows: the field's kind, `number` for one count, `amounts` for part of the amounts. */
  kind: GameFieldKind;
  /** The binding as written (`nazwa`, `koszt.coin`, `{field: koszt, only: [...]}`). */
  binding: Binding;
  /** The type's field it reads. */
  field: string;
  /** The card field the derived template's layer reads (a view like `koszt__coin` for a part of a field). */
  name: string;
}

export interface CompiledType {
  /** The derived template (written as YAML under the generated header). */
  template: Record<string, unknown>;
  /** Non-blocking notes in Polish (e.g. a value var the design does not declare). */
  warnings: string[];
  /** Design layers left out because no field is bound to them. */
  dropped: string[];
  /** The bindings that made it into the template, in slot order. */
  bindings: CompiledBinding[];
}

/** The design's text style for words of an effects layer: its rules text's, else its first usable. */
function textStyleOf(design: Pick<LoadedTemplate, 'layers' | 'def'>): string | undefined {
  for (const l of design.layers) if (l.type === 'richtext') return l.style;
  return Object.entries(design.def.styles).find(([name, s]) => name !== 'keyword' && s.font !== undefined && s.size !== undefined)?.[0];
}

/**
 * The derived template of a card type in one style: the design's slots bound to the type's
 * fields by `bind` (default: the style's bindings, `type.bindings[style.id]`). The caller
 * checks the bindings first (checkTypeAgainstDesign); a binding that does not fit is ignored
 * here. Fields without a binding are data only (template `structured`, kind `data`).
 */
export function compileType(gameId: string, game: GameDef, type: GameType, design: DesignLike, style?: { id: string; label: string }, bind?: Record<string, Binding>): CompiledType {
  const loaded = design.loaded;
  const raw = structuredClone(design.raw);
  const rawLayers = (Array.isArray(raw.layers) ? raw.layers : []) as RawLayer[];
  const layers = loaded.layers;
  const ids = layers.map((l) => l.id);
  const slots = designSlots(loaded);
  const binds = bind ?? styleBindings(type, style?.id);
  const warnings: string[] = lookWarnings(type, design, binds);
  const size = loaded.def.size;
  const cardArea = size.width * size.height;

  // Card field names the layers read: a field id, or a view of part of a field (`koszt__coin`).
  const fieldIds = new Set(type.fields.map((f) => f.id));
  const names = new Set<string>();
  const viewName = (base: string) => {
    let name = base;
    while (fieldIds.has(name) || names.has(name)) name = `${name}_`;
    return name;
  };
  const views: Record<string, StructuredField> = {};
  const { resolved } = resolveBindings(type, slots, binds, design.id);
  const compiledBindings: CompiledBinding[] = [];

  // Slot bindings: layer index -> what it shows (main field, badge icon).
  interface Bound {
    name: string;
    icon: boolean;
    field: GameField;
    /** Every card has a value (a part of a field may be empty, so it never is). */
    required: boolean;
  }
  const bound = new Map<number, Bound[]>();
  const rename = new Map<string, string>();
  for (const r of resolved) {
    const i = ids.indexOf(r.layer);
    const layer = layers[i]!;
    const designField = r.icon ? (layer.type === 'badge' ? layer.iconField : undefined) : mainField(layer);
    if (designField === undefined || bound.get(i)?.some((b) => b.icon === r.icon)) continue;
    let name = r.field.id;
    if (typeof r.binding !== 'string' || r.key !== undefined) {
      name = viewName(`${r.field.id}__${r.key ?? r.layer}`);
      const icons = variableIcons(game.variables[r.field.variable!]);
      views[name] =
        r.key !== undefined
          ? { kind: 'count', from: r.field.id, key: r.key }
          : { kind: 'amounts', icons, ...numberedSpec(game.variables[r.field.variable!]), from: r.field.id, ...(typeof r.binding !== 'string' && r.binding.only ? { only: r.binding.only } : {}), ...(typeof r.binding !== 'string' && r.binding.without ? { without: r.binding.without } : {}) };
    }
    names.add(name);
    bound.set(i, [...(bound.get(i) ?? []), { name, icon: r.icon, field: r.field, required: r.field.required && name === r.field.id }]);
    if (!rename.has(designField)) rename.set(designField, name);
    compiledBindings.push({ slot: r.slot, layer: r.layer, box: layer.box, kind: r.kind, binding: r.binding, field: r.field.id, name });
  }
  /** What drives a layer's visibility (its main binding). */
  const ownField = (i: number) => bound.get(i)?.find((b) => !b.icon) ?? bound.get(i)?.[0];

  // Which layers stay: a layer whose design field has no type field is left out.
  // (Every field bound to a slot is in `rename`, so "unmapped" means: no type field anywhere.)
  const drop = new Set<number>();
  layers.forEach((layer, i) => {
    if (layerFields(layer).some((f) => !rename.has(f))) drop.add(i);
    // Shown only with a design field the type does not have.
    if (layer.when !== undefined && !rename.has(layer.when)) drop.add(i);
  });

  /** Decoration layer drawn under slot `i` that contains only that slot: its plate. */
  const findPlate = (i: number): number | undefined => {
    const box = layers[i]!.box;
    let best: number | undefined;
    let bestArea = Infinity;
    for (let j = 0; j < i; j++) {
      const l = layers[j]!;
      if (layerFields(l).length || drop.has(j)) continue;
      const area = l.box[2] * l.box[3];
      if (area >= cardArea * 0.5 || !contains(l.box, box)) continue;
      const others = layers.some((o, k) => k !== i && k !== j && layerFields(o).length > 0 && !drop.has(k) && contains(l.box, o.box));
      if (others) continue;
      if (area < bestArea) {
        best = j;
        bestArea = area;
      }
    }
    return best;
  };
  const plateOf = (i: number, field: GameField | undefined): number | undefined => {
    if (field?.plate === 'none') return undefined;
    if (field?.plate !== undefined) {
      const j = ids.indexOf(field.plate);
      return j >= 0 ? j : undefined;
    }
    return findPlate(i);
  };

  // Plates of left-out slots go too ("an element may be missing").
  for (const i of [...drop]) {
    const p = findPlate(i);
    if (p !== undefined) drop.add(p);
  }
  // Followers of left-out layers go with them.
  for (let changed = true; changed; ) {
    changed = false;
    layers.forEach((l, i) => {
      if (drop.has(i) || !l.follow) return;
      const leader = ids.indexOf(l.follow.layer);
      if (leader >= 0 && drop.has(leader)) {
        drop.add(i);
        changed = true;
      }
    });
  }

  const renamed = (name: string) => rename.get(name) ?? name;

  // Rebind fields, `when`, grow and plates.
  layers.forEach((layer, i) => {
    if (drop.has(i)) return;
    const r = rawLayers[i]!;
    const bindings = bound.get(i) ?? [];
    for (const b of bindings) {
      if (b.icon) r.iconField = b.name;
      else if (layer.type !== 'image') r.field = b.name;
    }
    // Fields this layer shares with a slot elsewhere (e.g. a shadow of the title).
    if (!bindings.some((b) => !b.icon) && typeof r.field === 'string' && layer.type !== 'image') r.field = renamed(r.field);
    if (!bindings.some((b) => b.icon) && typeof r.iconField === 'string') r.iconField = renamed(r.iconField);
    // Image placeholders in one pass (the slot's binding first), so a new name is never renamed again.
    if (layer.type === 'image' && typeof r.src === 'string') {
      const from = mainField(layer);
      const own = bindings.find((x) => !x.icon)?.name;
      r.src = r.src.replace(SRC_PLACEHOLDER_RE, (m, name: string) => (own !== undefined && name === from ? `{${own}}` : rename.has(name) ? `{${rename.get(name)}}` : m));
    }
    if (typeof r.when === 'string') r.when = renamed(r.when);

    const own = ownField(i);
    if (!own) return;
    const field = own.field;
    if (own.required) {
      if (r.when === own.name) delete r.when;
      delete r.optional;
    } else if (r.when === undefined) {
      r.when = own.name;
    }
    if (field.grow !== undefined && (layer.type === 'text' || layer.type === 'richtext' || layer.type === 'badge')) {
      if (field.grow === 'none') delete r.grow;
      else {
        const old = (r.grow ?? {}) as Record<string, unknown>;
        r.grow = { ...old, axis: field.grow, max: field.max ?? defaultGrowMax(layer.box, field.grow, size, loaded.def.safe) };
      }
    }
    const growing = (layer.type === 'text' || layer.type === 'richtext' || layer.type === 'badge') && r.grow !== undefined;
    const plate = plateOf(i, field);
    if (plate === undefined || drop.has(plate)) return;
    const p = rawLayers[plate]!;
    if (growing && p.follow === undefined) {
      const axis = (r.grow as { axis?: string }).axis ?? 'x';
      const edges = axis === 'x' ? ['left', 'right'] : axis === 'y' ? ['top', 'bottom'] : ['left', 'right', 'top', 'bottom'];
      p.follow = { layer: layer.id, edges };
    }
    if (!own.required && p.when === undefined) p.when = own.name;
  });

  // Decoration that follows an optional slot hides with it.
  layers.forEach((layer, i) => {
    if (drop.has(i) || !layer.follow) return;
    const r = rawLayers[i]!;
    const leader = ids.indexOf(layer.follow.layer);
    const own = leader >= 0 ? ownField(leader) : undefined;
    if (own && !own.required && r.when === undefined && layerFields(layer).length === 0) r.when = own.name;
  });

  // A picture slot bound to an effects field becomes a layer that draws the effects.
  const effectsStyle = textStyleOf(loaded);
  layers.forEach((layer, i) => {
    if (drop.has(i) || (layer.type !== 'image' && layer.type !== 'art')) return;
    const own = bound.get(i)?.find((b) => !b.icon);
    if (own?.field.kind !== 'effects') return;
    const r = rawLayers[i]!;
    const keep = Object.fromEntries(['id', 'box', 'rotate', 'opacity', 'when', 'optional', 'follow'].filter((k) => (r as Record<string, unknown>)[k] !== undefined).map((k) => [k, (r as Record<string, unknown>)[k]]));
    rawLayers[i] = { ...keep, type: 'effects', field: own.name, ...(effectsStyle !== undefined ? { style: effectsStyle } : {}) };
  });

  // Layer ids that were implicit (`<type>-<index>`) change with the index: make them explicit.
  layers.forEach((layer, i) => {
    if (!drop.has(i) && rawLayers[i]!.id === undefined) rawLayers[i]!.id = layer.id;
  });

  // Assets stay in the design: library-root paths.
  const abs = (p: unknown) => (typeof p === 'string' && !isAbsolute(p) ? `/templates/${design.id}/${p}` : p);
  const kept = rawLayers.filter((_, i) => !drop.has(i));
  for (const r of kept) {
    if (r.type !== 'image') continue;
    r.src = abs(r.src);
    if (Array.isArray(r.zones)) for (const z of r.zones as Record<string, unknown>[]) z.mask = abs(z.mask);
  }
  if (Array.isArray(raw.fonts)) for (const f of raw.fonts as Record<string, unknown>[]) if (f.src !== undefined) f.src = abs(f.src);
  if (typeof raw.reference === 'string') raw.reference = abs(raw.reference);
  else if (raw.reference && typeof raw.reference === 'object') (raw.reference as Record<string, unknown>).src = abs((raw.reference as Record<string, unknown>).src);

  // Vars and presets: the design's own presets follow the renames; choice fields get the game's values.
  const vars: Record<string, string> = Object.fromEntries(Object.entries((raw.vars ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  const varsBy: Record<string, Record<string, Record<string, string>>> = {};
  for (const [field, presets] of Object.entries((raw.varsBy ?? {}) as Record<string, Record<string, Record<string, unknown>>>)) {
    // A field no slot shows still colours the card when the type has a field of that name.
    const target = rename.get(field) ?? (fieldIds.has(field) ? field : undefined);
    if (target === undefined) continue;
    varsBy[target] = Object.fromEntries(
      Object.entries(presets).map(([value, set]) => [value, Object.fromEntries(Object.entries(set).map(([k, v]) => [k, String(v)]))]),
    );
  }
  const undeclared = new Set<string>();
  for (const field of type.fields) {
    if (field.kind !== 'choice' || field.variable === undefined) continue;
    const variable = game.variables[field.variable];
    if (!variable) continue;
    const presets = (varsBy[field.id] ??= {});
    for (const [key, value] of Object.entries(variable.values)) {
      const set = (presets[key] ??= {});
      for (const [name, v] of Object.entries(value)) {
        if (name === 'label' || name === 'color' || name === 'icon' || name === 'display' || v === undefined) continue;
        if (Object.hasOwn(vars, name)) set[name] = String(v);
        else undeclared.add(name);
      }
    }
  }
  for (const name of undeclared) warnings.push(`wygląd „${design.id}” nie ma zmiennej CSS „${name}”; ten atrybut wartości słownika nic nie zmienia w wyglądzie (zostaje danymi gry)`);

  // colorBy: a design var, or a zone (its colour becomes a var of the same name).
  const zones = designZones(loaded);
  for (const [target, variableId] of Object.entries({ ...defaultColorBy(game, type), ...type.colorBy })) {
    const variable = game.variables[variableId];
    const field = type.fields.find((f) => f.kind === 'choice' && f.variable === variableId);
    if (!variable || !field) continue;
    let cssVar: string | undefined;
    if (Object.hasOwn(vars, target)) cssVar = target;
    else {
      const zone = zones.find((z) => z.name === target);
      if (!zone) continue;
      const li = ids.indexOf(zone.layer);
      if (drop.has(li)) continue;
      const own = varOf(zone.color);
      if (own !== undefined && Object.hasOwn(vars, own)) cssVar = own;
      else {
        cssVar = target;
        vars[cssVar] = own === undefined ? zone.color : '#888888';
        for (const z of (rawLayers[li]!.zones ?? []) as Record<string, unknown>[]) {
          if (typeof z.mask === 'string' && stem(z.mask) === target) z.color = `var(--${cssVar})`;
        }
      }
    }
    const presets = (varsBy[field.id] ??= {});
    for (const [key, value] of Object.entries(variable.values)) {
      if (value.color !== undefined) (presets[key] ??= {})[cssVar] = value.color;
    }
    // The accent's darker shade: the value's own `deep`, else derived from its colour.
    if (target === 'accent' && Object.hasOwn(vars, 'deep') && !Object.hasOwn(type.colorBy, 'deep')) {
      for (const [key, value] of Object.entries(variable.values)) {
        if (value.color !== undefined) (presets[key] ??= {}).deep = typeof value.deep === 'string' ? value.deep : darken(value.color);
      }
    }
  }

  const template: Record<string, unknown> = {
    name: `${game.name}: ${type.name}${style ? ` (${style.label})` : ''}`,
    description: `Typ karty „${type.name}” gry „${game.name}” (games/${gameId}/game.yaml)${style ? ` w stylu „${style.label}”` : ''} na wyglądzie „${design.id}”.`,
  };
  for (const key of ['size', 'bleed', 'safe', 'radius', 'heightField', 'print', 'fonts', 'styles']) if (raw[key] !== undefined) template[key] = raw[key];
  if (Object.keys(vars).length) template.vars = vars;
  if (Object.keys(varsBy).length) template.varsBy = varsBy;
  // Amounts and effects fields, views of a part of a field, choice labels, and the fields no slot shows (data).
  const structured: Record<string, StructuredField> = { ...structuredSpec(game, type), ...views };
  // A choice written on the card shows its dictionary label; the card keeps the key.
  for (const f of type.fields) {
    if (f.kind !== 'choice' || !kept.some((l) => (l.type === 'text' || l.type === 'richtext' || l.type === 'badge') && l.field === f.id)) continue;
    const values = Object.entries(game.variables[f.variable!]?.values ?? {});
    const labels = Object.fromEntries(values.flatMap(([key, v]) => (typeof v.label === 'string' && v.label !== key ? [[key, v.label]] : [])));
    if (Object.keys(labels).length) structured[f.id] = { kind: 'choice', labels };
  }
  for (const f of type.fields) if (!names.has(f.id) && !Object.hasOwn(structured, f.id) && !Object.hasOwn(varsBy, f.id)) structured[f.id] = { kind: 'data' };
  if (Object.keys(structured).length) template.structured = structured;
  template.layers = kept;
  if (raw.reference !== undefined) template.reference = raw.reference;

  const dropped = layers.filter((_, i) => drop.has(i)).map((l) => l.id);
  const keptBindings = compiledBindings.filter((b) => !drop.has(ids.indexOf(b.layer)));
  return { template, warnings, dropped, bindings: keptBindings };
}

/**
 * The implicit `colorBy.accent`: a choice dictionary with colours drives the design's accent
 * (one already used in `colorBy` first, else the type's first such field).
 */
function defaultColorBy(game: Pick<GameDef, 'variables'>, type: Pick<GameType, 'fields' | 'colorBy'>): Record<string, string> {
  const coloured = type.fields.flatMap((f) =>
    f.kind === 'choice' && f.variable !== undefined && Object.values(game.variables[f.variable]?.values ?? {}).some((v) => v.color !== undefined) ? [f.variable] : [],
  );
  const used = Object.values(type.colorBy);
  const pick = coloured.find((v) => used.includes(v)) ?? coloured[0];
  return pick === undefined ? {} : { accent: pick };
}

/** A darker shade of a `#rgb` / `#rrggbb` colour (an alpha channel is kept). */
export function darken(color: string, factor = 0.65): string {
  let hex = color.slice(1);
  if (hex.length < 6) hex = [...hex].map((c) => c + c).join('');
  const rgb = [0, 2, 4].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * factor).toString(16).padStart(2, '0'));
  return `#${rgb.join('')}${hex.slice(6)}`;
}

/* ------------------------------------------------------------------ structured fields */

const ICON_NAME_RE = /^[a-z][a-z0-9_-]*$/;

/** Value key -> icon name of a variable (its `icon`, else the key when it is a valid icon name). */
export function variableIcons(variable: GameVariable | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(variable?.values ?? {})) {
    const icon = typeof v.icon === 'string' ? v.icon : key;
    if (ICON_NAME_RE.test(icon)) out[key] = icon;
  }
  return out;
}

/** `numbered` of an amounts spec, only when a value says how to show itself (`display: number | repeat`). */
export function numberedSpec(variable: GameVariable | undefined): { numbered?: string[] } {
  if (!Object.values(variable?.values ?? {}).some((v) => v.display !== undefined)) return {};
  const icons = variableIcons(variable);
  const numbered = Object.entries(icons).filter(([key, icon]) => {
    const display = variable!.values[key]!.display;
    return display === 'number' || (display !== 'repeat' && NUMBERED_ICONS.includes(icon));
  });
  return { numbered: numbered.map(([, icon]) => icon) };
}

/** The text of an effect type: its own, else its label followed by every parameter. */
export function effectText(effect: GameDef['effects'][string]): string {
  return effect.text ?? [effect.label, ...effect.params.map((p) => `{${p.id}}`)].join(' ');
}

/** The engine's view of a game's effect types (template `structured`, kind effects). */
export function effectTypesSpec(game: Pick<GameDef, 'variables' | 'effects'>): Record<string, StructuredEffect> {
  return Object.fromEntries(
    Object.entries(game.effects).map(([id, e]) => [
      id,
      {
        label: e.label,
        text: effectText(e),
        ...(e.graphic?.trim() ? { graphic: e.graphic } : {}),
        params: Object.fromEntries(
          e.params.map((p) => [
            p.id,
            {
              kind: p.kind,
              label: p.label,
              ...(p.default !== undefined && p.default !== null ? { default: p.default } : {}),
              icons: p.variable === undefined ? {} : variableIcons(game.variables[p.variable]),
              ...(p.variable === undefined ? {} : numberedSpec(game.variables[p.variable])),
            },
          ]),
        ),
      },
    ]),
  );
}

/** The template `structured` block of a type: how its amounts and effects fields render. */
export function structuredSpec(game: Pick<GameDef, 'variables' | 'effects'>, type: Pick<GameType, 'fields'>): Record<string, StructuredField> {
  const out: Record<string, StructuredField> = {};
  let effects: Record<string, StructuredEffect> | undefined;
  for (const f of type.fields) {
    if (f.kind === 'amounts') out[f.id] = { kind: 'amounts', icons: variableIcons(game.variables[f.variable!]), ...numberedSpec(game.variables[f.variable!]) };
    else if (f.kind === 'effects') out[f.id] = { kind: 'effects', types: (effects ??= effectTypesSpec(game)) };
  }
  return out;
}

/* ------------------------------------------------------------------ cards */

/** Lowercase ASCII slug of a name (Polish letters folded): „Żółty kabel” -> zolty-kabel. May start with a digit. */
export function slug(raw: string, max = 32): string {
  return raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

/**
 * A readable id base for a new card of a type: the first text value („Nożyce” -> nozyce),
 * else the numbers and choices („kabel-5-czerwony”); always starts with a letter.
 */
export function cardIdBase(type: GameType, card: Record<string, unknown>): string {
  const text = type.fields.find((f) => (f.kind === 'text' || f.kind === 'value') && typeof card[f.id] === 'string' && slug(String(card[f.id])));
  const parts = text
    ? [slug(String(card[text.id]), 30)]
    : type.fields
        .filter((f) => (f.kind === 'number' || f.kind === 'choice') && (typeof card[f.id] === 'number' || typeof card[f.id] === 'string'))
        .slice(0, 2)
        .map((f) => slug(String(card[f.id]), 16))
        .filter(Boolean);
  const base = parts.join('-');
  if (!base) return type.id;
  return /^[a-z]/.test(base) ? base : `${type.id}-${base}`;
}

const ICON_RE = /^[a-z][a-z0-9_-]*$/;
const RESERVED = new Set(['id', 'count', 'vars', 'back', 'set']);

const isEmpty = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);

export interface TypeCardCheck {
  /** The values with numbers normalised (numeric text in number fields becomes a number). */
  card: Record<string, unknown>;
  /** Wrong values and unknown fields (Polish): the card is refused. */
  problems: string[];
  /** Required fields without a value (Polish): shown, the card is kept. */
  missing: string[];
}

/** Checks a card's values against its type. `null`/empty values mean "no value". */
export function checkTypeCard(game: GameDef, type: GameType, card: Record<string, unknown>): TypeCardCheck {
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  const missing: string[] = [];
  const fields = new Map(type.fields.map((f) => [f.id, f]));
  for (const [key, value] of Object.entries(card)) {
    if (key === 'set') {
      // The card's own set (base, expansion:<id>, draft); empty: the type's set.
      if (isEmpty(value)) continue;
      if (isGameSet(game, value)) out[key] = value;
      else problems.push(`zestaw karty: nie ma zestawu „${String(value)}” (base, draft${Object.keys(game.expansions).map((e) => `, expansion:${e}`).join('')})`);
      continue;
    }
    if (RESERVED.has(key)) {
      out[key] = value;
      continue;
    }
    const f = fields.get(key);
    if (!f) {
      problems.push(`nieznane pole „${key}” (pola typu „${type.name}”: ${type.fields.map((x) => x.id).join(', ')})`);
      continue;
    }
    if (isEmpty(value)) continue;
    const bad = (message: string) => problems.push(`${f.label} (${f.id}): ${message}`);
    switch (f.kind) {
      case 'text':
      case 'richtext':
      case 'value':
        if (typeof value !== 'string' && typeof value !== 'number') bad('musi być tekstem');
        else out[key] = value;
        break;
      case 'number': {
        const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(value) ? Number(value.replace(',', '.')) : NaN;
        if (!Number.isFinite(n)) bad('musi być liczbą');
        else if (f.range && (n < f.range[0] || n > f.range[1])) bad(`musi być od ${f.range[0]} do ${f.range[1]}`);
        else out[key] = n;
        break;
      }
      case 'choice': {
        const keys = Object.keys(game.variables[f.variable!]?.values ?? {});
        if (typeof value !== 'string' || !keys.includes(value)) bad(`wybierz jedną z wartości: ${keys.join(', ')}`);
        else out[key] = value;
        break;
      }
      case 'icons': {
        const list = Array.isArray(value) ? value : [value];
        if (list.some((v) => typeof v !== 'string' || !ICON_RE.test(v.split('|')[0]!))) bad('podaj nazwy ikon (małe litery, cyfry, _ lub -)');
        else out[key] = value;
        break;
      }
      case 'art':
        if (typeof value !== 'string') bad('podaj ścieżkę obrazu');
        else out[key] = value;
        break;
      case 'amounts': {
        const r = amountsValue(game.variables[f.variable!], value);
        r.problems.forEach(bad);
        if (r.value && Object.keys(r.value).length) out[key] = r.value;
        break;
      }
      case 'effects': {
        const r = effectsValue(game, value);
        r.problems.forEach(bad);
        for (const m of r.missing) missing.push(`${f.label} (${f.id}): ${m}`);
        if (r.value?.length) out[key] = r.value;
        break;
      }
    }
  }
  for (const f of type.fields) if (f.required && isEmpty(out[f.id])) missing.push(`${f.label} (${f.id}): brak wartości`);
  return { card: out, problems, missing };
}

/** A starting card of a type: the first value of every choice, the start of each number range, placeholder texts for required fields. */
export function sampleTypeCard(game: GameDef, type: GameType, id: string): Record<string, unknown> {
  const card: Record<string, unknown> = { id };
  for (const f of type.fields) {
    if (f.kind === 'choice') {
      const first = Object.keys(game.variables[f.variable!]?.values ?? {})[0];
      if (first !== undefined) card[f.id] = first;
    } else if (f.kind === 'number') card[f.id] = f.range?.[0] ?? 1;
    else if ((f.kind === 'text' || f.kind === 'richtext' || f.kind === 'value') && f.required) card[f.id] = f.label;
    else if (f.kind === 'amounts' && f.required) {
      const first = Object.keys(game.variables[f.variable!]?.values ?? {})[0];
      if (first !== undefined) card[f.id] = { [first]: 1 };
    } else if (f.kind === 'effects' && f.required) {
      const first = Object.keys(game.effects)[0];
      if (first !== undefined) card[f.id] = [{ type: first }];
    }
  }
  return card;
}
