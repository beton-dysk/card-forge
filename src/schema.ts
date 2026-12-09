/**
 * zod schemas for templates (templates/<id>/template.yaml), decks (decks/<id>/deck.yaml),
 * icon metrics (icons.yaml) and the shared font registry (fonts/fonts.yaml).
 * Geometry is in millimetres, font sizes in points. See docs/design.md.
 */
import { z } from 'zod';

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ICON_RE = /^[a-z][a-z0-9_-]*$/;

/**
 * Card keys with a fixed meaning; templates cannot use them as data fields. `set` is the
 * studio's set of a card (base game, an expansion or the workshop); the engine ignores it.
 */
export const RESERVED_CARD_KEYS = ['id', 'count', 'vars', 'back', 'set'] as const;

const fieldName = z
  .string()
  .regex(FIELD_RE, 'must be a field name (letters, digits, _ or -, not starting with a digit)')
  .refine((s) => !(RESERVED_CARD_KEYS as readonly string[]).includes(s), {
    message: `is reserved (${RESERVED_CARD_KEYS.join(', ')})`,
  });
const iconName = z.string().regex(ICON_RE, 'must be an icon name (lowercase letters, digits, _ or -)');
const positive = z.number().positive();

/** [x, y, w, h] in mm relative to the trim top-left; may reach into the bleed. */
export const BoxSchema = z.tuple([z.number(), z.number(), positive, positive], {
  error: 'must be [x, y, width, height] in mm',
});

export const FitModeSchema = z.enum(['cover', 'contain', 'fill']);
export const AlignSchema = z.enum(['left', 'center', 'right', 'justify']);
export const VAlignSchema = z.enum(['top', 'middle', 'bottom']);

export const TextStyleSchema = z.strictObject({
  /** Font family name, declared in `fonts`. */
  font: z.string().min(1).optional(),
  weight: z.number().int().min(100).max(900).optional(),
  /** Font size in pt. */
  size: positive.optional(),
  /** Unitless multiple of the font size. */
  lineHeight: positive.optional(),
  color: z.string().optional(),
  align: AlignSchema.optional(),
  /** In em. */
  letterSpacing: z.number().optional(),
  transform: z.enum(['none', 'uppercase', 'lowercase', 'capitalize']).optional(),
  italic: z.boolean().optional(),
  /** Space between rich text paragraphs, in em. */
  paragraphSpacing: z.number().min(0).optional(),
});

export const FontSpecSchema = z.strictObject({
  family: z.string().min(1),
  /** woff2 file relative to the template directory, or `/fonts/...` from the library root. Omit to use fonts/fonts.yaml. */
  src: z.string().optional(),
  weight: z.number().int().min(100).max(900).default(400),
  style: z.enum(['normal', 'italic']).default('normal'),
});

export const EDGES = ['left', 'right', 'top', 'bottom'] as const;
export type Edge = (typeof EDGES)[number];

/**
 * Stretches or moves a layer with another layer's grown box. Stretch (default): each listed
 * edge keeps its distance to the same edge of the leader (`pad` in mm replaces the designed
 * distance). `move: true`: the layer keeps its size and moves as far as the listed leader
 * edges moved (both edges of an axis: as far as the leader's centre).
 */
export const FollowSchema = z
  .strictObject({
    /** Id of the layer to follow (also `<type>-<index>` for layers without an id). */
    layer: z.string().min(1),
    edges: z
      .array(z.enum(EDGES, { error: `must be one of ${EDGES.join(', ')}` }))
      .min(1, 'needs at least one edge')
      .refine((e) => new Set(e).size === e.length, 'edges must not repeat')
      .default([...EDGES]),
    /** Distance in mm between each listed edge and the leader's edge, outwards (default: as designed). */
    pad: z.number().optional(),
    move: z.boolean().default(false),
  })
  .refine((f) => !(f.move && f.pad !== undefined), { message: '`pad` only applies when stretching (not with `move`)', path: ['pad'] });

const layerBase = {
  id: z.string().regex(ID_RE, 'must start with a letter (letters, digits, _ or -)').optional(),
  box: BoxSchema,
  /** Degrees, clockwise. */
  rotate: z.number().default(0),
  opacity: z.number().min(0).max(1).default(1),
  /** The layer is drawn only when this card field is truthy (non-empty). */
  when: fieldName.optional(),
  /** The layer's field may be missing without being reported. */
  optional: z.boolean().default(false),
  /** Stretch or move with another layer's (grown) box. */
  follow: FollowSchema.optional(),
};

export const GrowAnchorSchema = z.enum(['start', 'center', 'end']);
export type GrowAnchor = z.output<typeof GrowAnchorSchema>;

/**
 * A box that grows with its content (text, rich text, badge value): the designed box is the
 * minimum, `max` the largest size in mm, `anchor` the side that stays put (per axis).
 */
export const GrowSchema = z.strictObject({
  axis: z.enum(['x', 'y', 'both']).default('x'),
  /** Largest size in mm: a number (the growing axis, or both) or [width, height]. */
  max: z.union([positive, z.tuple([positive, positive])], { error: 'must be a size in mm or [width, height]' }),
  /** start, center or end, or [x, y] (default: from the text align/valign; badges: center). */
  anchor: z.union([GrowAnchorSchema, z.tuple([GrowAnchorSchema, GrowAnchorSchema])]).optional(),
});
export type Grow = z.output<typeof GrowSchema>;

const TextFitSchema = z.strictObject({
  mode: z.enum(['shrink', 'none']).default('shrink'),
  /** Smallest font size in pt (default: 60% of the style size). */
  min: positive.optional(),
});

const textLike = {
  field: fieldName,
  style: z.string().min(1),
  align: AlignSchema.optional(),
  valign: VAlignSchema.default('top'),
  fit: TextFitSchema.default({ mode: 'shrink' }),
  maxLines: z.number().int().positive().optional(),
  grow: GrowSchema.optional(),
};

/** `{field}` placeholders in an image layer `src`, replaced with card values. */
export const SRC_PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/** Field names used as `{field}` placeholders in an image `src`, in order, without duplicates. */
export function srcPlaceholders(src: string): string[] {
  return [...new Set([...src.matchAll(SRC_PLACEHOLDER_RE)].map((m) => m[1]!))];
}

/** CSS colour (or var(--x)) painted where a zone mask is opaque (alpha) or white (luminance). */
export const ZoneSchema = z.strictObject({
  /** Mask image (png or svg), relative to the template directory. */
  mask: z.string().min(1),
  color: z.string().min(1),
  /** How the colour mixes with the image: color keeps its shading (default), multiply darkens, normal paints over. */
  blend: z.enum(['color', 'multiply', 'normal']).default('color'),
  /** Which part of the mask counts: its alpha (default) or its luminance (black/white masks). */
  maskMode: z.enum(['alpha', 'luminance']).default('alpha'),
  opacity: z.number().min(0).max(1).default(1),
});
export type Zone = z.output<typeof ZoneSchema>;

export const ImageLayerSchema = z.strictObject({
  ...layerBase,
  type: z.literal('image'),
  /** Relative to the template directory; `{field}` placeholders are replaced with card values. */
  src: z
    .string()
    .min(1)
    .refine((s) => srcPlaceholders(s).every((f) => !(RESERVED_CARD_KEYS as readonly string[]).includes(f)), {
      message: `placeholders cannot use reserved keys (${RESERVED_CARD_KEYS.join(', ')})`,
    }),
  fit: FitModeSchema.default('cover'),
  /** Inline SVG files into the DOM so they can use the card's CSS vars (default true for .svg). */
  inline: z.boolean().optional(),
  /** Recolourable areas of the image, painted over it in order. */
  zones: z.array(ZoneSchema).default([]),
});

export const TextLayerSchema = z.strictObject({ ...layerBase, type: z.literal('text'), ...textLike });
export const RichTextLayerSchema = z.strictObject({ ...layerBase, type: z.literal('richtext'), ...textLike });

export const ArtLayerSchema = z.strictObject({
  ...layerBase,
  type: z.literal('art'),
  field: fieldName,
  fit: FitModeSchema.default('cover'),
  /** Point of the picture kept in view, [x, y] in 0..1. */
  focus: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]).default([0.5, 0.5]),
});

export const IconLayerSchema = z
  .strictObject({
    ...layerBase,
    type: z.literal('icon'),
    field: fieldName.optional(),
    name: iconName.optional(),
    color: z.string().optional(),
  })
  .refine((l) => (l.field === undefined) !== (l.name === undefined), {
    message: 'icon layer needs exactly one of `field` or `name`',
  });

