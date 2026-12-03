# card-forge design

card-forge turns a card design into a fillable component. A **template** describes the
frame graphics and named slots (text, rich text with inline icons, art, icons, badges,
rows of badges). A **deck** fills the slots with data. Cards scale as one picture and
text shrinks to fit its box, deterministically, at every render size.

Stack: TypeScript (strict), Vite, vanilla custom elements, zod, yaml, Vitest. Node 22+.

## 1. Templates

A template is `templates/<id>/template.yaml` plus its assets. Geometry is in
millimetres, font sizes in points.

| Key | Meaning | Default |
|---|---|---|
| `size` | `{width, height}`: trim size, mm | `63 × 88` |
| `bleed` | bleed around the trim, mm | `3` |
| `safe` | safe-area inset from the trim, mm | `3` |
| `radius` | trim corner radius, mm | `3` |
| `fonts` | `[{family, src?, weight, style}]` | `[]` |
| `styles` | named text styles | `{}` |
| `vars` | CSS custom properties with defaults (`accent: "#c4572a"` → `--accent`), overridable per card | `{}` |
| `varsBy` | var presets chosen by a card field value: `{<field>: {<value>: {<var>: <value>}}}` (see below) | `{}` |
| `layers` | drawn back to front | required |
| `reference` | picture of the source card for the debug overlay: `src` or `{src, box, opacity}` | none |

**Fonts.** OFL fonts only. Without `src`, the family comes from the shared registry
`fonts/fonts.yaml` (an `@fontsource/*` package, always with the `latin` and `latin-ext`
subsets so Polish diacritics ąćęłńóśźż render in the chosen face). With `src`, a `.woff2`
file next to the template or under `fonts/` is used; its `OFL.txt`/`LICENSE` must sit in
the same directory (the loader warns otherwise). Styles refer to fonts by family name.

**Styles.** `{font, weight, size (pt), lineHeight (× size), color, align, letterSpacing (em),
transform, italic, paragraphSpacing (em)}`. The style named `keyword` is applied inline to
`[[...]]` markup (no `lineHeight` or `paragraphSpacing`; `size` is optional).

**Layers.** Common keys:

- `id`: label for debug mode and reports (default `<type>-<index>`),
- `box: [x, y, w, h]`: mm relative to the trim top-left; negative or oversized boxes reach into the bleed,
- `rotate` (deg), `opacity` (0..1),
- `when`: a card field that must be present for the layer to be drawn,
- `optional: true`: the layer's field may be missing without being reported.

| Type | Keys |
|---|---|
| `image` | `src` (relative to the template; `{field}` placeholders allowed, see below), `fit: cover\|contain\|fill`; SVGs are inlined (`inline: false` to opt out) so they can use the card's CSS vars |
| `text` | `field`, `style`, `align`, `valign: top\|middle\|bottom`, `fit: {mode: shrink\|none, min (pt)}`, `maxLines`; plain text, newlines kept |
| `richtext` | as `text`, with markup (§3) |
| `art` | `field` → image path from the deck, `fit`, `focus: [x, y]` in 0..1 |
| `icon` | `field` (icon name from the card) or fixed `name`, `color` |
| `badge` | icon (`icon` fixed or `iconField`) with the value of `field` centred on it, value `style`, icon `color` |
| `row` | list `field` → repeated icons/badges; `icon` (fixed, items become values), `itemSize`, `gap`, `align: start\|center\|end`, `direction: horizontal\|vertical`, value `style`, `color`, `plate` |

Row items in card data: `bolt` (icon), `wire|2` (badge), `{icon: wire, value: 2}`, or plain
values when the layer has a fixed `icon`.

**Row plate.** `plate: {color, radius, padding, stroke?, strokeWidth?}` (lengths in mm;
`radius` and `padding` default to 0, `strokeWidth` to 0.25 when `stroke` is set) draws a
background behind the items that are actually present, grown by `padding` on every side.
The items keep their positions; the plate follows the row's `align` along the main axis and
is centred across it, so a vertical cost column with 2 icons gets a shorter plate than one
with 5. An empty row draws neither items nor plate. The plate is laid out in mm like
everything else, so it looks the same at every render size.

