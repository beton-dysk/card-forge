/**
 * zod schemas for templates (templates/<id>/template.yaml), decks (decks/<id>/deck.yaml),
 * icon metrics (icons.yaml) and the shared font registry (fonts/fonts.yaml).
 * Geometry is in millimetres, font sizes in points. See docs/design.md.
 */
import { z } from 'zod';

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ICON_RE = /^[a-z][a-z0-9_-]*$/;

/** Card keys with a fixed meaning; templates cannot use them as data fields. */
export const RESERVED_CARD_KEYS = ['id', 'count', 'vars', 'back'] as const;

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
};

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
};

/** `{field}` placeholders in an image layer `src`, replaced with card values. */
export const SRC_PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/** Field names used as `{field}` placeholders in an image `src`, in order, without duplicates. */
export function srcPlaceholders(src: string): string[] {
  return [...new Set([...src.matchAll(SRC_PLACEHOLDER_RE)].map((m) => m[1]!))];
}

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

export const LAYER_TYPES = ['image', 'text', 'richtext', 'art', 'icon', 'badge', 'row'] as const;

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
    const kw = t.styles['keyword'];
    if (kw && (kw.lineHeight !== undefined || kw.paragraphSpacing !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['styles', 'keyword'], message: 'the keyword style is inline: lineHeight and paragraphSpacing are not allowed' });
    }
  });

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

/* ------------------------------------------------------------------ cards and decks */

export const RowItemSchema = z.union([
  z.string(),
  z.number(),
  z.strictObject({ icon: iconName.optional(), value: z.union([z.string(), z.number()]).optional() }),
]);

export const FieldValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(RowItemSchema)]);

export const CardSchema = z.looseObject({
  id: z.string().regex(ID_RE, 'must start with a letter (letters, digits, _ or -)'),
  count: z.number().int().min(0).default(1),
  vars: z.record(varName, varValue).optional(),
  /** This card's back (overrides the deck `back`): a template id or an image path. */
  back: z.string().min(1).optional(),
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
        if (!r.success) ctx.addIssue({ code: 'custom', path: ['cards', i, key], message: 'field values must be text, numbers, booleans or lists' });
      }
    });
  });

export type CardDef = z.output<typeof CardSchema>;
export type DeckDef = z.output<typeof DeckSchema>;
export type FieldValue = z.output<typeof FieldValueSchema>;
export type RowItem = z.output<typeof RowItemSchema>;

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