export const BadgeLayerSchema = z
  .strictObject({
    ...layerBase,
    type: z.literal('badge'),
    /** Field with the value printed on the icon. */
    field: fieldName,
    icon: iconName.optional(),
    iconField: fieldName.optional(),
    /** Text style of the value. */
    style: z.string().min(1),
    /** Icon colour (CSS), default currentColor. */
    color: z.string().optional(),
    grow: GrowSchema.optional(),
  })
  .refine((l) => (l.icon === undefined) !== (l.iconField === undefined), {
    message: 'badge layer needs exactly one of `icon` or `iconField`',
  });

/** Background drawn behind the items of a row, sized to the items present. Lengths in mm. */
export const RowPlateSchema = z.strictObject({
  color: z.string().min(1),
  radius: z.number().min(0).default(0),
  /** Space between the items and the plate edge. */
  padding: z.number().min(0).default(0),
  stroke: z.string().min(1).optional(),
  /** Stroke width (default 0.25 mm when `stroke` is given). */
  strokeWidth: z.number().min(0).optional(),
});

export const RowLayerSchema = z.strictObject({
  ...layerBase,
  type: z.literal('row'),
  /** List field: icon names, `name|value` strings, {icon, value} objects or plain values with `icon`. */
  field: fieldName,
  /** Icon used for every item; the items are then badge values. */
  icon: iconName.optional(),
  /** Item size in mm (default: the box height, or width for vertical rows). */
  itemSize: positive.optional(),
  gap: z.number().min(0).default(1),
  align: z.enum(['start', 'center', 'end']).default('start'),
  direction: z.enum(['horizontal', 'vertical']).default('horizontal'),
  /** Text style of badge values. */
  style: z.string().min(1).optional(),
  color: z.string().optional(),
  plate: RowPlateSchema.optional(),
});

/**
 * An effect list drawn as graphics (src/structured.ts `effectParts`): icons and numbers from
 * each effect type's `graphic`, the type's text without one; shrunk to fit the box.
 */
export const EffectsLayerSchema = z.strictObject({
  ...layerBase,
  type: z.literal('effects'),
  field: fieldName,
  /** Text style of numbers, words and effects without a graphic (its size is ignored). */
  style: z.string().min(1).optional(),
  /** Colour of arrows, numbers and monochrome icons (CSS). */
  color: z.string().optional(),
  /** Largest icon size in mm (default: what fits the box). */
  size: positive.optional(),
  align: AlignSchema.optional(),
  valign: VAlignSchema.default('middle'),
});

export const LAYER_TYPES = ['image', 'text', 'richtext', 'art', 'icon', 'badge', 'row', 'effects'] as const;

export const LayerSchema = z.discriminatedUnion(
  'type',
  [
    ImageLayerSchema,
    TextLayerSchema,
    RichTextLayerSchema,
    ArtLayerSchema,
    IconLayerSchema,
    BadgeLayerSchema,
    RowLayerSchema,
    EffectsLayerSchema,
  ],
  { error: () => `unknown layer type; expected one of ${LAYER_TYPES.join(', ')}` },
);

export const ReferenceSchema = z.union([
  z.string().min(1),
  z.strictObject({
    src: z.string().min(1),
    box: BoxSchema.optional(),
    opacity: z.number().min(0).max(1).optional(),
  }),
]);

const varValue = z.union([z.string(), z.number()]).transform(String);
const varName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/, 'must be a CSS custom property name without --');

/*
 * Structured card values (src/structured.ts): a template's `structured` block says how a card
 * field that holds a map or a list of effects becomes something its layer can show.
 *
 *   amounts  {coin: 1, wood: 2}             -> row items `coin`, `wood`, `wood` (row layers) or
 *                                              markup `:coin: :wood|2:` (other layers)
 *   effects  [{type: produce, options: …}]  -> rich text, one paragraph per effect, from the
 *                                              effect type's `text` with `{param}` placeholders
 *
 * `icons` maps a value key to its icon name (a key without one is its own icon name).
 *
 * Derived entries are not card fields but views of one (the studio binds design slots to
 * them, docs/studio.md „Wiązania miejsc”): `amounts` with `from` (and `only` or `without`)
 * shows part of another field's amounts, `count` one count of it as a number. `data` marks a
 * card field that no layer shows (game data), so a card may carry it. `choice` maps the value
 * keys of a dictionary field to the labels that text and badge layers show.
 */

/** Kinds of an effect parameter (game.yaml `effects`, and the compiled `structured` block). */
export const EFFECT_PARAM_KINDS = ['number', 'text', 'flag', 'choice', 'choices', 'amounts', 'options'] as const;
export type EffectParamKind = (typeof EFFECT_PARAM_KINDS)[number];

const structuredIcons = z.record(z.string(), iconName).default({});

export const StructuredParamSchema = z.strictObject({
  kind: z.enum(EFFECT_PARAM_KINDS),
  label: z.string().optional(),
  /** Used when an effect leaves the parameter out. */
  default: z.unknown().optional(),
  icons: structuredIcons,
  /** Icons a graphic shows once with a number instead of repeating (default: coin icons). */
  numbered: z.array(iconName).optional(),
});

export const StructuredEffectSchema = z.strictObject({
  label: z.string().optional(),
  /** Rich text with `{param}` placeholders. */
  text: z.string(),
  /** How an `effects` layer draws the effect (see src/structured.ts); without it: the text. */
  graphic: z.string().optional(),
  params: z.record(z.string(), StructuredParamSchema).default({}),
});

const amountKeys = z.array(z.string().min(1)).min(1);

export const StructuredFieldSchema = z.discriminatedUnion(
  'kind',
  [
    z
      .strictObject({
        kind: z.literal('amounts'),
        icons: structuredIcons,
        /** Icons a row shows once with a number instead of repeating (default: coin icons). */
        numbered: z.array(iconName).optional(),
        /** A view of another field's amounts (the key itself is not a card field then). */
        from: fieldName.optional(),
        /** With `from`: only these value keys … */
        only: amountKeys.optional(),
        /** … or every key except these. */
        without: amountKeys.optional(),
      })
      .refine((s) => s.from !== undefined || (s.only === undefined && s.without === undefined), { message: 'only and without need from' })
      .refine((s) => s.only === undefined || s.without === undefined, { message: 'use only or without, not both' }),
    z.strictObject({ kind: z.literal('effects'), types: z.record(z.string(), StructuredEffectSchema).default({}) }),
    /** One count of another field's amounts (`from`, value key `key`): a number, absent when 0. */
    z.strictObject({ kind: z.literal('count'), from: fieldName, key: z.string().min(1) }),
    /** A dictionary value: the card keeps the key (varsBy, image paths), text and badge layers show its label. */
    z.strictObject({ kind: z.literal('choice'), labels: z.record(z.string(), z.string()) }),
    /** A card field the template knows but does not show (game data): never an unknown field. */
    z.strictObject({ kind: z.literal('data') }),
  ],
  { error: () => 'unknown structured kind; expected amounts, effects, count, choice or data' },
);

export const TemplateSchema = z
  .strictObject({
    name: z.string().optional(),
    description: z.string().optional(),
    size: z
      .strictObject({ width: positive, height: positive })
      .default({ width: 63, height: 88 }),
    bleed: z.number().min(0).default(3),
    safe: z.number().min(0).default(3),
    radius: z.number().min(0).default(3),
    fonts: z.array(FontSpecSchema).default([]),
    styles: z.record(z.string().regex(ID_RE, 'must be a style name'), TextStyleSchema).default({}),
    vars: z.record(varName, varValue).default({}),
    /** Var presets chosen by a card field value: field -> value -> vars. */
    varsBy: z.record(fieldName, z.record(z.string(), z.record(varName, varValue))).default({}),
    /** Card fields with structured values (amount maps, effect lists): how they render. */
    structured: z.record(fieldName, StructuredFieldSchema).default({}),
    layers: z.array(LayerSchema).min(1, 'a template needs at least one layer'),
    reference: ReferenceSchema.optional(),
  })
  .superRefine((t, ctx) => {
    const families = new Set(t.fonts.map((f) => f.family));
    for (const [name, style] of Object.entries(t.styles)) {
      if (style.font !== undefined && !families.has(style.font)) {
        ctx.addIssue({
          code: 'custom',
          path: ['styles', name, 'font'],
          message: `font "${style.font}" is not declared in fonts (declared: ${[...families].join(', ') || 'none'})`,
        });
      }
    }
    const ids = new Map<string, number>();
    t.layers.forEach((layer, i) => {
      if (layer.id !== undefined) {
        if (ids.has(layer.id)) {
          ctx.addIssue({ code: 'custom', path: ['layers', i, 'id'], message: `duplicate layer id "${layer.id}" (also layers[${ids.get(layer.id)}])` });
        }
        ids.set(layer.id, i);
      }
      const styleName = 'style' in layer ? layer.style : undefined;
      if (styleName !== undefined) {
        const style = t.styles[styleName];
        if (!style) {
          ctx.addIssue({
            code: 'custom',
            path: ['layers', i, 'style'],
            message: `unknown style "${styleName}" (defined: ${Object.keys(t.styles).join(', ') || 'none'})`,
          });
        } else if (style.size === undefined || style.font === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['styles', styleName],
            message: `style used by layers[${i}] needs both \`font\` and \`size\``,
          });
        }
      }
    });
    const layerIds = t.layers.map((l, i) => l.id ?? `${l.type}-${i}`);
    t.layers.forEach((layer, i) => {
      const grow = 'grow' in layer ? layer.grow : undefined;
      if (grow) {
        const [, , w, h] = layer.box;
        const [mw, mh] = typeof grow.max === 'number' ? [grow.max, grow.max] : grow.max;
        if (grow.axis !== 'y' && mw < w) ctx.addIssue({ code: 'custom', path: ['layers', i, 'grow', 'max'], message: `max width ${mw} is smaller than the box width ${w}` });
        if (grow.axis !== 'x' && mh < h) ctx.addIssue({ code: 'custom', path: ['layers', i, 'grow', 'max'], message: `max height ${mh} is smaller than the box height ${h}` });
      }
      if (layer.follow && !layerIds.includes(layer.follow.layer)) {
        ctx.addIssue({ code: 'custom', path: ['layers', i, 'follow', 'layer'], message: `unknown layer "${layer.follow.layer}" (layers: ${layerIds.join(', ')})` });
      }
    });
    const cycle = followCycle(t.layers.map((l, i) => ({ id: layerIds[i]!, follows: l.follow?.layer })));
    if (cycle) {
      ctx.addIssue({ code: 'custom', path: ['layers', layerIds.indexOf(cycle[0]!), 'follow'], message: `follow cycle: ${cycle.join(' -> ')}` });
    }
    const kw = t.styles['keyword'];
    if (kw && (kw.lineHeight !== undefined || kw.paragraphSpacing !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['styles', 'keyword'], message: 'the keyword style is inline: lineHeight and paragraphSpacing are not allowed' });
    }
  });