**Field-driven vars.** `varsBy` picks var presets from a card field:

```yaml
vars: { accent: "#888", band: "#fff" }
varsBy:
  category:
    military: { accent: "#b33", band: "#fdd" }
    science: { accent: "#3a3" }
```

Precedence: template `vars` < `varsBy` presets < the card's `vars`. With several `varsBy`
fields, later ones win. A field value without a preset (or a list) falls back to the
template vars and adds a warning to the render report; an absent field adds nothing.
`varsBy` fields count as used fields but are never required. Preset vars must be declared in
the template's `vars` (`validateDeck` reports `varsBy.<field>.<value>.<var>` otherwise).

**Image placeholders.** An image layer `src` may contain `{field}` placeholders, filled in
from the card: `src: frames/{category}.svg`. The loader preloads every file matching the
pattern (a placeholder matches one path segment, never `/`), so rendering stays synchronous.
Placeholder fields are required unless the layer has `when` or `optional`; their values must
be text or numbers without `/`. A value with no matching file is reported by `validateDeck`
(`image not found: templates/<id>/frames/<value>.svg`) and as a render warning, and the layer
is skipped. Reserved card keys (`id`, `count`, `vars`, `back`) cannot be placeholders.

**Fields.** The fields a template uses are derived from its layers (and its `varsBy`). A field
is required when a layer uses it without `when` and without `optional`. Missing means absent, `null`, `""`,
`false` or an empty list; `0` is present.

## 2. Icons

`icons/<name>.svg` (global) and `templates/<id>/icons/<name>.svg` (local; local wins).
Names are lowercase (`[a-z][a-z0-9_-]*`). An optional `icons.yaml` next to the SVGs sets
per-icon metrics:

- `scale` (em, default 1),
- `baseline` (em offset from the text baseline, default -0.14),
- `keepColors` (default false = monochrome: fills and strokes are painted with `currentColor`).

SVGs are sanitised (scripts, event handlers, `foreignObject` removed) and inlined; ids are
prefixed per instance so gradients do not collide.

## 3. Rich text markup

A small deterministic parser (not Markdown):

| Markup | Result |
|---|---|
| `**bold**`, `*italic*` | emphasis (nestable) |
| `[[keyword]]` | the template's `keyword` style |
| `:icon:` | inline icon |
| `:icon\|label:` | inline badge (label centred on the icon) |
| blank line | new paragraph |
| single newline | line break |
| `~` | non-breaking space |
| `\x` | literal `x` (`\*`, `\[`, `\:`, `\~`, `\\`, ...) |

`*` and `**` open only before a non-space and close only after one, so `2 * 3 * 4` stays
literal; unclosed markers stay literal; markers never cross paragraphs. Icon names must
start with a lowercase letter, so `12:30:00` stays text.

**Gluing.** An inline icon or badge must never be separated by a line break from the word
or punctuation it touches. Every run of non-whitespace that contains an icon
(`przeciwnika:eye:,`, `2:bolt:`, `(:eye:/:bolt:)`) is wrapped in a `white-space: nowrap`
span. Non-breaking spaces (`~`) glue too. Text uses `hyphens: auto` with the deck's `lang`
(default `pl`).

## 4. Scaling

The card root is a size container (`container-type: inline-size`) with the aspect ratio of
the rendered area. Inside it one custom property drives every length:

    --mm: calc(100cqw / <total width in mm for the mode>)

Every box, font size (1 pt = 0.352778 mm), radius and stroke is `calc(var(--mm) * n)`, so a
card looks proportionally identical at 120 px wide and at 300 DPI (744 px trim width).

## 5. Text fitting

