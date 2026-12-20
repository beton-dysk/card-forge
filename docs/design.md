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
| `structured` | card fields with structured values (amount maps, effect lists) and how they render (see below) | `{}` |
| `heightField` | card field with this card's own trim height in mm (see “Own card size”) | the card is `size` |
| `print` | `{ruler, hint}`: actual-size printing with a calibration bar (see “Own card size”) | grid pages, no bar |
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
- `optional: true`: the layer's field may be missing without being reported,
- `follow: {layer, edges, pad, move}`: stretch or move with another layer's grown box (see
  *Growing boxes* below).

| Type | Keys |
|---|---|
| `image` | `src` (relative to the template; `{field}` placeholders allowed, see below), `fit: cover\|contain\|fill`, `zones` (recolourable areas, see below); SVGs are inlined (`inline: false` to opt out) so they can use the card's CSS vars |
| `text` | `field`, `style`, `align`, `valign: top\|middle\|bottom`, `fit: {mode: shrink\|none, min (pt)}`, `maxLines`, `grow`; plain text, newlines kept |
| `richtext` | as `text`, with markup (§3) |
| `art` | `field` → image path from the deck, `fit`, `focus: [x, y]` in 0..1 |
| `icon` | `field` (icon name from the card) or fixed `name`, `color` |
| `badge` | icon (`icon` fixed or `iconField`) with the value of `field` centred on it, value `style`, icon `color`, `grow` |
| `row` | list `field` → repeated icons/badges; `icon` (fixed, items become values), `itemSize`, `gap`, `align: start\|center\|end`, `direction: horizontal\|vertical`, value `style`, `color`, `plate` |
| `effects` | effect list `field` (see `structured`) drawn as icons and numbers; optional `style` (words), `color`, `size` (largest icon, mm), `align`, `valign` (default centred); wraps and shrinks to the box |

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
is skipped. Reserved card keys (`id`, `count`, `vars`, `back`, `set`) cannot be placeholders.

**Recolourable zones.** One neutral frame can become red, blue or yellow per card. An image
layer lists `zones`, each painted over the image through a mask:

```yaml
vars: { kolor: "#888" }
varsBy:
  kolor:
    niebieski: { kolor: "#1e5bb8" }
    zolty: { kolor: "#e6b800" }
    czerwony: { kolor: "#c62828" }
layers:
  - id: frame
    type: image
    src: frame.png                 # drawn in greys
    box: [-3, -3, 69, 94]
    zones:
      - { mask: masks/band.png, color: "var(--kolor)" }
      - { mask: masks/gem.svg, color: "#fff", blend: normal, opacity: 0.6 }
```

| Zone key | Meaning | Default |
|---|---|---|
| `mask` | png or svg relative to the template directory; a missing file is a load error (`layers[0].zones[0].mask: mask not found: templates/<id>/masks/band.png`) | required |
| `color` | any CSS colour, or `var(--x)` of a template var (so `varsBy` and card `vars` drive it) | required |
| `blend` | `color` keeps the image's light and shade and takes the colour's hue (a grey frame becomes a shaded red one); `multiply` darkens the image with the colour; `normal` paints the colour flat | `color` |
| `maskMode` | `alpha`: where the mask is opaque; `luminance`: where it is white (black-and-white masks without transparency) | `alpha` |
| `opacity` | 0..1 | `1` |

The mask is stretched like the image (`fit`: `cover`, `contain` or `fill`, centred), so a mask
with the same size as the image lines up with it. Zones are painted in order and blend only
with their own image (the layer is an isolated group), never with layers below it. Inside the
mask, transparent parts of the image get the plain colour, so draw the mask over the frame
only. Zones are CSS masks: they look the same in the studio, the embed, `snap` and every export (PNG,
TTS sheets, PDF, where they stay vector). Rendering waits until the masks are loaded. A zone
uses no card field by itself; the field comes in through `varsBy`.

**Growing boxes.** A `text`, `richtext` or `badge` layer with `grow` grows with its content:
the designed `box` is the minimum, `max` the maximum, and text fitting (§5) only shrinks
text that does not fit even at `max`.

```yaml
layers:
  - { id: plate, type: image, src: plate.svg, fit: fill, box: [18, 5, 27, 9], follow: { layer: name } }
  - { id: name, type: text, field: nazwa, style: title, align: center, valign: middle,
      box: [20, 6, 23, 7], grow: { axis: x, max: 55 } }
  - { id: rules, type: richtext, field: efekt, style: body, box: [6, 52, 51, 14],
      grow: { axis: y, max: 30, anchor: end } }
```