/**
 * The first `follow` cycle among layers, as ids from a layer back to itself
 * (`[a, b, a]`), or null. Followed ids that are not in the list end a chain.
 */
export function followCycle(layers: readonly { id: string; follows?: string }[]): string[] | null {
  const next = new Map(layers.map((l) => [l.id, l.follows]));
  const done = new Set<string>();
  for (const { id } of layers) {
    const path: string[] = [];
    let at: string | undefined = id;
    while (at !== undefined && !done.has(at) && next.has(at)) {
      const seen = path.indexOf(at);
      if (seen >= 0) return [...path.slice(seen), at];
      path.push(at);
      at = next.get(at);
    }
    path.forEach((p) => done.add(p));
  }
  return null;
}

export type TemplateDef = z.output<typeof TemplateSchema>;
export type TemplateInput = z.input<typeof TemplateSchema>;
export type Layer = z.output<typeof LayerSchema>;
export type LayerType = Layer['type'];
export type TextStyle = z.output<typeof TextStyleSchema>;
export type FontSpec = z.output<typeof FontSpecSchema>;
export type Box = z.output<typeof BoxSchema>;
export type TextLayer = z.output<typeof TextLayerSchema>;
export type RichTextLayer = z.output<typeof RichTextLayerSchema>;
export type RowLayer = z.output<typeof RowLayerSchema>;
export type RowPlate = z.output<typeof RowPlateSchema>;
export type BadgeLayer = z.output<typeof BadgeLayerSchema>;
export type IconLayer = z.output<typeof IconLayerSchema>;
export type ArtLayer = z.output<typeof ArtLayerSchema>;
export type ImageLayer = z.output<typeof ImageLayerSchema>;
export type Follow = z.output<typeof FollowSchema>;

/* ------------------------------------------------------------------ cards and decks */

export const RowItemSchema = z.union([
  z.string(),
  z.number(),
  z.strictObject({ icon: iconName.optional(), value: z.union([z.string(), z.number()]).optional() }),
]);

/** Amounts: value key -> count, e.g. `{coin: 1, wood: 2}` (see `structured`). */
export const AmountsValueSchema = z.record(z.string(), z.number());

/** One effect of an effect list: its type and parameters (see `structured`). */
export const EffectItemSchema = z.looseObject({ type: z.string().min(1) });

export const FieldValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(RowItemSchema), AmountsValueSchema, z.array(EffectItemSchema)]);

export const CardSchema = z.looseObject({
  id: z.string().regex(ID_RE, 'must start with a letter (letters, digits, _ or -)'),
  count: z.number().int().min(0).default(1),
  vars: z.record(varName, varValue).optional(),
  /** This card's back (overrides the deck `back`): a template id or an image path. */
  back: z.string().min(1).optional(),
  /** Studio only: the card's set when it differs from its type's (`base`, `expansion:<id>`, `draft`). */
  set: z.string().min(1).optional(),
});

/** Placeholder in asset paths (card data and `back`) replaced with the active style id. */
export const STYLE_PLACEHOLDER = '{style}';

export const DeckStyleSchema = z.strictObject({
  /** Template id for this style (default: the deck's top-level `template`). */
  template: z.string().min(1).optional(),
  /** Name shown in the style switcher (default: the style id). */
  label: z.string().min(1).optional(),
});

export const DeckSchema = z
  .strictObject({
    name: z.string().optional(),
    /** Template id (templates/<id>). Optional with `styles`, where it is the fallback template. */
    template: z.string().min(1).optional(),
    /** Visual styles of the deck, each with its own template; the first key is the default. */
    styles: z.record(z.string().regex(ID_RE, 'must be a style id (letters, digits, _ or -, starting with a letter)'), DeckStyleSchema).optional(),
    /** Style used when none is selected (default: the first key of `styles`). */
    defaultStyle: z.string().optional(),
    /** BCP 47 language for hyphenation. */
    lang: z.string().default('pl'),
    /** Field values (and vars) applied to every card. */
    defaults: z.record(z.string(), z.unknown()).default({}),
    /** Card back: a template id or an image path relative to the deck directory (cards and `defaults` may override it). */
    back: z.string().optional(),
    cards: z.array(CardSchema).min(1, 'a deck needs at least one card'),
  })
  .superRefine((d, ctx) => {
    if (d.styles === undefined) {
      if (d.template === undefined) ctx.addIssue({ code: 'custom', path: ['template'], message: 'a deck needs `template` (or `styles`)' });
      if (d.defaultStyle !== undefined) ctx.addIssue({ code: 'custom', path: ['defaultStyle'], message: 'needs `styles`' });
    } else {
      const ids = Object.keys(d.styles);
      if (!ids.length) ctx.addIssue({ code: 'custom', path: ['styles'], message: 'needs at least one style' });
      for (const [id, style] of Object.entries(d.styles)) {
        if (style.template === undefined && d.template === undefined) {
          ctx.addIssue({ code: 'custom', path: ['styles', id, 'template'], message: 'needs a template (or a top-level `template` as the fallback)' });
        }
      }
      if (d.defaultStyle !== undefined && ids.length && !ids.includes(d.defaultStyle)) {
        ctx.addIssue({ code: 'custom', path: ['defaultStyle'], message: `unknown style "${d.defaultStyle}" (styles: ${ids.join(', ')})` });
      }
    }
    if (d.defaults.back !== undefined && (typeof d.defaults.back !== 'string' || !d.defaults.back)) {
      ctx.addIssue({ code: 'custom', path: ['defaults', 'back'], message: 'must be a template id or an image path' });
    }
    const seen = new Map<string, number>();
    d.cards.forEach((c, i) => {
      if (seen.has(c.id)) ctx.addIssue({ code: 'custom', path: ['cards', i, 'id'], message: `duplicate card id "${c.id}" (also cards[${seen.get(c.id)}])` });
      seen.set(c.id, i);
      for (const [key, value] of Object.entries(c)) {
        if ((RESERVED_CARD_KEYS as readonly string[]).includes(key)) continue;
        const r = FieldValueSchema.safeParse(value);
        if (!r.success) ctx.addIssue({ code: 'custom', path: ['cards', i, key], message: 'field values must be text, numbers, booleans, lists or amounts (name: number)' });
      }
    });
  });

export type CardDef = z.output<typeof CardSchema>;
export type DeckDef = z.output<typeof DeckSchema>;
export type FieldValue = z.output<typeof FieldValueSchema>;
export type RowItem = z.output<typeof RowItemSchema>;
export type StructuredField = z.output<typeof StructuredFieldSchema>;
export type StructuredEffect = z.output<typeof StructuredEffectSchema>;
export type StructuredParam = z.output<typeof StructuredParamSchema>;

/** A card's field values plus its id and per-card CSS var overrides. */
export interface CardData {
  id?: string;
  vars?: Record<string, string>;
  [field: string]: unknown;
}

/* ------------------------------------------------------------------ icons and fonts */

