# Authoring templates and decks

This is the working guide for writing a template and a deck, and the procedure Claude
follows when the user hands over a picture of a card. The format itself is specified in
[design.md](design.md); `templates/demo-equipment` and `decks/demo` are a complete example.

## Where things go

| Material | Location |
|---|---|
| Original templates, icons, decks, art | `templates/`, `icons/`, `decks/` in the repository |
| Third-party scans, traced frames, art, reference pictures of published cards | the private library: `$CF_PRIVATE_DIR` (default `./private`, gitignored; on the server `/share/Container/stacks/ops/card-forge/data`), same layout (`private/templates/<id>/`, `private/decks/<id>/`, `private/icons/`) |

Never commit a picture of somebody else's card, not even as `reference`. When in doubt,
put it in `private/`. The build and the gallery never include the private library; open a
private deck on the dev server with `http://localhost:5173/?deck=<id>`.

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
   or two cards copied from the picture, run `npm run dev`, open `?deck=<id>` and switch the
   debug card to the right card. Raise the *Reference* slider: the reference picture is
   overlaid on the trim; slot boxes are labelled. Adjust boxes until the text and icons sit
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

8. **Icons.** Draw icons as 24×24 SVGs filled with `currentColor` (monochrome) into
   `icons/` or `templates/<id>/icons/`. Use `icons.yaml` to tune `scale` and `baseline`
   so inline icons sit on the text baseline, and `keepColors: true` for multicolour icons.

9. **Validate.** `npm test` loads every public template and deck. In the browser, the dev
   page shows the render report; `window.cardForge.ready` resolves with all reports.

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

## Checklist

- [ ] Picture and any traced material only in `private/`.
- [ ] Boxes in mm from the trim top-left; frame reaches into the bleed.
- [ ] Fonts are OFL, from `fonts/fonts.yaml` (or local with `OFL.txt`), with `latin-ext`.
- [ ] Debug mode: slots line up with the reference; no red boxes.
- [ ] Cards look the same at 120, 300 and 600 px.
- [ ] `npm test`, `npm run typecheck`, `npm run build` pass.