`fit.mode: shrink` (the default) searches the largest scale factor in `[min/size, 1]`
(`min` defaults to 60% of the style size) at which the content fits its box: binary search,
8 steps after checking 1 and the minimum. "Fits" means the line boxes stay inside the box,
no glyph run sticks out horizontally, and `maxLines` (if set) holds.

Measurement happens offscreen at a canonical scale of 10 px/mm, on a clone of the slot with
the card's vars, so the result does not depend on the render size. It is stored as a
unitless `--fit` on the slot (`font-size: calc(var(--mm) * size * var(--fit))`) and holds at
any size; line breaks are the same at 300 and 600 px. Results are cached by content.

If the text does not fit even at `min`, the slot gets `data-overflow`, a console warning is
printed and the slot is listed in the render report. `fit.mode: none` keeps the size and
only reports overflow.

## 6. Readiness and report

Rendering returns a `ready` promise. It resolves after the fonts (FontFace API), the images
(`img.decode()`) and text fitting, with a report:

```ts
{ template, card, overflows: [{layer, field}], missingFields, unknownFields, missingIcons, warnings }
```

Exporters and tests wait for it. While fitting, text slots are hidden (`data-fitting`).

## 7. Modes

| Mode | Area | Use |
|---|---|---|
| `trim` | the trim, clipped with `radius` | UI |
| `bleed` | the whole bleed area | print |
| `debug` | bleed area + trim (pink), safe (blue dashed) and bleed (dotted) outlines, labelled slot boxes, overflowing slots in red, the `reference` picture overlaid with adjustable opacity | authoring |

## 8. API

```ts
import { renderCard, defineCfCard, loadTemplate, loadDeck, validateDeck } from './src/index.ts';
import { library } from './src/browser-library.ts';

const deck = await loadDeck(library, 'demo');
const template = await loadTemplate(library, deck.template);
const { element, ready } = renderCard(template, deck.cards[0], { mode: 'trim', lang: deck.lang, resolveAsset: deck.resolveAsset });
// A back template with the card's data: unused fields are not reported, card vars are not applied.
renderCard(backTemplate, deck.cards[0], { back: true });
container.append(element);
const report = await ready;

defineCfCard();
const el = document.createElement('cf-card');
Object.assign(el, { template, card: deck.cards[0], mode: 'debug', referenceOpacity: 0.4, resolveAsset: deck.resolveAsset });
// el.back = true renders the template as the card's back
// attributes: mode, reference-opacity, lang; el.ready -> report; event "cf-ready"
```

YAML is validated with zod. Errors name the file, the field path and the message, e.g.
`templates/x/template.yaml: layers[3].box: must be [x, y, width, height] in mm`.
`validateDeck` checks cards against the fields the template uses (missing, unknown, wrong
type), missing art and placeholder images, unknown icons, unknown vars and `varsBy` presets
with undeclared vars. Given the back templates (`loadBackTemplates`), it checks every card's
back too (see §9). For decks with styles see §9.

## 9. Decks

`decks/<id>/deck.yaml`:

```yaml
template: demo-equipment   # template id
lang: pl                   # hyphenation language (default pl)
defaults: { type: Wyposażenie, vars: { accent: "#c4572a" } }
back: back.png             # template id or image path (optional)
cards:
  - { id: kabel, count: 2, name: Kabel, text: "Zyskaj :bolt:.", art: art/coil.svg, vars: { accent: "#2f7d6d" } }
```

Art lives in `decks/<id>/art/`. Card ids are unique; `count` defaults to 1.

### Backs

`back` is a template id (`templates/<back>/template.yaml` exists) or an image path relative
to the deck directory (or a URL). It can be set at three levels; the most specific wins:

```yaml
back: back.png               # the deck's back
defaults: { back: age-back } # overrides the deck's back for every card
cards:
  - { id: a, name: A, age: I }                        # age-back
  - { id: g, name: Guild, age: III, back: guild.png } # its own back
```

`{style}` is allowed at every level. `back` is a reserved card key (not a data field).