export const IconMetricsSchema = z.strictObject({
  /** Size relative to the font size (em). */
  scale: positive.default(1),
  /** Vertical offset from the text baseline, em (negative = lower). */
  baseline: z.number().default(-0.14),
  /** Keep the SVG's own colours instead of painting it with currentColor. */
  keepColors: z.boolean().default(false),
});

export const IconsFileSchema = z.record(iconName, IconMetricsSchema);
export type IconMetrics = z.output<typeof IconMetricsSchema>;

export const FontRegistrySchema = z.strictObject({
  families: z.array(
    z.strictObject({
      family: z.string().min(1),
      /** An @fontsource/* package (OFL fonts only). */
      package: z.string().regex(/^@fontsource\/[a-z0-9-]+$/, 'must be an @fontsource/* package'),
      subsets: z
        .array(z.string())
        .default(['latin', 'latin-ext'])
        .refine((s) => s.includes('latin-ext'), 'must include latin-ext (Polish diacritics)'),
    }),
  ),
});
export type FontRegistry = z.output<typeof FontRegistrySchema>;

/* ------------------------------------------------------------------ games and card types */

/*
 * games/<game>/game.yaml (studio, docs/studio.md "Gry i typy kart"): a game names its
 * variables (e.g. kolor: niebieski, zolty, czerwony), its styles (looks of the whole game,
 * the first is the default) and its card types. A card type is a fixed set of fields (the
 * data columns of its cards) plus one design (a template) per style, whose slots (layer ids)
 * bind to any of the fields (`designs.<style>.bind`). The studio compiles each type
 * and style into a derived template templates/<game>-<type>-<style>/ and keeps the type's
 * cards, shared by every style, in decks/<game>-<type>/deck.yaml. Messages are Polish: the
 * studio shows them.
 *
 * Games written before styles had one `design` per type and no `styles`: they still parse
 * (the design belongs to the default style, `podstawowy`), and migrateGameRaw rewrites them.
 */

/** Game, type and variable ids: lowercase ASCII (they become template and deck ids `<game>-<type>`). */
const GAME_ID_RE = /^[a-z][a-z0-9_-]*$/;
/** Keys of variable values (the card values of choice fields). */
const VALUE_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const CSS_VAR_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export const GameIdSchema = z
  .string({ error: 'musi być tekstem' })
  .max(40, 'najwyżej 40 znaków')
  .regex(GAME_ID_RE, 'identyfikator: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera');

const gameFieldId = z
  .string({ error: 'musi być tekstem' })
  .regex(FIELD_RE, 'identyfikator pola: litery bez polskich znaków, cyfry, _ lub -, na początku litera')
  .refine((s) => !(RESERVED_CARD_KEYS as readonly string[]).includes(s), {
    message: `ta nazwa jest zarezerwowana (${RESERVED_CARD_KEYS.join(', ')})`,
  });
const gameLabel = z.string({ error: 'musi być tekstem' }).trim().min(1, 'nie może być puste').max(80, 'najwyżej 80 znaków');
const layerRef = z.string().regex(ID_RE, 'identyfikator warstwy wyglądu');
/** A slot of a design: a layer id, `<layer>:icon` for a badge's icon. */
const SLOT_RE = /^[A-Za-z][A-Za-z0-9_-]*(?::icon)?$/;

const gameIconName = z.string({ error: 'musi być tekstem' }).regex(ICON_RE, 'nazwa ikony: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera');

/**
 * One value of a game variable (a „słownik” in the studio): a label, an optional colour, an
 * optional icon (amounts and effects show it) and any other attributes: CSS vars of the design
 * (e.g. `tekst: "#fff"`) or plain data (e.g. `kind: raw`). A plain colour string is a
 * shorthand: `czerwony: "#c62828"`.
 */
export const GameValueSchema = z.preprocess(
  (v) => (typeof v === 'string' ? { color: v } : v),
  z
    .object({
      label: gameLabel.optional(),
      color: z.string({ error: 'musi być tekstem' }).regex(HEX_RE, 'kolor zapisz jako #rrggbb').optional(),
      icon: gameIconName.optional(),
    })
    .catchall(z.union([z.string(), z.number()], { error: 'wartość zmiennej CSS musi być tekstem albo liczbą' }).transform(String)),
);

export const GameVariableSchema = z.strictObject({
  label: gameLabel.optional(),
  values: z
    .record(z.string().regex(VALUE_KEY_RE, 'klucz wartości: małe litery bez polskich znaków, cyfry, _ lub -'), GameValueSchema)
    .refine((v) => Object.keys(v).length > 0, 'zmienna potrzebuje co najmniej jednej wartości'),
});

/**
 * What a field holds; `choice` picks one value of a game variable (`variable`), `amounts` holds
 * counts of its values (`{coin: 1, wood: 2}`), `effects` a list of the game's effects.
 */
export const GAME_FIELD_KINDS = ['text', 'richtext', 'number', 'value', 'icons', 'art', 'choice', 'amounts', 'effects'] as const;
export type GameFieldKind = (typeof GAME_FIELD_KINDS)[number];

/** Field kinds that name a game variable (`variable`). */
export const VARIABLE_FIELD_KINDS: readonly GameFieldKind[] = ['choice', 'amounts'];

/** Field kinds whose content can grow its element. */
export const GROWABLE_KINDS: readonly GameFieldKind[] = ['text', 'richtext', 'number', 'value', 'choice', 'amounts', 'effects'];

export const GameFieldSchema = z
  .strictObject({
    id: gameFieldId,
    label: gameLabel,
    kind: z.enum(GAME_FIELD_KINDS, { error: `rodzaj pola: jeden z ${GAME_FIELD_KINDS.join(', ')}` }),
    /** For `choice`: the game variable whose values the field picks. */
    variable: z.string().regex(GAME_ID_RE, 'identyfikator zmiennej: małe litery, cyfry, _ lub -').optional(),
    /**
     * Legacy (before per-style bindings): the slot of the field in every style. Parsed into
     * the `bind` of every style that has a design (migrateGameRaw rewrites it); never required.
     */
    slot: z.string().regex(SLOT_RE, 'miejsce: identyfikator warstwy wyglądu').optional(),
    /** A card must have a value. An optional field hides its element (`when`) when empty. */
    required: z.boolean().default(false),
    /** Longer content widens (x), heightens (y) or both its element; `none` keeps the box fixed; omitted: as in the design. */
    grow: z.enum(['x', 'y', 'both', 'none'], { error: 'grow: x, y, both albo none' }).optional(),
    /** Largest size of a growing element in mm: a number or [szerokość, wysokość] (default: up to the safe area). */
    max: z.union([z.number().positive(), z.tuple([z.number().positive(), z.number().positive()])], { error: 'max: rozmiar w mm albo [szerokość, wysokość]' }).optional(),
    /** Layer of the design behind the element that grows with it; `none`: no plate; omitted: found from the boxes. */
    plate: layerRef.optional(),
    /** For `number`: the allowed range [od, do]. */
    range: z.tuple([z.number(), z.number()], { error: 'range: [od, do]' }).optional(),
    /** A hint shown next to the field in the card form. */
    help: z.string().max(200, 'najwyżej 200 znaków').optional(),
  })
  .superRefine((f, ctx) => {
    if (f.kind === 'choice' && f.variable === undefined) ctx.addIssue({ code: 'custom', path: ['variable'], message: 'pole wyboru (choice) potrzebuje zmiennej gry (variable)' });
    if (f.kind === 'amounts' && f.variable === undefined) ctx.addIssue({ code: 'custom', path: ['variable'], message: 'pole kosztu / ilości (amounts) potrzebuje słownika gry (variable)' });
    if (!VARIABLE_FIELD_KINDS.includes(f.kind) && f.variable !== undefined) ctx.addIssue({ code: 'custom', path: ['variable'], message: 'zmienną (słownik) ma tylko pole wyboru (choice) i kosztu / ilości (amounts)' });
    if (f.range !== undefined && f.kind !== 'number') ctx.addIssue({ code: 'custom', path: ['range'], message: 'zakres (range) ma tylko pole liczbowe (number)' });
    if (f.range !== undefined && f.range[0] > f.range[1]) ctx.addIssue({ code: 'custom', path: ['range'], message: 'początek zakresu jest większy niż koniec' });
    if (f.grow !== undefined && f.grow !== 'none' && !GROWABLE_KINDS.includes(f.kind)) {
      ctx.addIssue({ code: 'custom', path: ['grow'], message: 'rosnąć może tylko pole z tekstem albo wartością' });
    }
    if (f.max !== undefined && (f.grow === undefined || f.grow === 'none')) ctx.addIssue({ code: 'custom', path: ['max'], message: 'max działa tylko z grow: x, y albo both' });
    if (f.slot?.endsWith(':icon') && f.kind !== 'icons' && f.kind !== 'choice') ctx.addIssue({ code: 'custom', path: ['slot'], message: 'miejsce „:icon” przyjmuje tylko ikonę (icons albo choice)' });
  });