| `grow` key | Meaning | Default |
|---|---|---|
| `axis` | `x` (wider, one line as long as it fits), `y` (taller, wrapped at the box width), `both` (wider first, then taller at that width) | `x` |
| `max` | largest size in mm: a number (for `both`: both axes) or `[width, height]`; must not be smaller than the box | required |
| `anchor` | the side that stays put: `start`, `center` (grows both ways) or `end`, or `[x, y]` | x from the text `align` (`left`/`justify` start, `center`, `right` end), y from `valign`; badges `center` |

The content is measured offscreen at 10 px/mm with the style's full size, so the grown box is
the same at every render size. A badge grows with the width of its value (the icon keeps its
proportions inside the wider box). Boxes are unrotated: `rotate` turns the grown box.

`follow: {layer, edges, pad, move}` (any layer type) makes a layer track a grown box, e.g. a
name plate behind the name or a cost badge next to it:

| `follow` key | Meaning | Default |
|---|---|---|
| `layer` | id of the followed layer (`<type>-<index>` for layers without `id`) | required |
| `edges` | `left`, `right`, `top`, `bottom` | all four |
| `pad` | stretch only: distance in mm from each listed edge of the leader, outwards | the designed distance |
| `move` | `false`: each listed edge stretches with the same edge of the leader. `true`: the layer keeps its size and moves as far as the listed leader edges moved (`[left, right]`: as far as its centre) | `false` |

Examples: `follow: {layer: name}` keeps a plate around the name with the margins it was drawn
with; `follow: {layer: name, edges: [left, right], pad: 1.5}` makes it 1.5 mm wider than the
name on each side and keeps its height; `follow: {layer: title, edges: [bottom], move: true}`
moves a subtitle down when the title wraps to a second line.

Layout runs before text fitting, independent of the layer order: a followed layer is laid out
first, a layer may follow a layer that follows another one, and a layer may follow and grow
(it follows first, then grows from there). A follow cycle (`a` follows `b` follows `a`, or a
layer following itself) and an unknown `follow.layer` are load errors. When the followed
layer is not drawn (empty field, `when`), the follower keeps its designed box. Row plates
(`plate`) are re-laid out in a followed row box. `grow` and `follow` add no card fields.

**Fields.** The fields a template uses are derived from its layers (and its `varsBy`). A field
is required when a layer uses it without `when` and without `optional`. Missing means absent, `null`, `""`,
`false`, an empty list or an empty map; `0` is present.

**Structured values.** `structured` names card fields whose values are data, not display
text (the studio compiles it from game.yaml; see docs/studio.md, “Vocabularies, costs and effects”).
Before a card is checked or rendered (`src/structured.ts`, `flattenCard`) they become what the
field's layer shows:

```yaml
structured:
  cost: { kind: amounts, icons: { ore: ore-icon } }        # key -> icon name (default: the key)
  effects:
    kind: effects
    types:
      produce:
        text: "Produkuje {options}."
        params: { options: { kind: options, icons: {} } }  # number, text, flag, choice, choices, amounts, options
```

A card's `cost: {coin: 1, wood: 2}` becomes the row items `coin`, `wood`, `wood` in a row layer (one icon per unit; `numbered` icons,
by default coins, and counts above 10 stay one icon with a number; the items shrink to fit) and
the markup `:coin: :wood|2:` in any other layer (a count of 1 is the bare icon). `effects:
[{type: produce, options: [{stone: 1}, {wood: 1}]}]` becomes rich text, one paragraph per
effect, from the type's `text` (`Produkuje :stone: / :wood:.`). An amount map without a
`structured` entry still renders, every key being its own icon. Deck files accept amount maps
(`name: number`) and lists of `{type, ...}` as field values.