A back template is rendered **with the card's data**, so one back template can show e.g.
the card's `age`, or pick colours with `varsBy`. Fields the back template does not use are
ignored; fields it requires must be in the card (`cards[1].age (b): missing required field
(back template age-back)`). The card's own `vars` are meant for its front and are not
applied to the back; the back template's `vars` and `varsBy` are. `validateDeck(lib, deck,
template, backs)` with `backs = await loadBackTemplates(lib, deck)` checks backs (a back that
is neither a template nor an image is reported); `loadDeckWithTemplate` always does.

Exporters treat backs that render identically as one: an image back is one back; a template
back is one back per distinct set of values of the fields it uses. See docs/authoring.md
(Exporting) for the files written.

### Styles

A deck can be rendered in several visual styles, each with its own template and art:

```yaml
styles:                       # first key = default style
  basic: { template: x-basic, label: Podstawowy }
  neotokyo: { template: x-neotokyo, label: NeoTokyo }
  anime: { template: x-anime, label: Anime }
defaultStyle: neotokyo        # optional, default: the first key
back: back-{style}.png        # template id or image path, {style} allowed
cards:
  - { id: kebab, name: Kebab, art: "art/{style}/kebab.png" }
```

- Style ids follow the card id rule (start with a letter; letters, digits, `_`, `-`).
  `label` (default: the id) is shown in the style switcher.
- With `styles`, the top-level `template` is optional; when present it is the fallback for
  styles without their own `template`. A deck needs `template`, `styles`, or both.
- `{style}` in asset paths (card values passed to `resolveAsset`, i.e. art, and `back`) is
  replaced with the active style id. A path that has no file after the replacement is
  reported as missing art, like any other. Decks without `styles` never replace `{style}`.
- The cards (fields, counts, vars) are shared by all styles; only the template, the art and
  the back change.

Loader API:

```ts
const deck = await loadDeck(library, 'kebab', { style: 'anime' }); // default: defaultStyle
deck.style;      // 'anime' (null for a deck without styles)
deck.styles;     // [{ id, label, template }] in file order ([] without styles)
deck.template;   // template id of the active style
deck.back;       // the deck's back (defaults.back, else back) with {style} replaced
deck.backOf(card); // a card's back with {style} replaced
resolveBack(library, deck, 'age-back'); // { kind: 'template', id } | { kind: 'image', path, url } | null
deck.resolveAsset('art/{style}/kebab.png'); // URL of decks/kebab/art/anime/kebab.png
const other = withStyle(library, deck, 'basic'); // same deck, another style

validateDeck(library, deck, template);                                  // active style
validateDeck(library, deck, await loadStyleTemplates(library, deck));   // every style
```

An unknown style, or any style asked of a deck without styles, throws. For a deck with
styles, validation problems start with the style: `[anime] cards[2].art (kebab): art not
found: decks/kebab/art/anime/kebab.png`. `loadDeckWithTemplate` checks every style.

The gallery shows a style switcher (the labels) on the deck and card pages of a deck with
styles; the style is part of the route, `#/deck/<id>?style=<style>`, and a
`?deck=<id>&style=<style>` link opens the same page. The exporter takes `--style <id>|all`
and writes to `out/<deck>/<style>/<format>/` (see docs/authoring.md).

## 10. Copyright and the private library

Never commit third-party card scans or art. Such material lives in a private library
outside git with the same layout (`templates/`, `decks/`, `icons/`), in the directory given
by `CF_PRIVATE_DIR` (default `./private`, gitignored; on the server
`/share/Container/stacks/ops/card-forge/data`).

- The dev server loads it (`includesPrivate`); private files win over public ones with the same path.
- `vite build` never reads it, and `.dockerignore` keeps it out of the image build context.
- The gallery (dev page) lists only public decks; a private deck opens only with `?deck=<id>` on the dev server.
- Demo content is original.

## 11. Fonts

OFL fonts from `@fontsource/*` packages, registered in `fonts/fonts.yaml`, always with the
`latin-ext` subset. The build only bundles the faces the templates declare and copies each
package's license to `dist/licenses/`.