/** Style ids are game ids too: they become part of template ids (`<game>-<type>-<style>`) and `{style}` art paths. */
const styleId = z
  .string({ error: 'musi być tekstem' })
  .max(40, 'najwyżej 40 znaków')
  .regex(GAME_ID_RE, 'identyfikator stylu: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera');
/**
 * A design id: the name of its directory in templates/. Any name the workspace allows for a
 * directory (letters of any script, digits, `_`, `-`, `.`, space, parentheses), so every
 * template the studio lists as a design can be picked.
 */
export const DESIGN_ID_RE = /^[\p{L}\p{N}_(][\p{L}\p{N}_ .()-]*$/u;
const designId = z.string({ error: 'wygląd: podaj identyfikator szablonu (nazwę katalogu w templates/, np. ramka-dzien)' }).superRefine((s, ctx) => {
  if (DESIGN_ID_RE.test(s) && s.length <= 120) return;
  ctx.addIssue({
    code: 'custom',
    message: `wygląd „${s.length > 60 ? `${s.slice(0, 60)}…` : s}” nie jest identyfikatorem szablonu; podaj nazwę katalogu w templates/ (np. ramka-dzien: litery, cyfry, _, -, kropka, bez ukośników)`,
  });
});

/*
 * Bindings (docs/studio.md, „Wiązania miejsc”): a type's fields are the data columns of its
 * cards; a design in a style binds its slots to any of them. A binding is
 *
 *   nazwa                        a field id: the slot shows the field
 *   koszt.coin                   one count of an amounts field (a number for a value or badge slot)
 *   {field: koszt, only: [coin]} part of an amounts field (`only` some keys, or `without` some)
 *
 * Fields without a binding are data only; a slot without one is left out of the cards.
 */
const BINDING_RE = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\.([a-z0-9][a-z0-9_-]*))?$/;

export type Binding = string | { field: string; only?: string[]; without?: string[] };

/** A binding as written, or a Polish problem. */
export function parseBinding(value: unknown): { binding: Binding } | { problem: string } {
  const bad = { problem: 'wiązanie: podaj pole („nazwa”), jedną ilość („koszt.coin”) albo {field: koszt, only: [...]} / {field: koszt, without: [...]}' };
  if (typeof value === 'string') return BINDING_RE.test(value) ? { binding: value } : { problem: `wiązanie „${value}”: ${bad.problem.slice('wiązanie: '.length)}` };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad;
  const o = value as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== 'field' && k !== 'only' && k !== 'without');
  if (extra.length) return { problem: `wiązanie: nieznane klucze ${extra.join(', ')} (field, only albo without)` };
  if (typeof o.field !== 'string' || !FIELD_RE.test(o.field)) return bad;
  const keys = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((k) => typeof k === 'string' && VALUE_KEY_RE.test(k));
  if (o.only !== undefined && o.without !== undefined) return { problem: `wiązanie pola „${o.field}”: podaj only albo without, nie oba` };
  if (o.only !== undefined && !keys(o.only)) return { problem: `wiązanie pola „${o.field}”: only to lista kluczy słownika` };
  if (o.without !== undefined && !keys(o.without)) return { problem: `wiązanie pola „${o.field}”: without to lista kluczy słownika` };
  return { binding: { field: o.field, ...(o.only !== undefined ? { only: o.only as string[] } : {}), ...(o.without !== undefined ? { without: o.without as string[] } : {}) } };
}

/** The field a binding reads and, for one count, the value key. */
export function bindingField(binding: Binding): { field: string; key?: string } {
  if (typeof binding !== 'string') return { field: binding.field };
  const m = BINDING_RE.exec(binding);
  return m?.[2] !== undefined ? { field: m[1]!, key: m[2] } : { field: binding };
}

const BindingSchema = z.unknown().transform((v, ctx): Binding => {
  const r = parseBinding(v);
  if ('problem' in r) {
    ctx.addIssue({ code: 'custom', message: r.problem });
    return z.NEVER;
  }
  return r.binding;
});

/** The design of a type in a style: a template id, or `{design, bind}` (slot -> binding). */
const DesignRefSchema = z.preprocess(
  (v) => (typeof v === 'string' ? { design: v } : v),
  z.strictObject(
    {
      design: designId,
      bind: z.record(z.string().regex(SLOT_RE, 'miejsce: identyfikator warstwy wyglądu (albo <warstwa>:icon)'), BindingSchema).optional(),
    },
    { error: (iss) => (iss.code === 'invalid_type' ? 'wygląd: podaj identyfikator szablonu albo {design: <szablon>, bind: {<miejsce>: <pole>}}' : undefined) },
  ),
);

/** A design entry as written (string or object): its template id and bindings (undefined when not given). */
export function designRef(value: unknown): { design?: string; bind?: Record<string, unknown> } {
  if (typeof value === 'string') return { design: value };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const o = value as Record<string, unknown>;
  return {
    ...(typeof o.design === 'string' ? { design: o.design } : {}),
    ...(o.bind !== null && typeof o.bind === 'object' && !Array.isArray(o.bind) ? { bind: o.bind as Record<string, unknown> } : {}),
  };
}

/** A design entry to write: the bare template id without bindings, else `{design, bind}`. */
export function writeDesignRef(design: string, bind: Record<string, unknown> | undefined): string | { design: string; bind: Record<string, unknown> } {
  return bind && Object.keys(bind).length ? { design, bind } : design;
}

/** The style a game written before styles gets (its types' `design` belongs to it). */
export const DEFAULT_STYLE = { id: 'podstawowy', label: 'Podstawowy' } as const;

/** A style of a game: one look of every element (its label is shown in the style switcher). */
export const GameStyleSchema = z.strictObject({
  label: gameLabel.optional(),
});

/*
 * Sets of a game (docs/studio.md, „Zestawy”): the base game (`base`), an expansion
 * (`expansion:<id>`, the id is a key of the game's `expansions`) or the workshop (`draft`:
 * work in progress, never published). A type has a set (default `base`); a card may override
 * it with its own `set` in deck.yaml.
 */
export const BASE_SET = 'base';
export const DRAFT_SET = 'draft';
export type GameSet = 'base' | 'draft' | `expansion:${string}`;
const SET_RE = /^(?:base|draft|expansion:[a-z][a-z0-9_-]*)$/;
export const GameSetSchema = z
  .string({ error: 'musi być tekstem' })
  .regex(SET_RE, 'zestaw: base (gra podstawowa), draft (pracownia) albo expansion:<id dodatku>')
  .transform((s) => s as GameSet);

/** The set of an expansion. */
export const expansionSet = (id: string): GameSet => `expansion:${id}`;

/** The expansion id of a set (null for the base game and the workshop). */
export const setExpansion = (set: string): string | null => (set.startsWith('expansion:') ? set.slice('expansion:'.length) : null);

/** A set the game has: base, draft, or an expansion listed in `expansions`. */
export function isGameSet(game: { expansions: Record<string, unknown> }, set: unknown): set is GameSet {
  if (typeof set !== 'string' || !SET_RE.test(set)) return false;
  const expansion = setExpansion(set);
  return expansion === null || Object.hasOwn(game.expansions, expansion);
}

/** The set a card belongs to: its own `set`, else its type's. */
export function cardSet(type: { set?: GameSet }, card: object): GameSet {
  const own = (card as { set?: unknown }).set;
  return typeof own === 'string' && SET_RE.test(own) ? (own as GameSet) : (type.set ?? BASE_SET);
}

/** An expansion of a game (its label is shown as „Dodatek: <label>”). */
export const GameExpansionSchema = z.strictObject({
  label: gameLabel.optional(),
  variants: z.array(z.strictObject({ element: GameIdSchema, base: z.string().min(1), card: z.string().min(1) })).optional(),
});

/** Selected cards with valid, selected expansion variants replacing base rows of this element. */
export function selectedCards<T extends { id: string; set?: unknown }>(
  game: Pick<GameDef, 'expansions'>,
  element: { id: string; set?: GameSet },
  rows: readonly T[],
  sets: ReadonlySet<string>,
): T[] {
  const selected = rows.filter((row) => sets.has(cardSet(element, row)));
  const byId = new Map(selected.map((row) => [row.id, row]));
  const replacements = new Map<string, string>();
  const alternatives = new Set<string>();
  for (const [id, expansion] of Object.entries(game.expansions)) {
    const set = expansionSet(id);
    if (!sets.has(set)) continue;
    for (const variant of expansion.variants ?? []) {
      if (variant.element !== element.id) continue;
      const base = byId.get(variant.base);
      const card = byId.get(variant.card);
      if (base && card && cardSet(element, base) === BASE_SET && cardSet(element, card) === set) {
        replacements.set(base.id, card.id);
        alternatives.add(card.id);
      }
    }
  }
  const active = new Set(replacements.values());
  return selected.filter((row) => !replacements.has(row.id) && (!alternatives.has(row.id) || active.has(row.id)));
}

