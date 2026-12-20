/**
 * zod schemas for templates (templates/<id>/template.yaml), decks (decks/<id>/deck.yaml),
 * icon metrics (icons.yaml) and the shared font registry (fonts/fonts.yaml).
 * Geometry is in millimetres, font sizes in points. See docs/design.md.
 */
import { z } from 'zod';

export const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const ICON_RE = /^[a-z][a-z0-9_-]*$/;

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
 * them, docs/studio.md "Slot bindings"): `amounts` with `from` (and `only` or `without`)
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
    /**
     * Card field with this card's own trim height in mm (default: `size.height`). Layers keep
     * their share of the card: their y and height stretch with it (src/card-size.ts).
     */
    heightField: fieldName.optional(),
    /**
     * Actual-size printing: with `ruler`, the print pages pack these cards by their own size
     * (mixed heights share a page) and carry a 50 mm calibration bar; `hint` is shown to the
     * user next to the print button.
     */
    print: z.strictObject({ ruler: z.boolean().default(false), hint: z.string().min(1).optional() }).optional(),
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
export type Layer = z.output<typeof LayerSchema>;
export type LayerType = Layer['type'];
export type TextStyle = z.output<typeof TextStyleSchema>;
export type Box = z.output<typeof BoxSchema>;
export type RowLayer = z.output<typeof RowLayerSchema>;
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

export type DeckDef = z.output<typeof DeckSchema>;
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

/** `{param}` placeholders of an effect text (used by the studio game schema and structured values). */
export const EFFECT_PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/** A conditional part of an effect graphic: `[param ...]` or `[param=value ...]`. */
export const GRAPHIC_CONDITION_RE = /\[\s*([A-Za-z_][A-Za-z0-9_-]*)(?:=([^\s\[\]]+))?\s+([^\[\]]*)\]/g;