An `effects` layer takes the list itself and draws each effect from its type's `graphic`
(syntax in [studio.md](studio.md#grafika-efektu)), or writes its `text` when there is none.

**Own card size.** With `heightField: height`, a card whose `height` value is a positive number
has that trim height in mm; `size.height` is the default. The width does not change. Every
layer keeps its share of the card: its `y` and `height` stretch in proportion (`src/card-size.ts`,
used by the renderer and the exporters; declare the field in `structured` as `{ kind: data }`
when no layer shows it). PNG export and `snap` size each such card on its own.

`print: { ruler: true }` marks cards which are only right at actual size. The print pages (the
studio's Eksport view and `export --format pdf`) then pack them by their own size instead of
the deck's grid (`packPages` in `src/export/layout.ts`): tallest first, row by row, the studio
also across elements, with crop marks outside each page's block, a line along the end of a card
shorter than its row, and a 50 mm bar „Zmierz: 50 mm — drukuj w skali 100%” at the foot of every
page. A card larger than the page is an error: on A4 at most 271.5 mm tall. `hint` is shown next
to the studio's print button. Duplex printing keeps the fixed grid without the bar and refuses
cards with their own height.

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
| `• ` at the start of a paragraph | bullet item: the mark gets its own box (coloured by the `--bullet` var, default the text colour) and wrapped lines hang under the first word |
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

Exporters and tests wait for it. It also waits for zone masks, and grows boxes (and moves
their followers) before fitting text. While fitting, text slots and growing or following
layers are hidden (`data-fitting`).

## 7. Modes

| Mode | Area | Use |
|---|---|---|
| `trim` | the trim, clipped with `radius` | UI |
| `bleed` | the whole bleed area | print |
| `debug` | bleed area + trim (pink), safe (blue dashed) and bleed (dotted) outlines, labelled slot boxes, overflowing slots in red, the `reference` picture overlaid with adjustable opacity; image layers with zones (magenta, label lists `mask → color`); a box that grew or followed keeps its designed box (dotted, faded) and gets its laid-out box dashed: orange `name ↔` for a grown box, purple `plate ↳ name` for a follower | authoring |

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

Apps on other origins use the embeddable bundle `/embed/card-forge.js` instead
(`loadLibrary()`, `cf.deck(id, style)`, `cf.render(container, { deck, card, style, back })`).
It loads the bundled and published libraries from the card-forge site; see `docs/embed.md`.

### Rendering from Node

`npm run snap` / `npm run export` (`src/export/cli.ts`) are a thin wrapper around the render
session in `src/export/session.ts`, which other Node modules (e.g. a server that renders
PNGs of cards) can use directly. A session starts a Vite dev server on 127.0.0.1 (with the
private library, `CF_PRIVATE_DIR`) and headless Chromium, and drives
`src/export/page.html` through `window.cfExport`. Playwright and Vite are imported only
when a session opens, so importing the module (e.g. in unit tests) needs neither.

```ts
import { openRenderSession, ExportFailed, UsageError } from './src/export/session.ts';

const session = await openRenderSession({
  libraryBase: 'http://127.0.0.1:8080/studio/files/', // optional: published-format library (index.json)
  cookies: [{ name: 'studio', value: token, url: 'http://127.0.0.1:8080' }], // optional
  headers: { authorization: `Bearer ${token}` },                              // optional
  // server: 'http://127.0.0.1:5173/', // reuse a running dev server instead of starting one
  // log: { log, warn, error },        // default: console
});
try {
  // One card (or, without `card`, a contact sheet) as a PNG buffer, with the render report.
  const shot = await session.snapCard({ deck: 'demo', card: 'kabel', mode: 'debug', width: 600 });
  shot.png; shot.width; shot.height; shot.problems; shot.warnings; shot.info; // DeckInfo
  // A card that is not in a deck on disk:
  await session.snapCard({
    inline: { template: 'my-template', templateYaml, card: { name: 'Kabel', text: '…' }, deck: 'demo' },
  });
  // What the CLI does: files under out/<deck>/[<style>/]<format>/, log lines, ExportFailed on problems.
  await session.snap({ deck: 'demo', style: 'all' });
  await session.exportDeck({ deck: 'demo', format: 'png', dpi: 300, out: '/tmp/demo' });
} finally {
  await session.close();
}
```

- **`libraryBase`** is passed to the page as `src/export/page.html?base=<url>`: before it
  reports ready, the page adds the files of `<url>index.json` with `loadPublished` (origin
  `published`, so bundled and private files win on path conflicts: give workspace decks and
  templates their own ids). A relative URL resolves against the page; only http(s) is
  accepted. `session.libraryBase()` tells how many files were loaded. When the base is on
  another origin than the page, the session fetches its files through Playwright (with
  the context's `headers` and `cookies`) and adds CORS headers, so the library server needs
  no CORS setup.
- **Inline cards** (`InlineSpec`, also `window.cfExport.openInline(spec)`): the card becomes
  the only card (id `card` unless given) of a virtual deck `inline-<n>` using template
  `template`. With `templateYaml`, a virtual template `inline-<n>` gets that template.yaml
  plus the other files of `templates/<template>/` (icons, images, reference), so a template
  can be tried before it is saved. With `deck`, the card's relative paths (art, back) resolve
  in that deck's directory and its `lang` applies. Each call adds new virtual files; a
  long-lived server should reopen its session now and then.
- Errors: `UsageError` (unknown card or style), `ExportFailed` (a deck with problems and no
  `allowWarnings`); errors from the page (invalid YAML, unknown deck) arrive as
  `page.evaluate: <message>`.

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

card-forge has no public gallery page any more: its home is the studio (docs/studio.md).
Apps that show decks pick the style through the embed: `cf.deck(id, style)`, with
`deck.styles` (ids and labels) for a style switcher (docs/embed.md). The exporter takes
`--style <id>|all` and writes to `out/<deck>/<style>/<format>/` (see docs/authoring.md).

## 10. Copyright and the three libraries

Never commit third-party card scans or art. The loader sees one merged library made of up to
three sources with the same layout (`templates/<id>/`, `decks/<id>/`, `icons/`, `fonts/`):

| Library | Where | Who sees it | What goes there |
|---|---|---|---|
| public (`origin: public`) | the repository | everyone; bundled into the build | original templates, decks, icons, art (demo content) |
| published (`origin: published`) | the NAS folder `/share/Container/stacks/ops/card-forge/data/public`, never in git | everyone: the site serves it at `/published/` (apps such as boardgame-studio load it through the embed) | decks the owner wants public but not in the public repository (e.g. art that may be shown but not redistributed as source) |
| private (`origin: private`) | `CF_PRIVATE_DIR` (default `./private`, gitignored; on the server `/share/Container/stacks/ops/card-forge/data`) | only the dev server and the exporter | third-party scans, traced frames, reference pictures, work in progress |

Precedence on a path conflict: private > public > published. A published file never replaces
a committed one, so a published deck or template must use an id that is not committed
(`decks/demo/deck.yaml` in the published folder is ignored). On the server the published
folder sits inside the private one (`data/public`); the private library only reads its
`templates/`, `decks/`, `icons/` and `fonts/`, so the two do not mix.

**Private.** The dev server loads it (`includesPrivate`), and so the exporter, which runs
one (`npm run export` / `snap`; `--mode debug` draws the reference picture under labelled slot
boxes). `vite build` never reads it, and `.dockerignore` keeps it out of the image build
context.

**Published.** Served publicly but never committed; it is loaded at runtime, not built:

- `docker-compose.yml` bind-mounts `/share/Container/stacks/ops/${APP_NAME}/data/public`
  read-only at `/usr/share/nginx/html/published` (previews, `card-forge-prN`, get their own,
  normally empty, folder).
- A browser cannot list a directory, so `docker/published-index.sh` (run by the nginx
  entrypoint from `/docker-entrypoint.d/`) writes `/published/index.json` at start and every
  30 s (`CF_PUBLISHED_REFRESH`): `{"generated": <epoch>, "files": [{"path", "size", "mtime"}]}`
  with the regular files under `templates/`, `decks/`, `icons/` and `fonts/`; hidden files,
  symlinks and names with control characters or backslashes are skipped. A missing or empty
  folder gives an empty list. Files added on the NAS show up within 30 s, without a redeploy.
- nginx (`docker/nginx.conf`) serves the index and the YAML/SVG/text files with
  `Cache-Control: no-cache`; other files are loaded as `<url>?v=<mtime>`, so they can be
  cached and still update. Hidden files are not served. Every `/published/` response keeps
  `Content-Security-Policy: sandbox` and `nosniff`. It also carries
  `Access-Control-Allow-Origin: *`, so that the embeddable bundle (`docs/embed.md`) can read
  the library from other origins.
- `/` itself is no gallery: nginx redirects it to the studio (`/studio/`). What other apps
  load at runtime stays: `/embed/card-forge.js`, `/assets/`, `/published/` and its index.
- `loadLibrary()` of the embed fetches the index (`loadPublished` in `src/library.ts`; 404,
  a network error or a non-JSON answer means no published library, without an error) and
  adds the files to the library with `origin: published`: text files are fetched lazily
  (once), images and fonts are used by URL. `cf.decks()` then lists the published decks
  (`origin: "published"`), and styles, backs and `varsBy` work exactly as for committed
  decks. The studio reads the same folder through `/studio/published/`.
- The dev server does not fetch `/published/`; set `CF_PUBLISHED_DIR` to a local copy to see
  published decks there and in `npm run export` / `snap` (also through
  `scripts/export-docker.sh`). `vite build` never reads it.

Demo content in the repository is original.

## 11. Fonts

OFL fonts from `@fontsource/*` packages, registered in `fonts/fonts.yaml`, always with the
`latin-ext` subset. The build bundles every face (weight x style) of every registered family
in the registered subsets (latin and latin-ext), so templates of the published library can
use any registry font, not only the faces the committed templates declare; keep the registry
to a few families. Browsers download only the faces a rendered template uses. Each package's
license is copied to `dist/licenses/`. A local `src` font of a template (also of a published
one) is loaded by URL.