/** What a type (an „element” in the studio) is; display only, every kind compiles the same. */
export const GAME_TYPE_KINDS = ['cards', 'tokens', 'board', 'other'] as const;
export type GameTypeKind = (typeof GAME_TYPE_KINDS)[number];

export const GameTypeSchema = z
  .strictObject({
    id: GameIdSchema,
    name: gameLabel,
    /** Karty, żetony, plansza, inne: how the studio lists the element (default: cards). */
    kind: z.enum(GAME_TYPE_KINDS, { error: `rodzaj elementu: jeden z ${GAME_TYPE_KINDS.join(', ')}` }).default('cards'),
    description: z.string().optional(),
    /** The set of the type's cards (cards may override it): base (default), expansion:<id> or draft. */
    set: GameSetSchema.default(BASE_SET),
    /** Old format (before styles): the design of the default style. Parsed into `designs`. */
    design: designId.optional(),
    /**
     * Style id -> the design (look only): a template id, or `{design, bind}` with the slot
     * bindings of that style. A type without any design cannot be compiled yet.
     */
    designs: z.record(styleId, DesignRefSchema).default({}),
    fields: z.array(GameFieldSchema).min(1, 'typ karty potrzebuje co najmniej jednego pola'),
    /** Design var or zone name -> game variable: the zone (var) takes the colour of the card's value. */
    colorBy: z.record(z.string().regex(CSS_VAR_RE, 'nazwa strefy albo zmiennej wyglądu'), z.string().regex(GAME_ID_RE, 'identyfikator zmiennej gry')).default({}),
    /** Card back: a template id (design) or an image path in the type's deck directory. */
    back: z.string().min(1).optional(),
  })
  .superRefine((t, ctx) => {
    const ids = new Map<string, number>();
    const slots = new Map<string, number>();
    t.fields.forEach((f, i) => {
      if (ids.has(f.id)) ctx.addIssue({ code: 'custom', path: ['fields', i, 'id'], message: `pole „${f.id}” występuje dwa razy (także fields[${ids.get(f.id)}])` });
      ids.set(f.id, i);
      if (f.slot !== undefined) {
        if (slots.has(f.slot)) ctx.addIssue({ code: 'custom', path: ['fields', i, 'slot'], message: `miejsce „${f.slot}” ma już pole „${t.fields[slots.get(f.slot)!]!.id}”` });
        slots.set(f.slot, i);
      }
    });
    // Bindings name fields of the type (slots are checked against the design by the studio).
    for (const [style, ref] of Object.entries(t.designs)) {
      for (const [slot, binding] of Object.entries(ref.bind ?? {})) {
        const problem = bindingProblem(t.fields, binding);
        if (problem) ctx.addIssue({ code: 'custom', path: ['designs', style, 'bind', slot], message: problem });
      }
    }
    for (const [target, variable] of Object.entries(t.colorBy)) {
      if (!t.fields.some((f) => f.kind === 'choice' && f.variable === variable)) {
        ctx.addIssue({ code: 'custom', path: ['colorBy', target], message: `żadne pole wyboru tego typu nie wybiera zmiennej „${variable}”` });
      }
    }
  });

/** Why a binding does not fit the type's fields (Polish), or null. Value keys are checked with the game's variables. */
export function bindingProblem(fields: readonly Pick<GameField, 'id' | 'kind'>[], binding: Binding, variables?: Record<string, GameVariable>, variableOf?: (field: string) => string | undefined): string | null {
  const { field, key } = bindingField(binding);
  const f = fields.find((x) => x.id === field);
  if (!f) return `wiązanie do pola „${field}”, którego typ nie ma (pola: ${fields.map((x) => x.id).join(', ') || 'brak'})`;
  const partial = key !== undefined || typeof binding !== 'string';
  if (partial && f.kind !== 'amounts') return `„${typeof binding === 'string' ? binding : field}”: część pola (jedna ilość, only, without) ma tylko pole kosztu / ilości (amounts), a „${field}” jest innego rodzaju`;
  if (!partial || !variables || !variableOf) return null;
  const known = Object.keys(variables[variableOf(field) ?? '']?.values ?? {});
  if (!known.length) return null;
  const keys = key !== undefined ? [key] : typeof binding === 'string' ? [] : [...(binding.only ?? []), ...(binding.without ?? [])];
  const unknown = keys.filter((k) => !known.includes(k));
  return unknown.length ? `pole „${field}” nie ma wartości ${unknown.map((k) => `„${k}”`).join(', ')} (słownik: ${known.join(', ')})` : null;
}

/** Effect parameter kinds that name a game variable (`variable`). */
export const VARIABLE_PARAM_KINDS: readonly EffectParamKind[] = ['choice', 'choices', 'amounts', 'options'];

/** `{param}` placeholders of an effect text. */
export const EFFECT_PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/** A conditional part of an effect graphic: `[param ...]` or `[param=value ...]`. */
export const GRAPHIC_CONDITION_RE = /\[\s*([A-Za-z_][A-Za-z0-9_-]*)(?:=([^\s\[\]]+))?\s+([^\[\]]*)\]/g;

const EFFECT_PARAM_LABELS: Record<EffectParamKind, string> = {
  number: 'liczba',
  text: 'tekst',
  flag: 'przełącznik',
  choice: 'wybór',
  choices: 'kilka wyborów',
  amounts: 'ilości',
  options: 'warianty ilości',
};
export const effectParamKindLabel = (kind: EffectParamKind): string => EFFECT_PARAM_LABELS[kind];

/**
 * A parameter of an effect type: a number, text, flag, one value (`choice`) or several values
 * (`choices`) of a game variable, amounts of its values (`amounts`), or alternatives of amounts
 * (`options`, shown joined with „ / ”).
 */
export const GameEffectParamSchema = z
  .strictObject({
    id: gameFieldId.refine((s) => s !== 'type', { message: '„type” jest zarezerwowane (rodzaj efektu)' }),
    label: gameLabel,
    kind: z.enum(EFFECT_PARAM_KINDS, { error: `rodzaj parametru: jeden z ${EFFECT_PARAM_KINDS.join(', ')}` }),
    variable: z.string().regex(GAME_ID_RE, 'identyfikator słownika: małe litery, cyfry, _ lub -').optional(),
    /** Used when an effect leaves the parameter out. */
    default: z.unknown().optional(),
  })
  .superRefine((p, ctx) => {
    if (VARIABLE_PARAM_KINDS.includes(p.kind) && p.variable === undefined) ctx.addIssue({ code: 'custom', path: ['variable'], message: `parametr „${p.kind}” potrzebuje słownika gry (variable)` });
    if (!VARIABLE_PARAM_KINDS.includes(p.kind) && p.variable !== undefined) ctx.addIssue({ code: 'custom', path: ['variable'], message: 'słownik (variable) mają tylko parametry choice, choices, amounts i options' });
  });

/** An effect type of a game: its parameters and its text (Polish, `{param}` placeholders, `:icon:` markup). */
export const GameEffectSchema = z
  .strictObject({
    label: gameLabel,
    params: z.array(GameEffectParamSchema).default([]),
    /** Rich text with `{param}` placeholders (default: the label and every parameter). */
    text: z.string({ error: 'musi być tekstem' }).max(500, 'najwyżej 500 znaków').optional(),
    /** The effect as icons and numbers (docs/studio.md, „Grafika efektu”). */
    graphic: z.string({ error: 'musi być tekstem' }).max(500, 'najwyżej 500 znaków').optional(),
  })
  .superRefine((e, ctx) => {
    const ids = new Map<string, number>();
    e.params.forEach((p, i) => {
      if (ids.has(p.id)) ctx.addIssue({ code: 'custom', path: ['params', i, 'id'], message: `parametr „${p.id}” występuje dwa razy (także params[${ids.get(p.id)}])` });
      ids.set(p.id, i);
    });
    for (const m of (e.text ?? '').matchAll(EFFECT_PLACEHOLDER_RE)) {
      if (!ids.has(m[1]!)) ctx.addIssue({ code: 'custom', path: ['text'], message: `tekst używa „{${m[1]}}”, a efekt nie ma takiego parametru (parametry: ${[...ids.keys()].join(', ') || 'brak'})` });
    }
    const graphic = e.graphic ?? '';
    const used = [...graphic.matchAll(EFFECT_PLACEHOLDER_RE), ...graphic.matchAll(GRAPHIC_CONDITION_RE)].map((m) => m[1]!);
    for (const name of new Set(used)) {
      if (!ids.has(name)) ctx.addIssue({ code: 'custom', path: ['graphic'], message: `grafika używa „${name}”, a efekt nie ma takiego parametru (parametry: ${[...ids.keys()].join(', ') || 'brak'})` });
    }
    if (/[[\]]/.test(graphic.replace(GRAPHIC_CONDITION_RE, ''))) ctx.addIssue({ code: 'custom', path: ['graphic'], message: 'warunek w grafice to „[parametr …]” albo „[parametr=wartość …]”, bez zagnieżdżania' });
  });

