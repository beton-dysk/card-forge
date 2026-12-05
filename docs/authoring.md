# Authoring templates and decks

This is the working guide for writing a template and a deck, and the procedure Claude
follows when the user hands over a picture of a card. The format itself is specified in
[design.md](design.md); `templates/demo-equipment` and `decks/demo` are a complete example.

## Where things go

| Material | Location |
|---|---|
| Original templates, icons, decks, art | `templates/`, `icons/`, `decks/` in the repository |
| Third-party scans, traced frames, art, reference pictures of published cards | the private library: `$CF_PRIVATE_DIR` (default `./private`, gitignored; on the server `/share/Container/stacks/ops/card-forge/data`), same layout (`private/templates/<id>/`, `private/decks/<id>/`, `private/icons/`) |
| Finished decks to show on the production site without committing them | the published library: `/share/Container/stacks/ops/card-forge/data/public` on the NAS (see [Publishing a deck](#publishing-a-deck)) |

Never commit a picture of somebody else's card, not even as `reference`. When in doubt,
put it in `private/`. The build never includes the private library; render a private deck
with the exporter (`npm run snap -- --deck <id>`), which reads it.

## Publishing a deck

The published library is a folder on the NAS that the production site serves as is at
`/published/`, for other apps through the embed (design.md, section 10; docs/embed.md). The
studio's „Publikuj” writes to it too (docs/studio.md). Its content is public on the site but never
committed. Publish only what may be shown publicly; reference pictures and traced scans stay
private.

1. Check the deck locally first (debug mode, `npm run export -- --deck <id> --style all`
   runs without warnings).
2. Copy into `/share/Container/stacks/ops/card-forge/data/public`, keeping the layout:
   - `templates/<id>/` of every template the deck uses (front, style and back templates),
     without `reference.*` and other working files; delete the `reference:` key from the
     copied `template.yaml` too (a missing reference picture is a load error),
   - `decks/<id>/`: only `deck.yaml` and the art it uses (e.g. `art/`, back images),
   - icons from a shared `icons/` the templates use that are not committed.

   For example, from the private library on the server:

       priv=/share/Container/stacks/ops/card-forge/data
       pub=$priv/public
       mkdir -p "$pub/templates" "$pub/decks/<deck>"
       cp -r "$priv/templates/<template>" "$pub/templates/"
       rm -f "$pub/templates/<template>"/reference.*
       # ...and remove the `reference:` key from "$pub/templates/<template>/template.yaml".
       cp "$priv/decks/<deck>/deck.yaml" "$pub/decks/<deck>/"
       cp -r "$priv/decks/<deck>/art" "$pub/decks/<deck>/"
       chown -R 1000:100 "$pub"

3. Within 30 s the deck is in `https://card-forge.osabosa.pl/published/index.json` and the
   embed's `cf.decks()` lists it (`origin: "published"`). No redeploy is needed, and removing
   the files unpublishes the deck the same way.

Rules: ids must not collide with committed templates or decks (committed files win); fonts
must come from `fonts/fonts.yaml` (every registry face is available) or be local OFL fonts
inside the template folder; files and folders starting with `.` are ignored. To see the
published library on the dev server or in the exporter, point `CF_PUBLISHED_DIR` at a copy
of it.

## From a picture to a template

1. **Save the picture.** Put it in `private/templates/<id>/reference.<ext>` (or in
   `templates/<id>/` only if it is original work). Crop it to the trim (the card edge) and
   straighten it if needed.

2. **Find the scale.** Measure the picture's trim width in pixels (`W_px`). With the card's
   trim width `W_mm` (63 mm for poker size, 57.5 mm for "euro", 70 mm for tarot-ish...),
   `mm = px * W_mm / W_px` (`pxToMm()` in `src/units.ts`). Check the height:
   `H_px * W_mm / W_px` should match the card height within ~0.5 mm; if not, the picture is
   distorted or not cropped to the trim.

3. **Measure the slots.** For every element that changes between cards (title, cost, art
   window, rules box, stats, icons) note the top-left corner and size in px and convert to
   mm. Round to 0.1 mm. Boxes are relative to the trim top-left; frame graphics that run to
   the edge of the card should extend into the bleed (negative `x`/`y`, or 3 mm larger).

4. **Measure the text.** Font size in pt ≈ cap height or line pitch: for body text,
   `size_pt ≈ line_pitch_mm / lineHeight / 0.352778`. Pick the closest OFL font from
   Fontsource (`npm install @fontsource/<id>`, add to `fonts/fonts.yaml`); check that the
   `latin-ext` subset exists so Polish diacritics render.

5. **Write `template.yaml`.** Start from `templates/demo-equipment/template.yaml`:
   `size`, `bleed`, `safe`, `radius`, `fonts`, `styles`, `vars`, `layers` (back to front),
   and `reference: reference.png`. Give layers readable `id`s. Use `when:` for elements that
   only some cards have (a badge, a flavor line) and `optional: true` for slots that may stay
   empty (art).

6. **Check alignment in debug mode.** Create a small deck in `private/decks/<id>/` with one
   or two cards copied from the picture and run
   `npm run snap -- --deck <id> --card <card> --mode debug`: the reference picture is
   overlaid on the trim and slot boxes are labelled (the studio's template editor has the
   same debug preview with a *Reference* slider). Adjust boxes until the text and icons sit
   on the picture's. Red boxes mean the text does not fit: enlarge the box, lower `fit.min`
   or shorten the text.

7. **Decide on the frame.** Two options:

   - **Trace:** use the (cleaned) picture itself as the background `image` layer. Fast and
     exact, but the result contains third-party artwork, so the template stays in
     `private/` for good.
   - **Rebuild:** draw the frame as SVG (shapes, gradients, `style="fill: var(--accent)"`
     for colours that vary per card) using the measured geometry, so the frame is original
     work and can live in `templates/`. Prefer this for anything that will be published or
     printed in quantity. Keep the reference picture private either way.

   Colours that depend on a card field (e.g. the card's category) go into `varsBy` instead
   of per-card `vars`: declare the vars in `vars`, then
   `varsBy: { category: { military: { accent: "#b33" }, science: { accent: "#3a3" } } }`.
   Template vars < `varsBy` presets < card `vars`. A frame per category can also be picked by
   file name: `src: frames/{category}.svg` loads `frames/military.svg` for a military card.

   For a cost column or an effect strip on a coloured band, give the `row` layer a `plate`:
   `plate: { color: "var(--band)", radius: 1.5, padding: 0.8 }` (mm). The plate covers only
   the items the card has, so it grows with the cost; `direction: vertical` works the same.

   **Recipe: a frame recoloured by a card field.** For a generated or traced frame (a
   picture, not an SVG you can edit), keep one neutral copy and recolour it with zones:

   1. Make the frame neutral: the parts that change colour in grey, with their light and
      shade (desaturate them).
   2. Draw a mask per area that changes colour, with the same size as the frame: opaque (or
      white, with `maskMode: luminance`) where the colour goes, transparent (black) elsewhere.
      Save it next to the frame, e.g. `masks/band.png`.
   3. Declare the colour as a var with a neutral default, choose it with `varsBy` and paint
      the zone with it:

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
          src: frame.png
          box: [-3, -3, 69, 94]
          zones: [{ mask: masks/band.png, color: "var(--kolor)" }]
      ```

   A card with `kolor: czerwony` gets a red band, `kolor: niebieski` a blue one, from the same
   frame; the studio form offers `kolor` as a choice of the preset names. `blend: color` (the
   default) keeps the frame's shading; use `multiply` for a darker, inked look and `normal`
   for a flat colour. In debug mode the zones are listed on a magenta box over the frame.

   **Recipe: a plate that widens with the card name.** A name plate is a picture behind the
   name that must cover long names too:

   ```yaml
   layers:
     - { id: plate, type: image, src: plate.svg, fit: fill, box: [18, 5, 27, 9],
         follow: { layer: name } }
     - { id: name, type: text, field: nazwa, style: title, align: center, valign: middle,
         box: [20, 6, 23, 7], grow: { axis: x, max: 55 } }
   ```

   Draw the plate around the shortest name you expect and give the name box the plate's
   inner size. `grow` widens the name box up to `max` (55 mm) around its centre (from
   `align: center`); the plate follows with the margins it was drawn with (or set
   `pad: 1.5` for 1.5 mm on every side, or `edges: [left, right]` to keep its height). Use
   `fit: fill` and a plate picture that stretches well (flat middle, ends in the corners), or
   an SVG with `preserveAspectRatio="none"`. Names longer than `max` shrink as usual.
   Other cases: `grow: { axis: y, max: 30, anchor: end }` for a rules box that grows upwards
   from the bottom of the card, and `follow: { layer: title, edges: [bottom], move: true }`
   for a line that moves down when the title wraps. In debug mode the grown box is dashed
   orange and the follower's box dashed purple, over their faded designed boxes.

8. **Icons.** Draw icons as 24×24 SVGs filled with `currentColor` (monochrome) into
   `icons/` or `templates/<id>/icons/`. Use `icons.yaml` to tune `scale` and `baseline`
   so inline icons sit on the text baseline, and `keepColors: true` for multicolour icons.

9. **Validate.** `npm test` loads every public template and deck. In the browser, the dev
   page shows the render report; `window.cardForge.ready` resolves with all reports.

**Quick previews without a browser window.** `npm run snap` (see [Exporting](#exporting))
writes PNGs of a card or of the whole deck to `out/<deck>/snap/`. This is the everyday loop
while authoring, e.g. after each change to the boxes:

    scripts/export-docker.sh snap --deck <id> --card <card> --mode debug
    scripts/export-docker.sh snap --deck <id>            # contact sheet of all cards

Look at the picture, adjust `template.yaml`, snap again. `problem:` lines list overflowing
text and missing fields or icons.

## Writing a deck

```yaml
name: My deck
template: my-template
lang: pl
defaults:
  type: Wyposażenie        # applied to every card
  vars: { accent: "#c4572a" }
cards:
  - id: first-card          # unique, starts with a letter
    count: 2                # copies in the printed deck
    name: Pierwsza karta
    text: |
      Zyskaj :bolt:. Jeśli masz [[Sieć]], zyskaj jeszcze :wire|2:.

      Drugi akapit, *kursywa*, 2~obrażenia (nie rozdzieli się).
    art: art/first.png      # relative to decks/<id>/
    cost: [{ icon: wire, value: 2 }, bolt]
    vars: { accent: "#2f7d6d" }
```

Field names come from the template's layers. `validateDeck` (and the dev page) reports
missing required fields, unknown fields, wrong types, missing art and unknown icons.

### Backs

```yaml
back: back.png                  # deck back: an image in decks/<id>/ or a template id
defaults: { back: age-back }    # optional: overrides the deck back for every card
cards:
  - { id: koszary, name: Koszary, age: I }                    # back: age-back
  - { id: gildia, name: Gildia, age: III, back: art/guild.png } # its own back
```

A back template sees the card's fields, so `templates/age-back` can print the card's `age`
and colour itself with `varsBy: { age: { I: ..., II: ... } }`. Fields the back does not use
are ignored; a field it requires and the card lacks is an error. Card `vars` do not apply to
the back. `{style}` works in every `back`.

### Styles

To render the same cards in several looks (e.g. a plain version and an illustrated one),
give the deck `styles` instead of (or next to) `template`:

```yaml
styles:
  basic: { template: x-basic, label: Podstawowy }   # the first style is the default
  anime: { template: x-anime, label: Anime }
defaultStyle: basic          # optional
back: back-{style}.png       # optional; {style} becomes the style id
cards:
  - id: kebab
    name: Kebab
    art: art/{style}/kebab.png   # decks/<id>/art/basic/kebab.png, .../anime/kebab.png
```

- Each style's template must accept the same card fields; validation runs for every style
  and names it: `[anime] cards[0].art (kebab): art not found: ...`.
- A top-level `template` is the fallback for styles that do not name their own.
- Every style needs its art file; a missing one is reported like any missing art.
- Render one style with `npm run snap -- --deck <id> --style anime` (or `--style all`); apps
  pick it with the embed's `cf.deck(<id>, 'anime')`.
- `decks/demo-styles/` is a small example (two styles, same template, different art).

### Rich text cheat sheet

| Write | Get |
|---|---|
| `**Stały:**` | bold |
| `*Nie da się tego uniknąć.*` | italic |
| `[[Przeciążenie]]` | keyword style |
| `:bolt:` | icon |
| `:wire\|2:` | icon with a label (inline badge) |
| `2~obrażenia` | non-breaking space |
| blank line / newline | paragraph / line break |
| `\*`, `\:`, `\[`, `\~`, `\\` | the literal character |

Icons glue to touching text: `przeciwnika:eye:,` never breaks between the word, the icon
and the comma. Put a space where a break is allowed.

## Exporting

The exporter renders decks with the same `<cf-card>` component in headless Chromium
(Playwright). It starts a Vite dev server on `127.0.0.1` (random port, nothing exposed), so
decks and templates from the private library (`CF_PRIVATE_DIR`) export and snap exactly like
public ones. Output goes to `out/<deck>/` (gitignored; `--out <dir>` overrides). Output of a
private deck is private material too: never commit or publish it.

### Where to run it

| Where | How |
|---|---|
| Server (terminal container: no Chromium system libraries) | `scripts/export-docker.sh <script> [args]` |
| Laptop, CI, anywhere Chromium runs | `npm run <script> -- [args]` (once: `npx playwright install --with-deps chromium`) |

`scripts/export-docker.sh` runs the same npm script in the official
`mcr.microsoft.com/playwright:v<version>-noble` image, where `<version>` is the installed
`@playwright/test` version. The repository is mounted at its own path, `CF_PRIVATE_DIR`
(default `./private`) read-only at `/private`. It runs as `1000:100` with `--memory 1g`
(`CF_DOCKER_MEMORY` overrides) and installs `node_modules` first if they are missing.

    scripts/export-docker.sh export --deck demo --format png
    npm run export -- --deck demo --format png      # the same, natively

### Formats

`npm run export -- --deck <id> --format png|tts|pdf [--style <id>|all] [options]`

| Format | Output | Options |
|---|---|---|
| `png` | `out/<deck>/png/<card>.png` per card, the backs (see below), `manifest.json` (sizes, files, counts, each card's back file) | `--dpi` (default 300), `--mode trim\|bleed` (default `bleed`) |
| `tts` | Tabletop Simulator sheets `out/<deck>/tts/sheet-<n>.png`, one back image per sheet set, `tts.json` (`{sheets: [{file, back, columns, rows, cards, ids}]}`) | `--max-width` (sheet width cap, default 4096 px), `--dpi` (caps the card width, default 300) |
| `pdf` | print-and-play `out/<deck>/pdf/<deck>-<paper>[-bleed][-duplex].pdf` | `--paper A4\|Letter` (default A4), `--bleed`, `--backs` (duplex back pages) |

- Sizes: 63 mm at 300 DPI is 744 px (trim) and 815 px with a 3 mm bleed (69 mm).
- `png` and `tts` replace their output directory on every run; `pdf` overwrites its file.
- `tts`: up to 10 x 7 slots per sheet; cards are repeated by `count`; the last slot of every
  sheet holds the hidden-card image (the back). In TTS: *Objects → Components → Custom →
  Deck*, face = the sheet, back = `back.png`, width/height = `columns`/`rows` from
  `tts.json`, number = `cards`. Without `back` in the deck a plain placeholder back is used.
- `pdf`: cards at trim size in a tight grid centred on the page, repeated by `count`, crop
  marks outside the grid at every cut line. Text stays vector (fonts are embedded).
  `--bleed` places the cards with their bleed (69 x 94 mm) and puts the crop marks at the
  trim. Print at 100 % ("actual size").
- `back` (deck, `defaults` or card) is a template id (rendered with the card's data) or an
  image path relative to the deck directory (fitted to the card, `cover`). Cards whose backs
  render identically share one back: an image is one back, a back template is one back per
  distinct set of values of the fields it uses (one per `age`, say).
- Back files: with a single back, `back.png` (as before); with several, `back-<key>.png`,
  where the key is the template id or image name, numbered when one template gives several
  backs (`back-age-back-1.png`, `back-age-back-2.png`, `back-guild.png`). `manifest.json`
  maps every card to its back file (`cards[].back`) and lists `backs`. `png` writes no file
  for cards without any back.
- `tts`: cards are grouped by back; each group gets its own sheets, whose hidden slot shows
  that back, and `tts.json` names the back of every sheet (`sheets[].back`). Import each
  group as its own TTS deck.
- `pdf --backs`: every front page is followed by its back page, with each card's back placed
  where its front lands when the sheet is flipped on the **long edge** (mirrored left to
  right, crop marks too). Print duplex, "flip on long edge", at 100 %. Cards without a back
  get the plain placeholder back.

**Decks with styles.** `--style <id>` exports one style, `--style all` every style (all of
them pass the preflight before anything is written); the default is the deck's default
style. Output then goes one level deeper, `out/<deck>/<style>/<format>/` (e.g.
`out/kebab/anime/png/`), the PDF is named `<deck>-<style>-<paper>[-bleed].pdf`, and
`manifest.json` / `tts.json` record the `style`. Decks without styles keep the paths above;
`--style all` is accepted for them, a style id is an error (exit code 2). The same applies
to `snap` (`out/<deck>/<style>/snap/`).

**Warnings fail the export.** Every card (and every back) is rendered first and its render
report checked. Overflowing text, missing fields or missing icons stop the export with exit
code 1 before anything is written, unless you pass `--allow-warnings`. Other warnings (e.g.
unknown fields) are printed. Exit code 2 means bad arguments.

### Snap

`npm run snap -- --deck <id> [--style <id>|all] [--card <id>|back|back-<key>] [--mode trim|bleed|debug] [--width px]`

Quick preview PNGs in `out/<deck>/snap/`: `<card>-<mode>.png` for one card (default 600 px
wide; `back` is the only or first back, `back-<key>` one of several) or
`contact-<mode>.png`, a labelled contact sheet of the whole deck with its backs (default
300 px per card). Snap prints problems but never fails.

### End-to-end tests

`npm run test:e2e` (or `scripts/export-docker.sh test:e2e`) renders the demo deck in
Chromium: no overflow, identical line breaks at 150 and 300 DPI, and screenshot comparisons
of two demo cards (1 % tolerance). `tests/e2e/zones-grow.spec.ts` checks the pixels of a
zone recoloured through `varsBy`, a name box growing with its plate, and the debug overlay. The baselines in `tests/e2e/__screenshots__/` come from
the Docker image; after an intended visual change, refresh them with
`scripts/export-docker.sh test:e2e --update-snapshots` and review the new PNGs. These tests
are not part of `npm test` (CI does not run them).

## Checklist

- [ ] Picture and any traced material only in `private/` (never in the published folder).
- [ ] Boxes in mm from the trim top-left; frame reaches into the bleed.
- [ ] Fonts are OFL, from `fonts/fonts.yaml` (or local with `OFL.txt`), with `latin-ext`.
- [ ] Debug mode (or `snap --mode debug`): slots line up with the reference; no red boxes.
- [ ] Cards look the same at 120, 300 and 600 px.
- [ ] `npm test`, `npm run typecheck`, `npm run build` pass.
- [ ] `npm run export -- --deck <id> --format pdf --style all` (or the Docker script) runs without warnings.
