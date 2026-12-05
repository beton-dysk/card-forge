# Embedding cards in other apps

Other apps (e.g. boardgame-studio on `https://boardgame-studio.osabosa.pl`, a different
origin) render card-forge cards with one ES module served by the card-forge site:

    https://card-forge.osabosa.pl/embed/card-forge.js

It registers `<cf-card>` and exposes a small API. Through it the app sees the bundled
library (the committed templates, decks, icons and fonts) and the runtime published library
of the site (`/published/`, design.md §10). Decks with styles, per-card backs, `varsBy`
and fonts work as in the studio.

## Build and serving

- `npm run build` runs `vite build --mode embed` (plain `vite build` is the same build),
  which writes `dist/embed/card-forge.js` from `src/embed/index.ts`, and then the studio UI.
  The module is self-contained (no chunks). The bundled library's YAML and SVG texts are
  inlined in it. Fonts and art stay files in `dist/assets/`. dist/ has no page: card-forge's
  home is the studio, and nginx redirects `/` to `/studio/`.
- Asset URLs are made absolute against the site that served the module
  (`new URL('../', import.meta.url)`), so fonts, template images, deck art and the
  published library always load from card-forge, never from the host page
  (`src/embed/urls.ts`).
- nginx (`docker/nginx.conf`) serves `/embed/`, `/assets/`, `/published/` and
  `/published/index.json` with `Access-Control-Allow-Origin: *`. These are public, read-only
  static files fetched without credentials. The module needs CORS because it is a module
  script, the fonts because of the FontFace API, and the published YAML/SVG because they are
  read with `fetch`. `/embed/card-forge.js` is sent with `Cache-Control: no-cache` (stable
  URL); `/published/` keeps its `Content-Security-Policy: sandbox` and `nosniff` headers.
- The private library is never part of the embed build (tests/build.test.ts).
- tests/e2e/embed.spec.ts imports the built module from a page on another origin and renders
  a card of a published deck.

## API

```ts
import { loadLibrary } from 'https://card-forge.osabosa.pl/embed/card-forge.js';

// Once per page. Fetches <base>published/index.json; a missing published library is not an error.
const cf = await loadLibrary({
  base: undefined,     // card-forge site root; default: the site that served the module
  published: true,     // also load <base>published/ (default true)
  fetch: undefined,    // custom fetch (default: the global one)
});

cf.root;               // "https://card-forge.osabosa.pl/"
cf.published;          // { files: n, warning?: "…" }
await cf.decks();      // [{ id, name, origin: "public" | "published", template, styles?, cards, copies, error? }]

const deck = await cf.deck('my-deck', 'noc'); // style optional (default: defaultStyle, else the first)
deck.styles;           // [{ id, label, template }] for the style switch; [] without styles
deck.style;            // active style id, or null
deck.cards;            // cards with deck defaults applied ({ id, count, ...fields })
deck.problems;         // validation problems (empty when valid)

// A new element: <cf-card> for a front or a template back, <img> for an image back,
// a plain <div> with the deck name when the card has no back.
const { element, ready } = await cf.createCard({ deck: 'my-deck', card: 'a', style: 'noc', back: false, mode: 'trim' });

// Or replace a container's content and wait until the card is drawn.
const { report } = await cf.render(container, { deck: 'my-deck', card: 'a', style: 'noc' });
```

- The element fills its container's width; the height follows the card's aspect ratio. Size
  the card with the container (e.g. `width: 240px`).
- `report` is the render report (overflows, missing fields and icons, font warnings) for a
  `<cf-card>`, else `null`.
- An unknown deck, style or card rejects with `CardForgeError` (message:
  `<file>: <path>: <problem>`).
- Decks and templates are cached per `loadLibrary()` result. Published files added later on
  the NAS appear after the next `loadLibrary()` (e.g. a page reload).
- Lower level: the module also exports `CardForge`, `CfCardElement`, `defineCfCard`,
  `renderCard` and `CardForgeError`. `cf.library` is the merged `Library` and `deck.deck` /
  `deck.template` are the loaded deck and template (design.md §8).

## Example page

A complete page on another origin: a published deck with a style switch and a back toggle.

```html
<!doctype html>
<html lang="pl">
<meta charset="utf-8" />
<title>Karta z card-forge</title>
<style>
  #card { width: 240px; }
</style>
<label>Styl <select id="style"></select></label>
<label><input type="checkbox" id="back" /> Rewers</label>
<div id="card"></div>
<script type="module">
  import { loadLibrary } from 'https://card-forge.osabosa.pl/embed/card-forge.js';

  const DECK = 'my-deck'; // a deck id from the bundled or the published library
  const CARD = 'a';       // a card id of that deck

  const cf = await loadLibrary();
  const deck = await cf.deck(DECK);
  const style = document.querySelector('#style');
  const back = document.querySelector('#back');
  for (const s of deck.styles) style.add(new Option(s.label, s.id, false, s.id === deck.style));
  style.hidden = deck.styles.length === 0;

  const show = () =>
    cf.render(document.querySelector('#card'), {
      deck: DECK,
      card: CARD,
      style: deck.styles.length ? style.value : undefined,
      back: back.checked,
    });
  style.onchange = show;
  back.onchange = show;
  const { report } = await show();
  if (report?.overflows.length) console.warn('text does not fit', report.overflows);
</script>
</html>
```

The same page was checked against the nginx image config. The card-forge container and a
host page container ran on different origins, the page ran in Chromium, and the deck was a
copy of `decks/demo-styles` with an image back in the published folder. The front, the
style switch and the image back all rendered from the published library, with all fonts
loaded and no console errors.