export const GameSchema = z
  .strictObject({
    name: gameLabel,
    description: z.string().optional(),
    /** A third-party game (e.g. cards of a published game): it is never published. */
    private: z.boolean().default(false),
    /** Looks of the whole game, the first is the default (omitted: one style, `podstawowy`). */
    styles: z.record(styleId, GameStyleSchema).optional(),
    /** Expansions of the game: id -> label. Types and cards join one with `set: expansion:<id>`. */
    expansions: z.record(z.string().max(40, 'najwyżej 40 znaków').regex(GAME_ID_RE, 'identyfikator dodatku: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera'), GameExpansionSchema).default({}),
    variables: z.record(z.string().regex(GAME_ID_RE, 'identyfikator zmiennej: małe litery bez polskich znaków, cyfry, _ lub -'), GameVariableSchema).default({}),
    /** Effect types the `effects` fields of cards use: id -> label, params, text. */
    effects: z.record(z.string().max(40, 'najwyżej 40 znaków').regex(GAME_ID_RE, 'identyfikator efektu: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera'), GameEffectSchema).default({}),
    types: z.array(GameTypeSchema).default([]),
  })
  .superRefine((g, ctx) => {
    const styleIds = g.styles === undefined ? [DEFAULT_STYLE.id] : Object.keys(g.styles);
    if (!styleIds.length) ctx.addIssue({ code: 'custom', path: ['styles'], message: 'gra potrzebuje co najmniej jednego stylu' });
    const ids = new Map<string, number>();
    g.types.forEach((t, i) => {
      if (ids.has(t.id)) ctx.addIssue({ code: 'custom', path: ['types', i, 'id'], message: `typ „${t.id}” występuje dwa razy (także types[${ids.get(t.id)}])` });
      ids.set(t.id, i);
      const expansion = setExpansion(t.set);
      if (expansion !== null && !Object.hasOwn(g.expansions, expansion)) {
        ctx.addIssue({ code: 'custom', path: ['types', i, 'set'], message: `gra nie ma dodatku „${expansion}” (dodatki: ${Object.keys(g.expansions).join(', ') || 'brak'})` });
      }
      for (const [style, ref] of Object.entries(t.designs)) {
        if (!styleIds.includes(style)) ctx.addIssue({ code: 'custom', path: ['types', i, 'designs', style], message: `gra nie ma stylu „${style}” (style: ${styleIds.join(', ')})` });
        const variableOf = (field: string) => t.fields.find((f) => f.id === field)?.variable;
        for (const [slot, binding] of Object.entries(ref.bind ?? {})) {
          // Unknown fields and kinds were reported by the type; here the dictionary keys.
          if (bindingProblem(t.fields, binding)) continue;
          const problem = bindingProblem(t.fields, binding, g.variables, variableOf);
          if (problem) ctx.addIssue({ code: 'custom', path: ['types', i, 'designs', style, 'bind', slot], message: problem });
        }
      }
      t.fields.forEach((f, j) => {
        if (f.variable !== undefined && !Object.hasOwn(g.variables, f.variable)) {
          ctx.addIssue({ code: 'custom', path: ['types', i, 'fields', j, 'variable'], message: `nie ma zmiennej „${f.variable}” (zmienne: ${Object.keys(g.variables).join(', ') || 'brak'})` });
        }
      });
      for (const [target, variable] of Object.entries(t.colorBy)) {
        if (!Object.hasOwn(g.variables, variable)) ctx.addIssue({ code: 'custom', path: ['types', i, 'colorBy', target], message: `nie ma zmiennej „${variable}”` });
      }
    });
    for (const [id, v] of Object.entries(g.variables)) {
      for (const [key, value] of Object.entries(v.values)) {
        for (const name of Object.keys(value)) {
          if (name !== 'label' && name !== 'color' && name !== 'icon' && !CSS_VAR_RE.test(name)) {
            ctx.addIssue({ code: 'custom', path: ['variables', id, 'values', key, name], message: 'nazwa atrybutu (zmiennej CSS): litery, cyfry, _ lub - (bez --)' });
          }
        }
      }
    }
    for (const [eid, effect] of Object.entries(g.effects)) {
      effect.params.forEach((p, j) => {
        const at = ['effects', eid, 'params', j];
        if (p.variable !== undefined && !Object.hasOwn(g.variables, p.variable)) {
          ctx.addIssue({ code: 'custom', path: [...at, 'variable'], message: `nie ma słownika „${p.variable}” (słowniki: ${Object.keys(g.variables).join(', ') || 'brak'})` });
          return;
        }
        if (p.default === undefined || p.default === null) return;
        const r = effectParamValue(g.variables, p, p.default);
        for (const problem of r.problems) ctx.addIssue({ code: 'custom', path: [...at, 'default'], message: problem });
      });
    }
  })
  .transform((g): GameDef => {
    const styles: Record<string, GameStyle> = g.styles === undefined ? { [DEFAULT_STYLE.id]: { label: DEFAULT_STYLE.label } } : Object.fromEntries(Object.entries(g.styles).map(([id, s]) => [id, { label: s.label ?? id }]));
    const first = Object.keys(styles)[0]!;
    const types = g.types.map(({ design, designs: refs, ...t }): GameType => {
      const all: [string, { design: string; bind?: Record<string, Binding> }][] = Object.entries(refs);
      if (design !== undefined && refs[first] === undefined) all.unshift([first, { design }]);
      return {
        ...t,
        designs: Object.fromEntries(all.map(([s, r]) => [s, r.design])),
        bindings: Object.fromEntries(all.map(([s, r]) => [s, withLegacySlots(r.bind ?? {}, t.fields)])),
      };
    });
    const expansions = Object.fromEntries(Object.entries(g.expansions).map(([id, e]) => [id, { ...e, label: e.label ?? id }]));
    return { name: g.name, ...(g.description !== undefined ? { description: g.description } : {}), private: g.private, styles, expansions, variables: g.variables, effects: g.effects, types };
  });

export type GameInput = z.input<typeof GameSchema>;
/**
 * A card type as parsed: `designs` (style -> template id, the old `design` already moved into
 * it) and `bindings` (style -> slot -> binding; legacy `fields[].slot` already merged in).
 */
export type GameType = Omit<z.output<typeof GameTypeSchema>, 'design' | 'designs'> & {
  designs: Record<string, string>;
  bindings: Record<string, Record<string, Binding>>;
};

/** The bindings of a style plus the legacy `fields[].slot` of slots it does not bind yet. */
function withLegacySlots(bind: Record<string, Binding>, fields: readonly { id: string; slot?: string }[]): Record<string, Binding> {
  const out = { ...bind };
  for (const f of fields) if (f.slot !== undefined && !Object.hasOwn(out, f.slot)) out[f.slot] = f.id;
  return out;
}
export type GameField = z.output<typeof GameFieldSchema>;
export type GameVariable = z.output<typeof GameVariableSchema>;
export type GameValue = z.output<typeof GameValueSchema>;
export type GameEffect = z.output<typeof GameEffectSchema>;
export type GameEffectParam = z.output<typeof GameEffectParamSchema>;
export interface GameStyle {
  label: string;
}
/** A validated game: every style has a label, the first style is the default. */
export interface GameDef {
  name: string;
  description?: string;
  private: boolean;
  styles: Record<string, GameStyle>;
  /** Expansion id -> label (the type and card set `expansion:<id>`). */
  expansions: Record<string, { label: string; variants?: NonNullable<z.output<typeof GameExpansionSchema>['variants']> }>;
  variables: Record<string, GameVariable>;
  /** Effect types (empty when the game has none). */
  effects: Record<string, GameEffect>;
  types: GameType[];
}

/* ------------------------------------------------------------------ structured card values */

const isPlainValue = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBlank = (v: unknown) => v === undefined || v === null || v === '';

/** A count written as a number or numeric text; NaN otherwise. */
function countOf(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return Number(v);
  return NaN;
}

/**
 * Amounts of a card (`{coin: 1, wood: 2}`) checked against a variable: known value keys,
 * whole counts; zero counts are left out (the map is sparse). Problems in Polish.
 */
export function amountsValue(variable: GameVariable | undefined, value: unknown): { value?: Record<string, number>; problems: string[] } {
  if (!isPlainValue(value)) return { problems: ['podaj ilości jako pary wartość: liczba (np. drewno: 2)'] };
  const keys = Object.keys(variable?.values ?? {});
  const out: Record<string, number> = {};
  const problems: string[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (variable && !keys.includes(key)) {
      problems.push(`nieznana wartość „${key}” (słownik: ${keys.join(', ')})`);
      continue;
    }
    if (isBlank(raw)) continue;
    const n = countOf(raw);
    if (!Number.isInteger(n) || n < 0 || n > 999) problems.push(`„${key}”: ilość musi być liczbą całkowitą od 0 do 999`);
    else if (n > 0) out[key] = n;
  }
  return problems.length ? { problems } : { value: out, problems };
}

/** One effect parameter value, normalised (numeric text becomes a number, …). Problems in Polish. */
export function effectParamValue(variables: Record<string, GameVariable>, param: Pick<GameEffectParam, 'kind' | 'variable'>, value: unknown): { value?: unknown; problems: string[] } {
  const variable = param.variable === undefined ? undefined : variables[param.variable];
  const keys = Object.keys(variable?.values ?? {});
  const oneOf = (v: unknown) => typeof v === 'string' && keys.includes(v);
  switch (param.kind) {
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(value) ? Number(value.replace(',', '.')) : NaN;
      return Number.isFinite(n) ? { value: n, problems: [] } : { problems: ['musi być liczbą'] };
    }
    case 'text':
      return typeof value === 'string' || typeof value === 'number' ? { value: String(value), problems: [] } : { problems: ['musi być tekstem'] };
    case 'flag':
      return typeof value === 'boolean' ? { value, problems: [] } : { problems: ['musi być true albo false'] };
    case 'choice':
      return oneOf(value) ? { value, problems: [] } : { problems: [`wybierz jedną z wartości: ${keys.join(', ')}`] };
    case 'choices': {
      const list = Array.isArray(value) ? value : [value];
      return list.every(oneOf) ? { value: list, problems: [] } : { problems: [`wybierz wartości spośród: ${keys.join(', ')}`] };
    }
    case 'amounts':
      return amountsValue(variable, value);
    case 'options': {
      if (!Array.isArray(value)) return { problems: ['podaj listę wariantów ilości (np. [{kamien: 1}, {drewno: 1}])'] };
      const out: Record<string, number>[] = [];
      const problems: string[] = [];
      value.forEach((option, i) => {
        const r = amountsValue(variable, option);
        problems.push(...r.problems.map((p) => `wariant ${i + 1}: ${p}`));
        if (r.value && Object.keys(r.value).length) out.push(r.value);
      });
      return problems.length ? { problems } : { value: out, problems };
    }
  }
}

/**
 * An effect list of a card (`[{type: produce, options: […]}, …]`) checked against the game's
 * effect types: known types and parameters, values of the right kind. Each effect is written
 * `type` first, then its parameters in the type's order; empty parameters are left out.
 * `missing`: parameters without a value or a default (the card is kept).
 */
export function effectsValue(game: Pick<GameDef, 'variables' | 'effects'>, value: unknown): { value?: Record<string, unknown>[]; problems: string[]; missing: string[] } {
  if (!Array.isArray(value)) return { problems: ['podaj listę efektów'], missing: [] };
  const types = Object.keys(game.effects);
  const out: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const missing: string[] = [];
  value.forEach((item, i) => {
    const at = `efekt ${i + 1}`;
    if (!isPlainValue(item) || typeof item.type !== 'string') {
      problems.push(`${at}: brak rodzaju efektu (type)`);
      return;
    }
    const def = game.effects[item.type];
    if (!def) {
      problems.push(`${at}: nieznany rodzaj efektu „${item.type}” (efekty gry: ${types.join(', ') || 'brak'})`);
      return;
    }
    const where = `${at} (${def.label})`;
    const ids = def.params.map((p) => p.id);
    for (const key of Object.keys(item)) {
      if (key !== 'type' && !ids.includes(key)) problems.push(`${where}: nieznany parametr „${key}” (parametry: ${ids.join(', ') || 'brak'})`);
    }
    const effect: Record<string, unknown> = { type: item.type };
    for (const p of def.params) {
      const raw = item[p.id];
      if (isBlank(raw) || (Array.isArray(raw) && !raw.length)) {
        if (p.default === undefined && p.kind !== 'flag') missing.push(`${where}: ${p.label}: brak wartości`);
        continue;
      }
      const r = effectParamValue(game.variables, p, raw);
      problems.push(...r.problems.map((m) => `${where}: ${p.label}: ${m}`));
      const v = r.value;
      if (v === undefined || (Array.isArray(v) && !v.length) || (isPlainValue(v) && !Object.keys(v).length)) continue;
      effect[p.id] = v;
    }
    out.push(effect);
  });
  return problems.length ? { problems, missing } : { value: out, problems, missing };
}

/** The default style of a game (its first). */
export const defaultStyle = (game: Pick<GameDef, 'styles'>): string => Object.keys(game.styles)[0] ?? DEFAULT_STYLE.id;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A game as written in the old format (no `styles`, a `design` per type) in the current one:
 * `styles: {podstawowy: {label: Podstawowy}}` and each `design` moved into `designs` of the
 * default style, keys in place; legacy `fields[].slot` moved into the `bind` of every style
 * with a design. Anything else is kept as written (validation reports it).
 */
export function migrateGameRaw(raw: unknown): { raw: unknown; changed: boolean } {
  if (!isPlainObject(raw)) return { raw, changed: false };
  let changed = false;
  const out: Record<string, unknown> = {};
  const hasStyles = raw.styles !== undefined;
  const first = isPlainObject(raw.styles) && Object.keys(raw.styles).length ? Object.keys(raw.styles)[0]! : DEFAULT_STYLE.id;
  const addStyles = () => {
    if (hasStyles || Object.hasOwn(out, 'styles')) return;
    out.styles = { [DEFAULT_STYLE.id]: { label: DEFAULT_STYLE.label } };
    changed = true;
  };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'variables' || key === 'types') addStyles();
    if (key === 'types' && Array.isArray(value)) {
      out.types = value.map((t) => {
        if (!isPlainObject(t)) return t;
        let type = t;
        if (typeof t.design === 'string') {
          changed = true;
          type = {};
          for (const [k, v] of Object.entries(t)) {
            if (k === 'designs') continue;
            if (k !== 'design') type[k] = v;
            else type.designs = { [first]: v, ...(isPlainObject(t.designs) ? Object.fromEntries(Object.entries(t.designs).filter(([s]) => s !== first)) : {}) };
          }
        }
        const migrated = migrateLegacySlots(type);
        if (migrated !== type) changed = true;
        return migrated;
      });
    } else out[key] = value;
  }
  addStyles();
  return { raw: out, changed };
}

/**
 * A type with legacy `fields[].slot` in the current format: each slot goes into the `bind` of
 * every style that has a design (a slot that style already binds keeps its binding), and the
 * fields lose `slot`. Without any design the slots stay (no style to bind them in yet). The
 * same object when nothing changes.
 */
function migrateLegacySlots(type: Record<string, unknown>): Record<string, unknown> {
  const fields = Array.isArray(type.fields) ? type.fields : [];
  const slotted = fields.filter((f): f is Record<string, unknown> => isPlainObject(f) && typeof f.slot === 'string' && typeof f.id === 'string');
  if (!slotted.length || !isPlainObject(type.designs)) return type;
  const styles = Object.entries(type.designs).filter(([, v]) => designRef(v).design !== undefined);
  if (!styles.length) return type;
  const designs: Record<string, unknown> = {};
  for (const [style, value] of Object.entries(type.designs)) {
    const ref = designRef(value);
    if (ref.design === undefined) {
      designs[style] = value;
      continue;
    }
    const bind: Record<string, unknown> = { ...(ref.bind ?? {}) };
    for (const f of slotted) if (!Object.hasOwn(bind, f.slot as string)) bind[f.slot as string] = f.id;
    designs[style] = isPlainObject(value) ? { ...value, bind } : { design: ref.design, bind };
  }
  return {
    ...type,
    designs,
    fields: fields.map((f) => {
      if (!isPlainObject(f) || !Object.hasOwn(f, 'slot')) return f;
      const { slot: _slot, ...rest } = f;
      return rest;
    }),
  };
}

/** Polish messages for zod's built-in checks (types, enums, missing keys) of the game schema. */
const GAME_ERROR_MAP = z.locales.pl().localeError;

/** Validates a game definition; problems as `path: message` lines in Polish. */
export function parseGame(raw: unknown): { ok: true; game: GameDef } | { ok: false; problems: string[] } {
  const r = GameSchema.safeParse(raw, { error: GAME_ERROR_MAP });
  if (r.success) return { ok: true, game: r.data };
  return { ok: false, problems: r.error.issues.map((i) => `${i.path.length ? i.path.join('.') : 'gra'}: ${i.message}`) };
}

/** Deck id of a card type (its cards, shared by every style); before styles also its template id. */
export const typeAssetId = (game: string, type: string): string => `${game}-${type}`;

/** Template id of a card type compiled in one style. */
export const typeStyleAssetId = (game: string, type: string, style: string): string => `${game}-${type}-${style}`;
