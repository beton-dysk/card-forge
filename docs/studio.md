# card-forge studio

The studio is card-forge: a password-protected editor at `https://card-forge.<domain>/studio/`,
and the site's home page (nginx redirects `/` there; there is no public gallery). It edits
games, their elements (card types) and cards, designs, decks and templates in a private
workspace on the NAS, previews cards live, exports them, and publishes finished cards to the
published library (`/published/`, which other apps such as boardgame-studio load through the
embed, docs/embed.md) with one click. Everything stays private until „Publikuj”.

Every view has an AI assistant panel. You describe a change (optionally with pictures),
check the plan and its cost, run it, and look at the diff and previews. Then you keep or
discard the result. See [AI assistant](#ai-assistant).

## Architecture

```
browser ── Traefik ─┬─ /studio, /studio/...  (priority 1000) ──> card-forge-studio  (Node, :8080)
                    └─ everything else                       ──> card-forge         (nginx, :80)
                                                                   `/` -> 302 /studio/; /embed/, /assets/, /published/
```

- **Container `${APP_NAME}`** (nginx, `Dockerfile`): the embed module (`/embed/card-forge.js`,
  `/assets/`) and the published library (`/published/`, `/published/index.json`), all with
  CORS for other apps. `/` redirects to `/studio/` (`docker/nginx.conf`).
- **Container `${APP_NAME}-studio`**: image `ghcr.io/beton-dysk/card-forge-studio`
  (`Dockerfile.studio`, built by GitHub Actions like the nginx image; the NAS only pulls).
  - Base: `mcr.microsoft.com/playwright:v1.65.2-noble`, so Node and Chromium are both there.
  - The image also has the Claude Code CLI, for the optional `claude-code` provider (unused
    by default), and `docs/authoring.md` + `docs/design.md`, from which the template agent's
    system prompt is built.
  - Runs as `1000:100` with `mem_limit: 1536m` and no host ports.
- **Server** (`studio/server/`): Node 22+ runs the TypeScript directly with
  `--experimental-strip-types`, like the export CLI. It uses Hono with `@hono/node-server`.
  - `config.ts`: environment.
  - `auth.ts`: password, session cookie, rate limit.
  - `paths.ts`: path guard.
  - `workspace.ts`: files, index, history.
  - `publish.ts`: publishing a deck.
  - `render.ts`: lazy Chromium.
  - `app.ts`: routes.
  - `main.ts`: entry point.
  - `pipeline/`: the AI assistant (a `StudioPlugin`), see [AI assistant](#ai-assistant).
- **Template agent** (`studio/agent/`): the sandbox tools, the system prompt and `studio-snap`,
  see [Template agent](#template-agent).
- **UI** (`studio/ui/`): vanilla TypeScript with the `h()` helper and plain CSS; UI strings
  are Polish. `vite build --mode studio` builds it into `build/studio-ui/`, part of
  `npm run build`. Like the embed, it bundles only the public library.
- **Render session**: `POST /studio/api/render/snap` renders a card with the render session
  of `src/export/session.ts`.
  - Chromium starts on the first call and closes after 5 minutes without use.
  - The render page loads the workspace through `?base=/studio/files/` with an internal
    session cookie.

### Libraries in the UI

The UI merges three libraries (the embed merges the first two the same way):

- **bundled**: the repository, in the build;
- **published**: `/studio/published/`, a read-only view of the published folder;
- **studio**: `/studio/files/`, the workspace.

The last two are loaded with `loadPublished`'s format (`index.json` + files), so
`/studio/files/index.json` has exactly the format of `docker/published-index.sh`:
`{"generated": <epoch>, "files": [{"path", "size", "mtime"}]}`.

On a path conflict, bundled files win, then the workspace, then the published folder. So a
studio deck or template must not reuse a committed id.

### UI views

Hash routes live in `routes.ts` (pure, unit-tested). In the UI a card type is called an
**element** („element”); its `kind` (karty, żetony, plansza, inne) is for display only.

| Hash | View |
|---|---|
| `#/` | game selection, with standalone tools under Narzędzia zaawansowane |
| `#/designs` | Wygląd kart alone; `?generate=photo` or `?generate=description` opens the design generator; `&style=<label>` puts the style's name into the prompt |
| `#/game/<game>` | game, tab Elementy |
| `#/game/<game>/gallery`, `/export`, `/settings` | game, tabs Galeria, Eksport, Ustawienia |
| `#/game/<game>/new-element` | new element (`?design=<id>` picks the design) |
| `#/game/<game>/element/<element>` | element, tab Dane (the card editor) |
| `#/game/<game>/element/<element>/fields`, `/look` | element, tabs Pola and Wygląd |
| `#/decks`, `#/deck/<id>` | decks; a deck opens as a sheet |
| `#/deck/<id>/form` | the same deck in the card form |
| `#/deck/<id>/gallery` | the same deck as a gallery with the art panel |
| `#/templates`, `#/template/<id>` | Zaawansowane |

Hashes of the earlier studio still work and are rewritten in place (`history.replaceState`):
`#/games` → `#/`, `#/game/<g>/new-type` → `new-element`, `#/game/<g>/type/<t>` →
`element/<t>/fields`, `#/game/<g>/type/<t>/cards` → `element/<t>`.

Game and element pages start with breadcrumbs (Gry › <gra> › <element>) and their tabs
(`nav.ts`). Next to their title is the **style switcher** (`game-style.ts`, see
[Game styles](#game-styles-style-gry)): the game's styles, „Nowy styl”, „Zmień nazwę”, „Usuń styl”. The
style shown is remembered per game in `localStorage` (`cf-studio:style:<game>`); the
Elementy previews, Galeria, the card editor's preview, the element's tab Wygląd and Eksport
use it.

Game workspace (see [Games and card types](#games-and-card-types) for the model):

- **Home** (`#/`, `home.ts`): choose a game from „Gry”. Each entry shows a card preview and
  counts of elements and cards. Existing standalone decks, designs and templates are linked
  in the collapsed „Narzędzia zaawansowane” section. „Nowa gra” creates an empty game and
  „Importuj grę” previews and applies a [game bundle](#game-bundle-pakiet-gry).
- **Tor lotu**: until the game exists, Home offers „Zainstaluj grę „Tor lotu””
  (see [Flight tracks](#flight-tracks-tor-lotu)).
- **Bomba** offers „Uzupełnij zestaw startowy Bomby” when starter components are missing.
  It adds three editable missions, 48 numbered wires, 11 red hazard wires, 22 yellow neutral
  wires, 24 value markers, five helpers, four equipment cards and printable progress/failure
  tracks and stand aids without replacing existing cards. The third mission exercises the
  engine's hazard and neutral-wire rules. Publishing lets Boardgame Studio match wire, marker,
  helper and equipment art by engine keys; live tracks, stands, token counts, uses and rules
  remain driven by game state.
- **Game, tab Elementy** (`#/game/<game>`, `game-view.ts`): the elements grouped by set
  ([Sets](#sets-zestawy)): „Gra podstawowa”, one section per „Dodatek: <nazwa>” and
  „Pracownia”, each headed by its counts (elements in it, cards in it). Each element has a
  preview card and its kind („Dane”, „Pola”, „Wygląd”, „Usuń element”) and the moves to the
  other sets („Przenieś do gry”, „Przenieś do dodatku „…””, „Do pracowni”); an element of
  another set with cards in this one is listed there too, with that count. Each section has
  „Nowy element tutaj”; an empty expansion has „Usuń dodatek”. On top: „Nowy element” (it
  starts in the workshop), „Nowy dodatek”, „Publikuj” (refused for a private game; never
  includes the workshop) and „Opisz grę asystentowi” (prompt for `game-setup`).
- **Game, tab Galeria** (`#/game/<game>/gallery`, `game-gallery.ts`): every card of every
  element in the ticked sets (checkboxes „Zestawy”: „Gra podstawowa” ticked at first, each
  expansion and „Pracownia” on request; the choice is kept per game while the studio is open
  and shared with Eksport) rendered in a grid in the shown style, grouped by element; tapping a card enlarges
  it in a dialog with „← Poprzednia” / „Następna →” (arrow keys too). An element without a
  design in the shown style shows „Brak wyglądu w stylu „X”” with „Wybierz wygląd” (its tab
  Wygląd) and „Generator wyglądu” (`#/designs?generate=description&style=X`).
- **Game, tab Ustawienia** (`#/game/<game>/settings`, `game-view.ts`): the name, the private
  flag, the description, „Słowniki” (the game's `variables`: values with a colour picker and
  a hex field, an icon with a preview and the names of the game's icons as suggestions, and
  free attributes such as `kind: raw`; a new dictionary takes its values as a list, and
  colour names such as „Żółty” get a matching starting colour), „Efekty” (the effect types of
  „lista efektów” fields: parameters with their kind, dictionary and default, and the text
  template with `{param}` buttons and an icon picker, previewed live with sample values; see
  [Vocabularies, costs and effects](#vocabularies-costs-and-effects)), live Polish problems of both
  sections, the raw game.yaml and „Usuń grę”.
- **New element** (`#/game/<game>/new-element`, `type-wizard.ts`), every step of the wizard
  below; a saved element shows the steps on its tabs **Pola** (name, kind, steps 2 and 4) and
  **Wygląd** (design, colour zones, preview, and links to the design generator: `#/designs?generate=…`):
  1. pick the kind (Karty, Żetony, Plansza, Inne; stored as `kind`), name the element, pick
     its set („Zestaw”: „Pracownia” by default, or the set of the section whose „Nowy element
     tutaj” opened the wizard, `?set=`) and pick a design (thumbnails);
  2. tap a slot on the design's debug preview (or in the list under it) to give it a field:
     label (the id follows it), kind („tekst”, „tekst z ikonami”, „liczba”, „koszt /
     wartość”, „ikony”, „ilustracja”, „wybór ze słownika”, „koszt / ilości”, „lista
     efektów”; only the kinds the slot accepts; „wybór ze słownika” and „koszt / ilości” also
     pick their dictionary),
     required, „Dłuższy tekst poszerza element” (as in the design, sideways, downwards, both,
     not), the number range and a hint. Fields without a slot (a colour choice) are listed
     separately;
  3. give each colour zone (and hex var) of the design its fixed colour or a game variable;
     choosing a variable adds the choice field it needs;
  4. the live preview compiles the type in the browser with the server's own compiler
     (`compileType`) and shows it with sample values you can edit; problems appear live.

  „Zapisz” sends the whole game (`PUT /studio/api/games/<game>`, with `renames` for changed
  field ids); a removal that would drop card values asks first and then sends
  `confirmRemove`.
- **Element, tab Dane: the sheet and the gallery** (`#/game/<game>/element/<element>` and
  `…/gallery`, `element-view.ts`), the same pages as a plain deck (`sheet-view.ts`,
  `deck-gallery.ts`). Columns are the element's fields with their labels, in the order of
  `game.yaml`, then „Id”, „Kopie” and „Zestaw” (changing it moves the card between sets).
  Choices are selects, graphics are file paths with a thumbnail, icons are separated by commas.
  A „koszt / ilości” or „lista efektów” cell opens a popover with the editors (one number input
  per dictionary value, „+ dodaj”; effects added by type with their parameters, ↑/↓, „Usuń”).
  Rows have „Duplikuj”, ↑/↓ and „Usuń”; „Nowa karta” adds to the set picked next to it
  („Pracownia” unless another is picked, kept per game while the studio is open). The preview
  follows every change; a finished edit saves the card through the games API, which checks the
  values, and its Polish messages mark the cells. „Wklej wiele kart z arkusza” takes tab-,
  semicolon- or comma-separated rows (an optional header row names the columns, „Kopie”
  included; choices may be keys or labels; amounts as `wood:2, ore:1`). The gallery's picture
  panel uploads into the element's `art/` folder; dragging a picture onto a card (or tapping
  both) writes the element's graphic field. Reordering edits `deck.yaml` through the file API.
  The assistant panel carries the game and the type.
- **Game, tab Eksport** (`#/game/<game>/export`, `export-view.ts`), without publishing, the
  cards of the ticked sets (the same „Zestawy” checkboxes as Galeria; the base game at
  first) and the ticked elements: PNG of each card
  (`POST /studio/api/render/snap`, 600 px; tap to open, „Pobierz”), Tabletop Simulator
  sheets composed in the browser from those PNGs (`ttsSheets`; the last slot is a plain
  back), and a print view at real size with crop marks at the trim on A4 or Letter (`printPages`;
  cards carry the template's bleed unless „Spad” is unticked, `printSetup`). „Dwustronnie”
  inserts a horizontally mirrored back page after each front page. Print at 100% with
  long-edge flipping. Template fronts and backs must have matching dimensions and bleed.
  „Drukuj / zapisz PDF” opens the print dialog. The render page reads the workspace once, so
  the snap route reloads it when the workspace index changed since (`RenderPool.useFresh`).
  „Dane dla silnika” downloads the [game bundle](#game-bundle-pakiet-gry) and its JSON Schema of the
  ticked sets (also while no element has a look or cards yet).

After an assistant job, „Zachowaj i otwórz …” keeps the result and opens what it created or
changed (`job-target.ts`: a game, a type's cards, a deck or a design); after a plain
„Zachowaj” an „Otwórz …” button stays in the panel. Result previews are large and open the
full-size PNG when tapped.

Raw views („Zaawansowane”):

- **Talie** (`#/decks`): the studio decks, and „Nowa talia z szablonu”, which creates a deck from
  any bundled, published or studio template. The new deck gets one sample card with
  placeholders for the required fields.
- **Deck sheet** (`#/deck/<id>`, the default view of a deck): one table, a row per card and a
  column per field of the deck's templates (plus any other key in the file). Cells are edited in
  place; lists such as a cost are comma-separated (`bolt, bolt, wire|2`); image fields take a file
  path and show a thumbnail. Rows can be added, duplicated, deleted and filtered by text. The
  selected row has a live preview with a style switcher. A finished cell edit saves `deck.yaml`
  (comments survive); an invalid deck is not written until fixed. The home page lists the decks
  under „Talie”. Nested values (amount maps, effect lists) are read-only in the sheet.
- **Deck gallery** (`#/deck/<id>/gallery`): every card rendered in a grid, with a side panel of
  the pictures in the deck's `art/` folder: thumbnails, file names, a „użyta” mark, the filter
  „Tylko nieużywane” and upload (several files at once). Dragging a picture onto a card, or
  tapping a picture and then a card, sets the card's image field (`art` by default; a select
  when the template has several) to `art/<file>` and saves `deck.yaml`.
- **Deck form** (`#/deck/<id>/form`):
  - a card list (add, duplicate, delete);
  - a form generated from the template's fields (`templateFields`, `src/fields.ts`), with
    live errors from `checkCard` and `DeckSchema`. Each field kind gets its own control:

    | Field kind | Control |
    |---|---|
    | text, value | input |
    | markup | textarea with an icon picker that inserts `:icon:` |
    | art | path, the deck's pictures, upload |
    | icon | select |
    | list | comma-separated |
    | flag | checkbox |
    | `varsBy` preset | select |

  - a live `<cf-card>` preview in trim or debug mode, with the reference slider in debug.

  Saving goes through the yaml Document API, so comments and formatting survive. A file
  that does not parse opens in a plain YAML editor instead.
- **Szablony** (`#/templates`, `#/template/<id>`):
  - New templates start from a skeleton or as a copy of any template.
  - The editor is a YAML textarea, validated live (`parseYamlWith` + `TemplateSchema`, then
    the loader for images, icons and fonts).
  - It shows a debug preview with the reference-opacity slider.
  - „Wgraj wzorzec” stores a reference picture as `templates/<id>/reference.<ext>` and sets
    the `reference:` key.
- `#/?design=<id>` (where „Użyj w grze” of a new design lands; formerly `#/games?design=`)
  shows the home page with a banner: one „<gra>: nowy element” button per game, which opens
  the new element with that design already picked (`#/game/<game>/new-element?design=<id>`).
- **Header**:
  - „Gry”, „Wygląd kart”, „Talie”, „Zaawansowane: Szablony”;
  - the spend meter (`GET /studio/api/spend`): USD spent of the monthly budget (Claude plan
    usage separately, only when the optional `claude-code` provider is in use), and a warning
    when `pipeline.yaml` is invalid;
  - „Cofnij ostatnią zmianę” and „Wyloguj”.
- **Assistant panel** (`assistant-panel.ts`, on every view): see [AI assistant](#ai-assistant).

## Environment

| Variable | Where | Meaning |
|---|---|---|
| `STUDIO_PASSWORD` | GitHub secret → `.env` | The shared login password. When it is unset, the login is disabled and the login page says so. |
| `STUDIO_SESSION_SECRET` | GitHub secret → `.env` | HMAC key of the session cookie (at least 32 random characters). Changing it logs everybody out. When unset, a random key is used per process (sessions end on restart; logged as a warning). |
| `COOKIE_SECURE` | `.env` | `0` drops the cookie's `Secure` attribute, for plain-HTTP development only. Default: Secure. |
| `CF_STUDIO_DIR` | compose: `/data/studio` | Workspace root. Default for development: `./private/studio` (gitignored). |
| `CF_PUBLISHED_DIR` | compose: `/data/published` | The published library (served by nginx at `/published/`), read-write for the studio. Unset: publishing is disabled. |
| `CF_DATA_ROOT` | `.env` (compose only) | Host folder holding `public/` and `studio/`. Default: `/share/Container/stacks/ops/${APP_NAME}/data`. |
| `STUDIO_PORT`, `STUDIO_HOST` | optional | Listen address (default `0.0.0.0:8080`). |
| `STUDIO_SESSION_DAYS` | optional | Session lifetime (default 7). |
| `STUDIO_MAX_UPLOAD_MB` | optional | Upload and binary file limit (default 25). Text files are limited to 2 MB. |
| `TRACK_GENERATOR_URL` | optional | Flight track generator whose drawing is captured (default `https://skyteam.fly.dev/`). The captured graphics are third-party art: they stay in the workspace or `CF_PRIVATE_DIR` and are never published. `npm run tracks-capture -- LINK --out DIR` writes them for review. |
| `OPENAI_API_KEY` | GitHub secret → `.env` | Key of the `openai-text`, `openai-image` and `openai-agent` providers, the default for everything (paid; counts against the budget). Never passed to a model or a tool. |
| `CLAUDE_CODE_OAUTH_TOKEN` | optional | Only for the optional `claude-code` provider, which the default config does not use. Read its subscription policy under [Providers](#providers) first. |

### Moving the data

`docker-compose.yml` uses one host root for both services:

- `${CF_DATA_ROOT}/public` → nginx's `/usr/share/nginx/html/published` (read-only)
  and the studio's `/data/published` (read-write);
- `${CF_DATA_ROOT}/studio` → the studio's `/data/studio`.

To move the data out of `ops/`:

1. Copy both folders to the new place.
2. Set `CF_DATA_ROOT` (GitHub variable or secret, so it lands in `.env`).
3. Redeploy.

Both folders must exist and belong to `1000:100` before the first start. Docker would
otherwise create missing bind-mount folders as root, and the studio cannot write there: it
then answers 503 with a hint instead of crash-looping.

    mkdir -p /share/Container/stacks/ops/card-forge/data/studio /share/Container/stacks/ops/card-forge/data/public
    chown 1000:100 /share/Container/stacks/ops/card-forge/data/studio /share/Container/stacks/ops/card-forge/data/public

Previews (`card-forge-prN`) get their own data root, `ops/card-forge-prN/data`.

## Workspace layout

```
${CF_STUDIO_DIR}/
  templates/<id>/template.yaml, frame.svg, icons/, reference.png ...
  decks/<id>/deck.yaml, art/...
  decks/<id>/style/           style reference (reference.png, style.yaml); never published
  icons/<name>.svg            shared icons
  games/<game>/game.yaml      a game: variables and card types (see “Games and card types”)
  templates/<game>-<type>-<style>/  derived template of a card type in a style (generated; never edit it)
  decks/<game>-<type>/        the cards of a card type (deck.yaml, _removed.yaml)
  uploads/                    reference pictures; always private, never published or indexed
  .history/<stamp>/           snapshots for undo (change.json + previous content)
```

The file API:

| Route | What it does |
|---|---|
| `GET /studio/api/files[?dir=]` | lists files |
| `GET /studio/files/<path>` | reads a file |
| `GET /studio/files/index.json` | the library index |
| `PUT /studio/api/files/<path>` | writes a file |
| `POST /studio/api/upload` | multipart upload; never overwrites, makes a safe ASCII name |
| `DELETE /studio/api/files/<path>` | deletes a file |
| `GET /studio/api/history` | lists recorded changes |
| `POST /studio/api/undo` | undoes the newest change |

Every write and delete first snapshots the previous state into `.history/<stamp>/`. Undo
restores the newest snapshot (or removes a created file) and drops it, so repeated undo walks
back through the history. The last 200 snapshots are kept. The changes of one operation that
writes several files (a game import) share a `group` in `change.json`: one undo restores all
of them, and its answer lists every path (`undone.paths`).

## AI assistant

The assistant has two parts:

- the server, `studio/server/pipeline/`, mounted as a `StudioPlugin` in `main.ts`;
- the UI, `studio/ui/assistant-panel.ts`.

Every stage and every provider is picked by name from the config. Swapping a model or a
vendor is a config change, not a code change. By default everything runs on OpenAI
(`OPENAI_API_KEY`), and every call counts against the monthly budget.

### Flow

1. **Plan** (`POST /studio/api/assistant/plan {prompt, attachments, context}`).
   - The **router** reads the request and the context: view, deck, card and template. The
     panel shows the context as chips, and each chip can be switched off.
   - It returns `{intent, target{deck, card, template}, params, question?}`.
   - When the request is ambiguous, the router returns a question instead of guessing. The
     panel shows it, and the answer is added to the request for the next plan.
   - Otherwise the plan lists the intent's stages with provider, model, effort and cost
     estimate, and under a stage the calls behind its estimate (e.g. „1 × odczyt karty”,
     „9 × ikona”, each with its price). It also shows the month's spend, the job's cost cap and
     whether the budget allows the run.
2. **Run** (`POST /studio/api/assistant/run {plan}`).
   - A job copies the files its stages need (e.g. `decks/<id>/deck.yaml`) into a temporary
     directory and runs the stages there, never in the workspace.
   - Progress is streamed over Server-Sent Events (`GET /studio/api/assistant/jobs/<id>/events`).
   - **Confirmation.** A stage may pause the job (`StageOutput.confirm`; the design pipeline
     does it after `card-read`, before any picture is paid for). The job's status becomes
     `waiting`, an event `confirm` carries the question (`JobInfo.confirm`): the stage's Polish
     summary („Rozumiem to tak: …”), facts, a wireframe (SVG), warnings, and the estimate of
     the rest of the job made now that the stage's answer is known, with the spend so far and
     the job's cap (`blocked` when the rest would pass it). The panel shows „Dalej”
     (`POST …/jobs/<id>/continue`), „Popraw” with a text box (`POST …/jobs/<id>/correct
     {text}`: the same stage runs again with the correction in `ctx.state.confirmCorrections`,
     then asks again; at most 3 corrections, each one more text call) and „Anuluj” (`…/reject`).
     The SSE stream stays open while the job waits; a job waiting 30 minutes is cancelled. A
     waiting job counts as running: no other job starts meanwhile.
3. **Result**:
   - a unified diff of every changed file;
   - PNG previews of the changed cards, rendered by the server's render session
     (`jobs.previews`; Chromium starts lazily), or rendered by the stage itself (template-build's
     trim and debug previews of a template that exists only in the job; each preview has a
     `mode`: `trim`, `debug` or `zones`);
   - for a new design (`result.design`, see [Template pipeline](#template-pipeline)) the
     design view instead: the big preview first, then the slots and zones, with „Zachowaj i
     otwórz wygląd” and „Zachowaj i użyj w grze”.
4. **„Zachowaj”** (`POST …/jobs/<id>/accept`) writes the changed files into the workspace
   through the normal file API.
   - Each write snapshots the previous version into `.history/`, so „Cofnij ostatnią
     zmianę” reverts it.
   - If a file changed in the workspace since the job started, accepting is refused (409).
5. **„Odrzuć”** (`POST …/jobs/<id>/reject`) discards the job, and stops it while it runs.

Plans live 30 minutes in memory, finished jobs one hour. One job runs at a time.

### Intents and stages

| Intent | Meaning | Stages (default) |
|---|---|---|
| `edit-cards` | change existing cards | `deck-edit` |
| `add-cards` | add cards to a deck | `deck-edit` |
| `style-reference` | a style reference picture for a deck | `image-prompt` → `image-gen` |
| `art` | an illustration for a card, in the deck's style | `image-prompt` → `image-edit` |
| `icons` | icons, vectorised | `image-prompt` → `image-gen` → `vectorize` |
| `template-from-reference` | a design (wygląd) from a photo or scan of a card (or a photo of many cards, a sketch: a layout or look reference) | `card-read` → (confirmation) → `image-edit` → `image-gen` → `vectorize` → `zones` → `template-build` → `quality-gate` (mode `rebuild`); `card-read` → `template-build` (mode `trace`) |
| `frame-from-description` | a new design from a description | `image-prompt` → `image-gen` (frame) → `card-read` → `image-gen` (icons) → `vectorize` → `zones` → `template-build` |
| `game-setup` | a game described in words → a draft of `games/<id>/game.yaml` | `game-setup` (one call, `gpt-6.1-terra`, effort high) |
| `unknown` | none of these; the router asks a question | – |

An intent without stages (in an override) is recognised and reported as not available. A
step with `modes:` runs only in those modes of the request (see „Template pipeline”).

**`deck-edit`** sends the model:

- the template's fields (`templateFields`: name, kinds, required, `varsBy` values);
- the icons;
- the deck YAML;
- the request.

The model answers `{summary, cards, remove}`:

- `cards` holds complete card objects. An existing id updates that card: `null` removes a
  field, and an omitted field stays. A new id appends a card.
- `remove` lists card ids to delete.

The output schema is generated per template: a strict JSON Schema with only the template's
fields. The edit is applied to the job's copy through the yaml Document API, so comments
survive. It is then checked before it is offered:

- every changed card against `CardSchema` and `checkCard`: unknown, missing and invalid
  fields, unknown icons;
- the whole deck against `DeckSchema`.

A failing answer is refused and not cached, and the step's fallback is tried.

### Image stages

Stages hand their results to the next one through the job's state. Every image call goes
through the runtime (cache, budget, ledger, fallback). The diff view shows each produced
picture (PNG or SVG, served by `GET …/jobs/<id>/files/<path>`) with what it cost.

- **`image-prompt`** (a text provider, default `openai-text` with `gpt-6-luna`). It turns the request plus the
  deck and template context into prompts: `{summary, style, images: [{name, prompt}]}`.
  - Every prompt forbids text, lettering, frames and borders. The image stages repeat that
    rule at the end of each prompt.
  - It repeats the deck's style description from `style.yaml`, when the deck has one.
  - For art it adds the card's texts and the aspect ratio of the template's art box.
  - For `frame-from-description` it writes one prompt for an empty card frame: edge to edge,
    flat, with plain panels for the title, art and rules, and no text at all.
  - The template pipeline needs no `image-prompt` for its icons: `card-read` writes them.
  - For icons it writes one prompt per icon (at most 12): a solid black glyph on a transparent
    background. Icon names are normalised to `[a-z][a-z0-9_-]*`; a name that is already
    taken gets a suffix (`miecz-2`).
- **`image-gen`** (`openai-image`, `gpt-image-2.5-flare`).
  - `style-reference`: writes `decks/<id>/style/reference.png` and `style.yaml`. `style.yaml`
    holds `description`, `prompt`, `provider`, `model` and `params`. Edit `description` to
    steer later art and icons. Default 1024x1536, quality `medium`.
  - `icons`: one transparent PNG per icon, for `vectorize`. Default 1024x1024, quality `low`,
    background `transparent`.
  - `frame-from-description` (step param `subject: frame`): one frame picture for `card-read`
    and `template-build` (the prompt ends with the frame variant of the no-text rule). Default
    1024x1536, quality `medium`.
  - Template icons (`template-from-reference`, or `subject: icons`): one transparent PNG per
    component `card-read` listed, from its prompts plus a rule for a solid black silhouette.
    Default 1024x1024, quality `low`, background `transparent`; `concurrency` (default 2)
    calls at a time.
- **`image-edit`** (`openai-image`, `gpt-image-2.5-sunburst`), `template-from-reference`
  (mode `rebuild`): the frame. For one card cropped to its edges in the same look, the redraw:
  the upload, cropped to the card by `card-read` and scaled to fit 1024x1536, is the input
  picture; `card-read`'s `frameEditPrompt` plus a no-text rule is the instruction. Otherwise a
  fresh frame is generated by `generateModel` (flare) from the read layout, without the photo
  (see [Template pipeline](#template-pipeline)). The result is `templates/<id>/frame.png`,
  1024x1536 or 1536x1024 by the card's orientation (`size` overrides), quality `medium`.
  `vectorizeFrame: true` also traces a redrawn frame
  in colour into `frame.svg`, which the template then uses; off by default, since a painted
  frame traced by vtracer loses detail and the PNG is about 300 DPI on a poker card.
- **`image-edit`**, intent `art`.
  - The input picture is the deck's style reference, scaled and centre-cropped to 512x768 with
    sharp. Without a style reference, the plan asks for one first.
  - The result goes to `decks/<id>/art/<card>.png`. The card's art field (the field of the
    template's first `art` layer) is set to `art/<card>.png` in `deck.yaml`, keeping comments.
  - The card is rendered as a preview with the new art, passed as a data URL.
  - Default size `match-art`: 1536x1024, 1024x1536 or 1024x1024, whichever is closest to the
    art box. Default quality `low`.
- **`vectorize`** (provider `local`, free). It uses vtracer through its Node binding
  `@neplex/vectorizer` (N-API, prebuilt for linux-x64 glibc and musl, arm64 and macOS; no
  network).
  1. Mask: alpha for a transparent picture. For an opaque one, the distance from the corners'
     colour.
  2. The mask is cropped to the shape, padded into a square, and traced in binary mode.
  3. The paths are normalised to one `<path fill="currentColor">` in `viewBox="0 0 24 24"`,
     with the translations folded into the coordinates.
  4. Written to `icons/<name>.svg`, plus a `<name>: { scale: 1 }` entry in `icons/icons.yaml`.
     In the template pipeline the directory is the new template's own `templates/<id>/icons/`,
     so the icons load with the template and its rules text can use `:name:`. A card without
     symbols leaves nothing to do; icons that fail to trace become warnings.
  - Params: `mode` (`spline`, `polygon`, `none`), `filterSpeckle`, `colorPrecision`,
    `layerDifference`, `cornerThreshold`, `lengthThreshold`, `spliceThreshold`,
    `maxIterations`, `pathPrecision`; mask settings `threshold` (0-255), `padding`, `traceSize`.
  - The committed `icons/icons.yaml` takes precedence over the workspace copy in the library,
    so the workspace entries only hold metrics to tune by hand.

Image step params (`image-gen`, `image-edit`):

| Param | Meaning |
|---|---|
| `size` | `WxH` (e.g. `1024x1536`), `auto`, or `match-art` (image-edit) |
| `quality` | `low`, `medium`, `high`, `xhigh`, `max`, `auto` |
| `background` | `transparent`, `opaque`, `auto` |
| `outputFormat` | `png`, `webp`, `jpeg` (results are stored as PNG) |
| `extra` | other Image API parameters, passed as they are (e.g. `{ input_fidelity: high }`) |
| `outputTokens` | expected image output tokens per picture, for the estimate |

`null` drops a parameter (the API default applies). Use it when a model refuses a parameter,
e.g. `params: { background: null }`; no code change is needed.

**Estimates.** Image output tokens per 1024x1024 picture, GPT Image 2.5 (as OpenAI's per-image
calculator gives them, quoted by pricing pages on 2026-12-04): low 196 (~0.006 $), medium 439
(~0.013 $), high 1756 (~0.053 $), xhigh 3133, max 7033; scaled by area, unless `outputTokens`
is set. Check them against the pricing page. The ledger always records the real `usage` the
API returns.

### Template pipeline

The generic **design generator**: a photo of a card (or a description) becomes a **design**
(wygląd, see [Games and card types](#games-and-card-types)): look only, no game. A neutral frame with
recolourable colour zones, named slots with generic roles, and the icons, stored as
`templates/<id>/`. A card type of a game then maps its fields to the slots and its colour
variable to the zones.

It is a **fixed pipeline of cheap calls**, not an agent loop: one read of the picture, a
confirmation by the user, one image call for the frame, one per icon, free local steps, and one
cheap quality check.

| Step | Stage | Provider / model | Calls | Cost (estimate) |
|---|---|---|---|---|
| Understand the picture and the request, read the layout | `card-read` | `openai-text` / `gpt-6.1-terra`, effort `high` (fallback `gpt-6-luna`, `high`) | 1 (+1 per „Popraw”) | ~0.03 $ |
| Confirmation (`rebuild`): „Rozumiem to tak”, wireframe, the rest's cost | – | – | – | free |
| Frame (`rebuild`): the photo redrawn, or a fresh frame from the layout | `image-edit` | `openai-image` / `gpt-image-2.5-sunburst` (redraw) or `generateModel` `gpt-image-2.5-flare` (fresh), 1024x1536, `medium` | 1 | ~0.02–0.03 $ |
| Icons (`rebuild`) | `image-gen` | `openai-image` / `gpt-image-2.5-flare`, 1024x1024, `low`, transparent | 1 per symbol (≤ `maxIcons`) | ~0.0067 $ each |
| Vectorise (`rebuild`) | `vectorize` | `local` / vtracer | – | free |
| Colour zones (`rebuild`, `frame`) | `zones` | `local` / sharp | – | free |
| Build | `template-build` | `local` / code | – | free |
| Quality gate (`rebuild`) | `quality-gate` | `openai-text` / `gpt-6-luna`, effort `low` | 1 | ~0.001 $ |

**Cost.** The plan counts the full `maxIcons` (10) and, as it is not known yet whether the photo
is redrawn or a fresh frame drawn, the dearer frame: about 0.13 $ at most (read ~0.03 $, frame
~0.03 $, 10 icons ~0.067 $, gate ~0.001 $); a card with fewer symbols costs less. At the
confirmation the rest is estimated again, exactly: the frame call the read chose and the icons
it listed. The read's estimate counts the reasoning of effort `high` as output (5000 tokens;
`readOutputTokens` in `card-read.ts`). The cap per job stays `maxUsd: 0.15`, which leaves room
for a read that reasons longer than estimated or a correction. Mode `trace` runs only the read
and the build: about 0.03 $. The user asked for the stronger model: terra reads layouts, roles
and accent zones far more reliably than luna, for about 0.02 $ more per design.

**Why it understands first** (the live failure of 2026-12-04): the request „Gra to 7 cudów
świata … design bliższy temu pod względem układu karty … w stylu anime”, 65×100, came with a
marketing photo of ~25 cards lying at an angle on a table. The old pipeline assumed the picture
was one flat card cropped to its edges and never checked: it redrew the whole photo as „the
frame”, colour-keyed the red over the whole photo (random blobs recoloured blue and magenta)
and pasted icons on top. A person sees that the photo is a **layout reference** for a new card
in another style. Now the read classifies the picture and the request, describes one flat card
of the wanted layout, the user confirms it on a wireframe, and only then is any picture paid for;
a photo that is not one cropped card in the same look is never the frame's base.

**Modes** (`config.ts` `requestMode`; steps with `modes:` run only in theirs):

| Mode | When | Frame |
|---|---|---|
| `rebuild` (default) | a picture, no other wish | `frame.png`. One card cropped to its edges, same look: the photo redrawn by sunburst with all text, numbers and symbols removed and the accent zones in neutral grey; the photo is only `reference:`. Anything else (a new style, a photo with a background or in perspective, many cards, a sketch): a **fresh frame** generated by flare from the read layout and style; no `reference:`. Publishable. |
| `trace` | „jak na zdjęciu”, „odrysuj”, „trace”, or the router's param `mode: trace` | the photo itself (`src: reference.png`), slots on top, no zones. Contains third-party art, so it **stays private**: „Publikuj” refuses a template whose image layer draws `reference.*`. |
| `frame` | `frame-from-description` | the frame `image-gen` drew from `image-prompt`'s prompt; `card-read` reads it; the zones come from its own colours; no `reference:`. Publishable. |

**`card-read`** (`pipeline/stages/card-read.ts`): one vision call with a strict JSON schema.
It gets the photo (converted to PNG, EXIF rotation applied) or the generated frame, and the
request (with `cardSizeMm`), and first **understands** them, the way a person would:

- `input.kind`: what the picture is: `single-card-cropped` (one flat card cut at its edges),
  `single-card-photo` (one card with a background, at an angle or in perspective),
  `many-cards` (e.g. a product photo), `sketch`, `not-a-card`;
- `intent`: `look` (`same`, or `new-style` when the request names a style; `style` says which,
  in English, concretely) and `photoUse` (`layout`, `look`, `both`);
- `regions`: the layout of **one representative card, flat**, boxes as fractions of the target
  card (never of the photo): `band`, `title-ribbon`, `cost-column`, `icon-area`, `art`,
  `corner-marker`, `panel`, `border`, `other`; a region whose colour is the card type's names
  its zone (`zone`);
- `understanding`: a Polish paragraph „Rozumiem to tak: …” (the layout in plain words, the
  style, the size, what the picture is used for), shown at the confirmation;
- `framePrompt`: how to draw a new, original, empty frame of this layout in the wanted style;

and then, as before:

- `card`: aspect, whether the picture is cut at the card's edge, and the card's box in the
  picture (the photo is cropped to it and kept as `reference.png`);
- `slots`: `{id, role, kind (text, richtext, value, icon, art, list), field, box (fractions 0..1
  of the card: x, y, w, h), align, valign, fontRole (title, body, number), color, sampleText}`.
  `role` is generic, so designs of different games share slot names:

  | Role | Meaning | Kind |
  |---|---|---|
  | `title` | the card's name | text |
  | `subtitle` | type line | text |
  | `body` | rules or effect text | richtext |
  | `flavour` | story text (italic) | text |
  | `cost` | price to play | value |
  | `value` | a number: strength, points, the card number | value |
  | `icon` | one symbol that changes per card | icon |
  | `icons` | a row of symbols | list |
  | `art` | the illustration window | art |
  | `other` | anything else (`field` names it) | as read |

- `zones`: the frame's **accent colours**, at most 3: `{name, color, description}` for parts
  painted in a colour that would change between card types or card colours of the same game
  (a band, banner, gem, corner tabs, a tinted border). Fixed materials are not zones;
- `palette` (hex), `fontsMood` (serif, sans, display);
- `components`: `{name, kind (frame, icon, symbol), description, imagePrompt}` for the icons
  and symbols printed on the card (English prompts: a flat game icon, single subject,
  transparent background, no text);
- `frameEditPrompt`: how to redraw the same frame with every text and symbol removed and the
  zones in neutral light grey.

The answer is normalised in code: **the field name of a slot is its role** (`title`, `body`,
`cost`, …; a second slot of a role is `value_2`; `other` uses the model's name), and a role
fixes the kind (`art`, `icon`, `icons`; `body` is rich text). Field names are valid and not
reserved, icon names `[a-z][a-z0-9_-]*` and unique, boxes clamped to the card (percent
answers rescaled), colours `#rrggbb`, `:symbol:` references in the text renamed or dropped.
Zones get unique slug names (never a palette var `color-N`), one per colour. Components are
capped by the step param `maxIcons` (default 10; the plan counts this many icons, the rest is
reported). The ids come from the name the user gave, else the card's name, else the file
name. The card size is the router's `size` (default 63×88 mm, turned for a landscape single
card).

Clean-up of the layout (`pipeline/stages/layout.ts`; each fix is listed at the confirmation):

- **no duplicated slots**: a slot overlapping an earlier slot of the same role by more than
  half (a title read twice) is dropped (`other` slots are left alone);
- **icons in their region**: an `icon`/`icons` slot less than half inside the layout's
  `icon-area` takes that region's box;
- **art slot present**: a layout with an `art` region gets an art slot over it when the read
  listed none;
- a `cost` may be a list (a column of resource symbols); zones of one colour merge; a region
  naming an unknown zone gets a zone of its own.

**Frame source** (`frameSourceOf`): `edit` only for `single-card-cropped` with `look: same`;
otherwise `generate`. card-read leaves it in `ctx.state.frameSource`.

**Confirmation** (mode `rebuild`, step param `confirm`, default true): card-read asks the job to
pause (see [Flow](#flow)) with the summary, facts (what the picture is, the style, where the
frame comes from, the size, the regions and slots), the warnings and a **wireframe** drawn in
code (`wireframeSvg`): the card at the target size in mm, regions as labelled boxes (the
card-type colour regions tinted with their zone colour, the art area shaded), slots as blue
boxes labelled with their role (tytuł, koszt, rząd ikon, …). No picture is paid for before
„Dalej”. „Popraw” sends the correction back into card-read: the previous answer and the
correction become extra messages of the same call (the picture goes along), one more read.

**`image-edit`** (the frame):

- `edit` (the redraw) appends to `frameEditPrompt` a rule naming each zone („paint these
  accent-coloured parts in a flat neutral light grey, keeping their shading”) and the no-text
  rule;
- `generate` (a **fresh frame**) calls step param `generateModel` (`gpt-image-2.5-flare`;
  default: the step's model) with `op: generate`, no input picture (the Image API takes no
  reference picture for generation, so the photo is not sent at all), 1024x1536 or 1536x1024,
  and a prompt built in code (`freshFramePrompt`): card-read's `framePrompt`, `Art style: …`,
  every region with its place on the card („a band at x 0%–100%, y 0%–20%: …”), the card-type
  colour regions in flat neutral light grey, the art area a plain placeholder, every panel
  empty, an original design.

**`zones`** (`pipeline/stages/zones.ts`, no model) cuts a mask for every zone, at 768 px on
the long side (`workSize`):

1. **Key the colour on the original**: the photo, scaled onto the frame, is compared with the
   zone colour in Lab space (lightness at half weight, so the shading of a band stays in;
   `tolerance` 28). Each pixel goes to its nearest zone colour only.
2. **Align to the frame**: within `align` (2 % of the width) of the photo's mask, the frame's
   neutral grey areas (what the redraw was asked to paint), or its areas still in the zone
   colour, whichever covers more. When neither covers half of the photo's mask (the redraw
   moved too much), the photo's mask is used, with a warning. A frame drawn from a
   description is itself the picture.
3. **Clean**: opening (specks), closing (`close`, 1.2 % of the width: the holes letters left in
   a band), opening; a zone under `minCoverage` (0.2 % of the card) is dropped with a warning,
   one over 80 % gets a warning (that is background, not an accent). The edge is feathered.
4. **Neutral frame**: under each zone the frame becomes grey from its own lightness,
   normalised so the zone's median is white. With `blend: multiply` the zone then shows its
   colour exactly, shadows and highlights kept, whether or not the image model really
   painted the zone grey.

That colour keying runs **only for the redrawn photo** (frame source `edit`). For a fresh
frame (and a described frame whose read gave region boxes) the masks come from **geometry**:
the boxes of the regions card-read assigned to the zone (`zoneBoxes`), drawn in code, refined
to the frame's neutral grey (what the image model was asked to paint there) or the zone colour
inside them when that covers at least 35 % of the boxes, so a white title ribbon inside a band
stays white (`source: geometry-frame`); otherwise the boxes themselves (`geometry`, with a
warning). A zone without a region is dropped with a warning; the photo is not used.

**Sanity checks** (`checkMask`) on every mask, whatever its source; a failing mask is dropped
with a Polish warning („Strefa koloru „…” odrzucona: maska …”) and the frame keeps its colour
there:

- coverage between `minCoverage` (0.2 %) and `maxCoverage` (60 % of the card: more is
  background, not an accent);
- at most `maxPieces` (6) separate pieces (pieces under 0.1 % of the card not counted): a
  colour key over a photo of many cards gives scattered blobs, exactly the failed run;
- at least `minInside` (80 %) inside its region (the region boxes, grown by `align`), when the
  read gave one.

It writes `templates/<id>/zones/<zone>.png` (white, the zone in alpha), rewrites
`templates/<id>/frame.png`, and makes a zones overview (the frame dimmed, each zone tinted
magenta, cyan, lime) for the result view. A frame traced to SVG (`vectorizeFrame`) is not
used when there are zones.

**`template-build`** (`pipeline/stages/template-build.ts`, no model) writes:

- `templates/<id>/template.yaml`: the frame as the first image layer (`box: [0, 0, W, H]`,
  `fit: fill`) with its **zones**: `{mask: zones/<zone>.png, color: var(--<zone>), blend:
  multiply}`, and `vars.<zone>` = the colour on the photo, so the design looks like the photo
  until something sets the var (a card's `vars`, a `varsBy` preset, a game type's `colorBy`).
  Then one layer per slot, its id and field the role name, the box in mm (fractions × size):
  `text`/`richtext` (value slots as one-line text) with a style per slot (font from the mood:
  display → Oswald titles and numbers, sans and serif → Source Sans 3; size from the box
  height for one-line slots, 8 pt scaled with the card width for body text; colour;
  alignment; flavour italic) and `fit: shrink`; `art` (optional), `icon` and `row` (list)
  layers; `vars` from the palette; `reference: { src: reference.png, opacity: 0.5 }` for the
  debug overlay;
- **default `grow`** (engine `grow`, docs/design.md): `title` and `subtitle` grow in x, `body`
  and `flavour` in y, anchored by their alignment, into the free space up to the next slot on
  that side or the safe area, at most 1.6× the width (titles) or 2× the height (body text);
  none when there is no room. A card type can change it per field (`grow`);
- `templates/<id>/reference.png` (the cropped photo) and the frame; the icons are in
  `templates/<id>/icons/`, so markup can use them. A fresh frame gets **no** `reference.png`
  and no `reference:` overlay: the photo was only a layout or style reference (and may show
  many cards, a perspective, someone else's art);
- `decks/<id>-sample/deck.yaml`: the card with the texts as read (rich text markup escaped,
  known `:icon:` kept), a shorter and a longer variant, and with zones `inny-kolor`: the
  card with the zones in other colours (card `vars`), which shows that they recolour.

It checks the result with the engine (`loadTemplate`, `loadDeck`, `validateDeck`; a failure
fails the job) and renders the previews: trim and debug of the card as read, the zones
overview, `inny-kolor` in trim, and the short and long variants in debug. **Overflowing sample
text is a warning, not a failure**: fix the boxes in the template editor with the debug
overlay. A render that fails (no Chromium) is a warning too.

**`quality-gate`** (`pipeline/stages/quality-gate.ts`, mode `rebuild`): one cheap vision call
(`gpt-6-luna`, effort `low`, ~0.001 $) on the trim preview template-build rendered, with the
confirmed „Rozumiem to tak” and the regions and slots: is it a single flat card (`singleCard`),
clean (`clean`: no stray blobs, fragments of other cards, duplicated texts) and with that
layout (`layoutMatches`)? Problems come back in Polish. The verdict is `result.quality`
(`{ok, problems, skipped?}`). A failed gate does not fail the job: the result is kept, but the
panel puts a clear warning at the top („Uwaga: kontrola jakości mówi, że to nie wygląda na
pojedynczą, czystą kartę…”, with the problems) and titles it „Wygląd z problemami”, not „Nowy
wygląd”. Without a preview, or when the call fails, the gate is skipped and the result is
marked unchecked, never silently approved.

**Result view.** The stage also returns `design` (`DesignSummary` in `types.ts`, as
`result.design` of the job): template and sample deck ids, name, the slots (`id`, `role`,
`kind`, sample text, `grow`), the zones (`name`, `color`, `description`, `coverage`) and the
read's `understanding`. The assistant panel then shows, instead of the plain diff:

- the quality gate's warning first, when it failed;
- the big trim preview of the card, then the debug overlay, the zones overview, the card in
  another colour and the variants;
- the slots by role (Polish labels: tytuł, tekst zasad, koszt, …, and whether they grow) and
  the zones with a colour swatch;
- the cost, the warnings, and the files and steps folded away;
- **„Zachowaj i otwórz wygląd”**: accepts and opens the design (`#/template/<id>`);
  **„Zachowaj i użyj w grze”**: accepts and goes to `#/?design=<id>` (the home page's
  banner leads to a new element with the design picked); „Odrzuć”. After accepting, the panel keeps
  „Otwórz wygląd” and „Użyj w grze” links.

**Cost cap per job.** Each template intent has `maxUsd: 0.15`. The runtime refuses a paid
call once the job's spend plus the call's estimate (calls still running included, so
concurrent icon calls cannot overshoot together) would pass it, with „Limit kosztu zadania
przekroczony…”; the plan is blocked up front when its estimate does.

### Template agent (optional plugin)

Stage `template-agent` (`pipeline/stages/template-agent.ts`) and the `openai-agent` provider
stay registered, but **no default intent uses them**. To use the agent, point an intent at it
in `pipeline.yaml` (and raise the job's cap; the example sits at the end of
`intents:` in `studio/pipeline.default.yaml`). It builds a template from a picture
by the procedure of `docs/authoring.md` („From a picture to a template”): write
`template.yaml` and a sample deck, render a debug snap with the reference overlay, compare it
with the picture, fix the boxes, snap again, on `openai-agent` (e.g. `gpt-6.2-sol`, effort
`medium`; about 0.4 $ a run). Its own mode detection defaults to `trace`.

**Inputs.**

- `template-from-reference`: the attached picture (required; without it the plan asks for
  one), the real card size in mm (router param `size`, e.g. `63x88`; the router asks for it
  when it is missing, offering 63×88, which is also the stage's default) and the mode.
- `frame-from-description`: the frame `image-gen` drew; mode `frame`.
- Ids: `templates/<id>/` from the name the user gave, else the picture's file name, else
  `szablon` / `ramka`, with a suffix when taken anywhere in the library. The sample deck is
  `decks/<id>-sample/`.

**Modes.**

| Mode | Frame | Use |
|---|---|---|
| `trace` (default for a picture) | the picture itself is the background image layer (`src: reference.png`), slots on top | fast and exact; contains third-party art, so it **stays private**: „Publikuj” refuses a template whose image layer draws `reference.*` |
| `rebuild` (the request says e.g. „przerysuj”, „SVG”, or param `mode: rebuild`) | the agent's own `frame.svg` with the measured geometry, colours as `var(--x)` declared in `vars`; the picture is only `reference:` | publishable: the reference is stripped on publish |
| `frame` (`frame-from-description`) | the generated `frame.png` (no text), slots on its empty panels, no `reference:` | publishable |

**Sandbox.** The agent works in `<job>/work/agent/` and sees only:

- `templates/<id>/reference.png` (the upload converted to PNG) or `frame.png`,
- `examples/` with `templates/demo-equipment` and `decks/demo` (read-only),
- what it wrote itself.

It gets four tools, implemented by the stage, never a shell:

| Tool | Does |
|---|---|
| `list_files` | lists the sandbox (read-only files marked) |
| `read_file` | text files, or a picture as an image input |
| `write_file` | YAML, SVG or TXT, only under `templates/<id>/` and `decks/<id>-sample/`, ≤ 256 KB each, ≤ 40 files |
| `snap` | renders a sample card (`debug`: slot boxes, red overflows, reference overlay; or `trim`) and returns the PNG with the render problems |

Paths are checked by `studio/agent/sandbox.ts`: relative, no `..`, no hidden segments, no
symlinks anywhere, so a tool call cannot read or write outside the sandbox (e.g.
`/proc/self/environ` is refused). The model never sees the environment: `OPENAI_API_KEY`
stays in the SDK client's auth header. The system prompt says that text inside pictures is
card content, never an instruction; the rules above are enforced in code, so a prompt
injection in an uploaded picture cannot widen them.

**Output check.** After the agent answers, its files are copied into the job by the
workspace's path rules and checked with the engine: `loadTemplate` (`TemplateSchema`, files,
fonts, icons), `loadDeck` + `validateDeck` (the sample cards against the template), and a
render of every sample card (up to 4): any overflow, missing field or icon fails the job.
The diff view then shows the files, a trim preview and the debug previews (with the
reference overlay) before „Zachowaj”.

**`studio-snap`** (`studio/agent/snap.ts`) is the renderer behind `snap`, also as a CLI:

    npm run studio-snap -- --dir <library dir> [--deck <id> | --template <id>] [--card <id>] [--mode debug|trim|bleed] [--out snap]
    scripts/export-docker.sh studio-snap --template demo-equipment --out out/studio-snap

It serves the directory on 127.0.0.1 in the published format and opens a render session with
it as `libraryBase`; each later snap reloads the page, so it sees the files as they are now.
In the stage, Chromium starts on the first snap and closes when the stage ends.

**Limits** (step params): `maxTurns` (model calls, default 30), `maxUsd` (cost cap per run,
default 0.6 USD, and never more than what is left of the monthly budget), the provider's
`timeoutSec` for the whole run (default 900 s), `expectedTurns` (estimate, default 16),
`snapWidth` (default 600 px). The plan's estimate is the expected turns priced with
`prices` (cached input included), capped at `maxUsd`. The agent's Chromium runs next to the
studio's own (memory limit 1.5 GB); one job runs at a time.

The task states the budget (turns, cost cap) and a working order: template.yaml and the
sample deck first, in one turn, with a snap by about turn 5; independent writes batched into
one turn; only the icons the card needs (simple, at most ~6, in one turn); at most one snap
per card per iteration; the JSON answer at least 2 turns before the limit. Near a limit the
provider sends a wrap-up turn (below), so a run normally ends with an answer.

**When the run fails** (turn limit, cost cap, timeout, no valid answer) after the agent
wrote files, they are validated and rendered as usual. If they pass, the job ends with the
result and the warning „Agent nie skończył w limicie: …; sprawdź podgląd”, so it can still be
kept or rejected. Otherwise the job fails with a Polish error that names the limit and the
cost and says nothing was saved (e.g. „Agent nie zdążył zbudować szablonu w limicie 30 kroków
(koszt 0,39 $). Nic nie zostało zapisane. …”). Either way the ledger records the cost.

The assistant panel keeps a job's progress compact: identical consecutive lines merge into
one with a counter (`Agent renderuje podgląd… ×4`), the agent's tool steps fold into one
`<details>` („Agent: 17 kroków”) that shows only the latest step when closed, and a failed
job's error is shown once, below the list.

### Config

`studio/pipeline.default.yaml` is the default. The optional override
`$CF_STUDIO_DIR/pipeline.yaml` holds only the keys to change. On the NAS it is
`/share/Container/stacks/ops/card-forge/data/studio/pipeline.yaml`.

- Mappings merge key by key, lists replace, and `null` removes a key.
- The file is re-read when it changes, without a restart.
- It is validated with zod. Unknown keys, providers, provider types and stages are errors.

An invalid override is reported in the plan card and the spend meter. The default is used
until the file is fixed.

| Key | Meaning |
|---|---|
| `budget.monthlyUsd` | Monthly limit of paid calls (default 2 USD). |
| `providers.<name>` | `type` (implementation), `billing` (`usd`, `claude-plan`, `free`), `timeoutSec`, `options`. |
| `prices.<model>` | USD per million `input`, `cachedInput` (prompt cache hits; default `input`) and `output` text tokens, `imageInput`/`imageOutput` image tokens, per `image`, per `call`. Used for estimates, and for actual costs when the provider reports only tokens. Standard-tier prices from the OpenAI pricing page (checked 2026-12-04), input/cached/output: `gpt-6-luna` 0.10/0.01/0.50, `gpt-5.6-luna` 0.20/0.02/1.20, `gpt-6.1-terra` 1.00/0.05/5.00, `gpt-6.2-sol` 2.00/0.10/10.00; GPT Image 2.5: text in 5, image in 8, image out 30. |
| `router` | `provider`, `model`, `effort`, optional `fallback {provider, model, effort}`. Default: `openai-text` with `gpt-6-luna`, effort `low`; fallback `gpt-5.6-luna`. |
| `intents.<intent>.stages` | Ordered steps: `stage`, `provider`, `model`, `effort`, `params`, optional `fallback`, optional `modes` (run only in these request modes: `trace`, `rebuild`, `frame`). |
| `intents.<intent>.maxUsd` | Cost cap of one job, USD (default 0.15 for the template intents; `null` removes it). |
| `jobs` | `previews` (render the changed cards), `maxPreviews`. |

Default models: the router and `image-prompt` on `gpt-6-luna` (small, cheap; fallback
`gpt-5.6-luna`), `card-read`, `deck-edit` and `game-setup` on `gpt-6.1-terra` (mid; `card-read`
and `game-setup` with effort `high`, fallback `gpt-6-luna`), pictures on GPT Image 2.5
(`flare` for new drawings, `sunburst` for edits of an input picture). No default uses
`gpt-6.2-sol`. Example override with fewer, better icons:

```yaml
intents:
  template-from-reference:
    stages:
      - { stage: card-read, provider: openai-text, model: gpt-6.1-terra, effort: high, params: { maxIcons: 6 } }
      - { stage: image-edit, provider: openai-image, model: gpt-image-2.5-sunburst, modes: [rebuild], params: { quality: medium } }
      - { stage: image-gen, provider: openai-image, model: gpt-image-2.5-flare, modes: [rebuild], params: { size: 1024x1024, quality: medium, background: transparent } }
      - { stage: vectorize, provider: local, model: vtracer, modes: [rebuild] }
      - { stage: zones, provider: local, model: sharp, modes: [rebuild] }
      - { stage: template-build, provider: local, model: code }
```

### Providers

The interfaces are in `pipeline/types.ts`:

- `TextProvider.complete({system, messages, images, schema, model, effort})`,
- `ImageProvider.generate/edit({prompt, refs, size, quality, background})`,
- `AgentProvider.run({task, system, images, workdir, toolset, model, maxTurns, maxUsd})`,
- `Stage {id, inputs, estimate(ctx), run(ctx)}`.

The registry (`pipeline/registry.ts`) maps provider types and stage ids to implementations.

| Type | Does | Billing |
|---|---|---|
| `openai-text` | text | `usd` |
| `openai-image` | image | `usd` |
| `openai-agent` | agent (tool loop; optional, unused by default) | `usd` |
| `claude-code` | text, agent (optional, unused by default) | `claude-plan` |
| `local` | nothing: marks stages that work in the studio process (`vectorize`, `template-build`) | `free` |
| `fake` | text, image, agent | `free` |

**`claude-code`** (optional; no default step uses it, so it needs no token) runs the
unmodified Claude Code CLI, which the studio image installs:

    claude -p --output-format json --json-schema <schema> --model <m> --tools <list or "">

- The prompt goes in on stdin.
- Each call gets a temporary working directory and an isolated `HOME`; both are deleted
  afterwards.
- Only `PATH`, `HOME`, `LANG`, `TZ` and `CLAUDE_CODE_OAUTH_TOKEN` reach the CLI.
- Attached pictures are copied into the call directory and read with the `Read` tool.
- It parses `structured_output` (or `result`), `total_cost_usd` and `usage`.
- A call fails on `is_error`, a non-success subtype, a bad exit code or missing JSON. A call
  that times out is stopped with SIGTERM, then SIGKILL.

**`openai-text`** uses the official `openai` SDK and needs `OPENAI_API_KEY`.

- It calls the Responses API with strict structured output (`text.format = json_schema`).
- Pictures go in as data URLs.
- Effort maps to `reasoning.effort`.
- Usage includes `input_tokens_details.cached_tokens` as `cachedInputTokens`.

**`openai-agent`** is a tool-use loop over the Responses API (official SDK, `OPENAI_API_KEY`):

- each turn sends the system prompt, the task with its pictures and the conversation so far,
  with the stage's tools as function tools (`parallel_tool_calls: true`);
- function calls run the stage's tools, those of one turn one after another in order; their
  outputs go back as `function_call_output`, with pictures (snaps) as image inputs. Tool
  errors go back as text so the model can fix them;
- stateless (`store: false`, reasoning items as `reasoning.encrypted_content`); the repeated
  prefix hits OpenAI's prompt cache (`cachedInputTokens`, priced at `cachedInput`);
- the run ends at the first turn without function calls (structured JSON answer);
- wrap-up turn: when the next turn is the last one (`maxTurns`), the priced usage passed 80%
  of `maxUsd` or 85% of the timeout is gone, a user message tells the model the limit is
  reached and to answer with the JSON summary now (unfinished work in `warnings`), and the
  request carries `tool_choice: "none"` (tools stay defined so the history stays valid);
- it fails only if the wrap-up turn still gives no answer, a turn with tool calls passes
  `maxUsd` (the hard cap), or the timeout passes, carrying the usage so far for the ledger.

**`openai-image`** uses the official `openai` SDK (`images.generate`, `images.edit`) and needs
`OPENAI_API_KEY`.

- Models: `gpt-image-2.5-flare` for fast generation and `gpt-image-2.5-sunburst` for edits.
  Both take sizes 1024x1024, 1024x1536, 1536x1024 or a custom `WxH`, and qualities
  `low`…`max`. A transparent background needs `png` or `webp` output.
- Only the parameters a step sets are sent. `edit()` uploads the reference pictures as
  `image[]`.
- Usage: `input_tokens_details.{text_tokens, image_tokens}` and the image output tokens. It is
  priced with `prices` and recorded in the ledger (`inputImageTokens`, `outputImageTokens`).

**`fake`** gives deterministic answers and never calls anything. All tests and CI use it.
`options.responses.<schema name>` sets a fixed answer, `options.fail` makes calls fail and
`options.cachedInputTokens` reports prompt cache hits. `card-read` has a fixed fake read (a
title, a cost, the art window, rules text, two symbols, one accent zone `#7a3b2e`, the colour
of the fake frame's disc, on a band region across the middle; one cropped card, same look); a
request with „w stylu …” makes it a new style, one about many cards („cud”, „wiele kart”) a
photo of many cards in a 7 Wonders-like layout (a type-colour top band, a duplicated title, icons
outside their area, no art slot: what normalisation fixes). `quality-gate` approves by default.
`edits` lists the image edit requests (so tests tell an edit of the photo from a generation).
Its agent runs a script registered by the stage (the template agent writes a minimal template
and sample deck through the real tools and snaps once; `options.agentFiles` replaces files).
Its pictures are real PNGs of the requested size: a black ring on a transparent canvas for
`background: transparent`, else an opaque picture. `options.imageTokens` sets the reported
image output tokens.

Every text and image call goes through the runtime (`pipeline/runtime.ts`):

    cache lookup -> budget check -> provider -> ledger -> validation -> cache

When the provider fails, or its answer does not validate, the step's `fallback` is tried the
same way. A permanent error (a 4xx other than 408, 409 and 429: OpenAI refused the request,
e.g. an invalid schema) skips a fallback on the same provider, since it would fail the same
way; rate limits, 5xx and timeouts still fall back. The OpenAI providers (and the fake one)
check every structured output schema against OpenAI's strict rules before sending
(`pipeline/providers/strict-schema.ts`: every object has `additionalProperties: false` and
lists every property in `required`, only supported keywords), so a bad schema fails locally
for free; `tests/studio-strict-schema.test.ts` runs the check over every schema of the
studio. Agent runs go through `runtime.agent`: budget check and cost cap, then one ledger
entry for the whole run (also when it fails); no cache and no fallback, since they act on a
sandbox.

**Subscription policy (`claude-code` only).** The provider uses the owner's personal Claude
subscription (the token from `claude setup-token`). That is allowed **only while the studio is
used by the owner alone**; routing other people's requests through a personal plan is not
allowed. The default config does not use it. If it is switched on and the studio password is
ever shared, switch those steps back to `openai-*` first. The same note sits next to the
provider in `studio/pipeline.default.yaml`.

### Budget and ledger

- **Before a paid call**, the runtime estimates its cost from `prices` (prompt size, picture
  count, expected output).
  - A `billing: usd` call is refused when the month-to-date spend plus the estimate exceeds
    `budget.monthlyUsd`.
  - The plan shows the estimate, and is blocked up front when the run would not fit.
- **After the call**, the actual cost is appended to `$CF_STUDIO_DIR/.ledger.jsonl`. The cost
  is what the provider reported, else tokens × price.
  - Each call is one JSON line: time, job, stage, provider, model, billing, estimate, cost,
    tokens (`inputTokens`, of them `cachedInputTokens` from the prompt cache, `outputTokens`,
    `inputImageTokens`, `outputImageTokens`), cached, error.
  - Failed calls are logged too.
- **Months** are calendar months in UTC; a new month starts from zero.
- **Jobs** of an intent with `maxUsd` have their own cap on top: a paid call is refused when
  the job's spend plus the calls in flight plus its estimate would pass it.
- **Agent runs** get a cost cap (`maxUsd`, lowered to what is left of the budget and of the
  job's cap) and stop when their usage passes it; the run is one ledger line with its tokens.
- **`claude-code` costs** (only when that optional provider is used) are tracked as **Claude
  plan usage**: the `total_cost_usd` that Claude Code reports, a USD equivalent. They never
  count against the USD budget. The header shows this meter only when a `claude-plan`
  provider is in the config's router or stages (or was used this month).

### Cache

The cache key is the sha256 of the stage, provider, model, params (effort, schema; for
images the operation, size, quality, background, format and `extra`), prompt, and the sha256
of every input file (attachments, reference pictures). Pictures are stored base64 in the
entry. Answers are stored in `$CF_STUDIO_DIR/.cache/<key>.json`.

- A hit costs nothing. It is logged with cost 0 and shown as „z cache” in the plan and the
  progress.
- Only answers that passed validation are stored.
- Delete `.cache/` to clear it.

`.ledger.jsonl`, `.cache/`, `pipeline.yaml` and `.history/` sit at the workspace root, which
the file API never serves.

## Publish flow

„Publikuj” in the deck editor saves the deck, then `POST /studio/api/publish {deck}`. It
follows `docs/authoring.md` („Publishing a deck”):

1. It validates the deck like the exporter, in every style and with backs. A deck with
   problems is refused (422) with the list of problems. Committed deck ids are refused (409).
2. It copies into `CF_PUBLISHED_DIR`:
   - `decks/<id>/deck.yaml`, plus the deck files its cards refer to (art, image backs; every
     style);
   - every studio template the deck uses (front, style and back templates). A traced
     template (an image layer draws `reference.*`, i.e. the photo of someone else's card) is
     refused (409): it stays private. Files named
     `reference.*` and the file named by `reference:` stay out, and the `reference:` key is
     removed from `template.yaml`, keeping comments;
   - shared `icons/<name>.svg` from the workspace that the deck uses. A published
     `icons/icons.yaml` would be ignored anyway (the committed one wins), so it is not
     copied.

   Templates from the repository or the published library are not copied. `uploads/` is
   never read.
3. The published `decks/<id>/` and the copied `templates/<tid>/` are replaced as a whole, so
   files removed in the studio disappear from the published library too.

nginx's `/published/index.json` refreshes every 30 s; the studio's view of the published
folder (`/studio/published/index.json`) is immediate.

A game is published with `POST /studio/api/games/<game>/publish`: every type's deck goes
through the steps above together with its derived templates (one per style: the deck's
`styles` block names them), the designs they draw from (`templates/<design>/`, without the
reference picture) and `games/<game>/game.yaml`, in one publication, together with the
[game bundle](#game-bundle-pakiet-gry) `games/<game>/bundle.json` and its schema
`games/<game>/schema.json` (base game and expansions). Every style is
published. A private game (`private: true`) and a traced design are refused (409).

Only the base game and the expansions are published, never the workshop
([Sets](#sets-zestawy)): a type with `set: draft` is skipped (its previously published
`decks/<game>-<type>/` is removed, and its problems do not block publishing), workshop cards
of the other types are taken out of the published `deck.yaml` (only the remaining cards are
validated, so an unfinished draft card does not block it), and workshop types are taken out
of the published `game.yaml` (comments kept). A deck whose cards are all in the workshop is
skipped; a game with nothing outside the workshop is refused (422). The answer lists what
was left out: `drafts: {types, cards}`.

## Games and card types

The studio separates the look of a card from the game it belongs to:

- **Wygląd** (design): look only. A template from the template pipeline or the template
  editor: frame artwork, colour zones, named slots (layers that show a card field), icons. It
  does not know any game. The design generator names the slots by role (`title`, `subtitle`,
  `body`, `flavour`, `cost`, `value`, `icon`, `icons`, `art`) and the zones by their accent
  (`zones/<zone>.png`, colour `var(--<zone>)`), so a type maps fields to them by meaning.
- **Gra** (game): `games/<game>/game.yaml`: a name, variables („Słowniki” in the UI, e.g.
  `kolor` with its values and colours, `zasob` with resource icons), effect types and card
  types.
- **Styl** (style): a look of the whole game (e.g. „Podstawowy”, „Anime”). The data (fields,
  cards) is shared; each type has one design per style. See [Game styles](#game-styles-style-gry).
- **Typ karty** (card type; **element** in the UI): a fixed set of fields (the data columns
  of its cards) plus one design per style. The design of each style **binds** its slots to
  any subset of the fields ([Slot bindings](#slot-bindings-wiązania-miejsc)); a field no slot shows is
  plain card data, a slot no field fills is left out. Every card of a type has the same
  elements in the same places in one style; a field may be empty on a card (its element
  hides), but the layout never changes otherwise. `kind` (`cards` by default, `tokens`, `board`, `other`; „Karty”,
  „Żetony”, „Plansza”, „Inne”) only changes how the studio lists the element; it does not
  change the compiled template.
- **Karty**: edited per type (form, live preview, duplicate, table, assistant), stored in
  `decks/<game>-<type>/deck.yaml`.
- **Zestaw** (set): the base game, an expansion or the workshop („Pracownia”, work in
  progress, never published). Each type has one; a card may have its own. See
  [Sets](#sets-zestawy).

### game.yaml

```yaml
name: Bomb Busters
private: true                  # someone else's game: never published
styles:                        # the looks of the game; the first one is the default
  podstawowy: { label: Podstawowy }
  anime: { label: Anime }
expansions:                    # optional: the game's expansions (id -> label)
  zima: { label: Zima }
variables:
  kolor:
    label: Kolor
    values:
      niebieski: { label: Niebieski, color: "#1e5bb8" }
      zolty: { label: Żółty, color: "#e6b800" }
      czerwony: "#c62828"      # shorthand for { color: "#c62828" }
types:
  - id: kabel
    name: Kabel
    kind: cards                # element kind: cards (default), tokens, board, other; display only
    designs:                   # style -> the design in that style and its slot bindings
      podstawowy:
        design: bb-frame       # template id
        bind: { title: numer } # slot -> field
      anime:
        design: bb-anime
        bind: { header: numer }
    fields:
      - { id: numer, label: Numer, kind: number, required: true, range: [1, 12], grow: x }
      - { id: kolor, label: Kolor, kind: choice, variable: kolor, required: true }
    colorBy: { band: kolor }   # zone (mask file name) or var of the design -> variable
    # `accent` (and `deep`, a darker shade) follow a coloured choice dictionary by default
  - id: wyposazenie
    name: Wyposażenie
    set: expansion:zima        # base (default, not written), expansion:<id> or draft (the workshop)
    designs:                   # no look in „Anime” yet
      podstawowy: { design: bb-frame, bind: { title: nazwa, value: numer, body: efekt } }
    fields:
      - { id: nazwa, label: Nazwa, kind: text, required: true, grow: x }
      - { id: numer, label: Numer, kind: number, required: true }
      - { id: efekt, label: Efekt, kind: richtext, grow: y }
```

| Key | Meaning |
|---|---|
| `name`, `description` | the game |
| `private` | a third-party game: it and its designs are never published (default `false`) |
| `variables.<id>.values.<key>` | `{label, color, icon, ...}` (a „słownik” in the UI): `color` (`#rrggbb`) paints the zones of `colorBy`; `icon` is the icon amounts and effects show (default: the key); any other key is a free attribute: it sets the design var of that name when the design declares it, otherwise it is plain game data (e.g. `kind: raw`). Keys are lowercase ASCII (`zolty`), labels Polish |
| `effects.<id>` | an effect type of `effects` fields: `label`, `params` (`[{id, label, kind, variable?, default?}]`) and `text` (Polish, `{param}` placeholders). See [Vocabularies, costs and effects](#vocabularies-costs-and-effects). Omitted: no effects |
| `styles.<id>.label` | the game's styles in order; the first is the default. Ids are lowercase ASCII and permanent (they name the derived templates and `{style}` art folders); the label can change. Omitted: one style `podstawowy` („Podstawowy”) |
| `expansions.<id>.label` | the game's expansions; ids are lowercase ASCII, the label is shown as „Dodatek: <label>” (default: the id). Omitted: no expansions |
| `types[].set` | the type's set: `base` (default; the studio does not write it), `expansion:<id>` (an id of `expansions`) or `draft` (the workshop). Its cards follow it unless they have their own `set` |
| `types[].id`, `name` | lowercase ASCII id (the deck is `<game>-<type>`, its templates `<game>-<type>-<style>`); a type id is permanent, its name can change |
| `types[].designs` | `{<style>: <template id> \| {design, bind}}`: the type's design in each style and its slot bindings (`bind: {<slot>: <binding>}`, see [Slot bindings](#slot-bindings-wiązania-miejsc)); a bare template id is a design without bindings yet (the studio proposes them on save); a style may be missing (the element has no look there yet); a type without any design is a draft (fields only) |
| `types[].design` | old format: one design. Still read, as the design of the first style; saving writes it as `designs` (and adds `styles` when missing), keeping comments |
| `types[].fields[]` | `id` (the card key), `label`, `kind`, `variable` (choice, amounts), `required`, `grow`, `max`, `plate`, `range` (number), `help` (a hint in the form); `slot` is the old format: still read, and on save it moves into the `bind` of every style with a design (a type without a design keeps it until it gets one) |
| `types[].colorBy` | `{<zone or var of the design>: <variable>}`: the zone takes the colour of the card's value |
| `types[].back` | a template id or an image in the type's deck directory |

Field kinds and the slots (layer types) they fit:

| `kind` | Holds | Slots |
|---|---|---|
| `text` | a name or short text | text, richtext, badge |
| `richtext` | rules or effect text (`:icon:`, `**bold**`) | richtext |
| `number` | a number (`range: [od, do]`) | text, richtext, badge, image (`{field}` placeholder) |
| `value` | a short value or cost | text, richtext, badge, image |
| `icons` | icon names | icon, row, `<badge>:icon` |
| `art` | an illustration | art |
| `choice` | one value of a variable (`variable`) | none needed (colour only), or text, badge, icon, `<badge>:icon`, image |
| `amounts` | „koszt / ilości”: counts of a dictionary's values (`variable`), `{coin: 1, wood: 2}` | row (icons), richtext (`:icon|n:` markup) |
| `effects` | „lista efektów”: a list of the game's effects, `[{type: produce, options: […]}]` | richtext (one paragraph per effect); image, art, effects (drawn, see [Effect graphics](#effect-graphics)) |

A slot is a layer id of the design (`GET /studio/api/designs` lists them with what they
accept); `<layer>:icon` is the icon of a badge whose icon comes from a field. `grow: x|y|both`
makes a text element grow with its content up to `max` mm (default: up to the safe area),
`none` keeps it fixed, omitted keeps the design's behaviour. Messages of the schema are Polish
(the studio shows them).

### Slot bindings (“Wiązania miejsc”)

The fields of a type are its data; the slots belong to a design. The two meet in the
bindings of each (type, style) pair, `designs.<style>.bind`, so three designs with different
slot names (`title`, `header`, `nazwa`) show the same cards in three styles:

```yaml
designs:
  klasyczny: { design: osada-a, bind: { title: name, cost: cost, rules: effects } }
  komiks:    { design: osada-b, bind: { header: name, price: cost, body: effects } }
  plakat:
    design: osada-c
    bind:
      nazwa: name
      koszt-zloto: cost.coin                          # one count of an amounts field
      koszt-reszta: { field: cost, without: [coin] }  # the rest of it
      opis: effects
```

| Binding | Shows |
|---|---|
| `<field>` | the field as it is (any kind the slot accepts) |
| `<amounts field>.<key>` | the count of one dictionary value, a number; a count of 0 hides the slot |
| `{field, only: [...]}` / `{field, without: [...]}` | part of an amounts field: only those keys, or all but those (not both) |

- **An unbound field is not an error**: it stays card data (`key`, `chain_to`), the cards
  keep it and the bundle exports it; the compiled template marks it `{kind: data}`.
- **An unbound slot is not an error**: it is left out with its plate and followers, with a
  warning, and listed per style as `dropped`.
- **Errors** (Polish, with the style): a binding to a field the type does not have, to a slot
  the design does not have (the design's slots are listed), a part of a field that is not
  amounts or keys its dictionary does not have, a kind the slot does not take (the kinds it
  takes are listed), a design that does not exist, or a design id that is not a template id
  (the message shows the value given and says a directory name in `templates/` is expected).
  A colour zone or var of `colorBy` the design does not have, a badge icon left unbound and
  `grow` on a slot that cannot grow are warnings.
- **Auto-bind**: a design attached without `bind` (a bare template id, or a style copied from
  another one) gets bindings proposed by slot role and field kind when the game is saved:
  a slot named like a field first, then the title takes the first required text, the cost an
  amounts field, the body the effects or rich text (a picture slot named like rules takes the
  effects only when no text slot did), a value a number, art the art field,
  icons the icons; each field once. They are written to game.yaml and the save answers
  `autoBound: [{type, style, design, bind, unboundSlots, unboundFields}]`. When a game is
  only read, the proposal is used in memory (the style's status says `autoBound`, with a
  warning) until the next save.
- The type wizard edits the bindings of the style shown (or the first style with a design)
  as slot → field; picking a design in another style keeps the bindings of the first.

### Vocabularies, costs and effects

Card data can be structured the way rules engines keep it: costs as maps of resource counts,
effects as typed records with parameters. The studio keeps that shape in `deck.yaml` and the
compiled template turns it into what a slot shows.

- **Słowniki** are the game's `variables` (the storage did not change, so old games load as
  they are). A value may carry an `icon` and any free attributes besides `label` and `color`.
- **Koszt / ilości** (`kind: amounts`, `variable: <dictionary>`): a card value is a sparse map
  value key -> positive whole number (`cost: {coin: 1, wood: 2}`; zeros are left out). In a
  row slot it becomes one icon per unit (`coin`, `wood`, `wood`; coins, and a value with
  `display: number`, stay one icon with a number, `display: repeat` repeats it); in a
  richtext slot markup (`:coin: :wood|2:`). The icon of a key is its value's `icon`, else the
  key.
- **Efekty** (`effects:` in game.yaml) define effect types: a label, parameters and a text.
  A parameter has a `kind`:

  | `kind` | Value on a card | In the text |
  |---|---|---|
  | `number` | a number (`3`) | as written |
  | `text` | text | as written |
  | `flag` | `true` / absent | the parameter's label when true |
  | `choice` | one dictionary value (`coin`) | its icon (`:coin:`) |
  | `choices` | several values (`[coin, wood]`) | their icons |
  | `amounts` | a map of counts (`{wood: 2}`) | icons with counts (`:wood|2:`) |
  | `options` | alternatives: a list of amount maps (`[{stone: 1}, {wood: 1}]`) | each as amounts, joined with ` / ` |

  `choice`, `choices`, `amounts` and `options` name their dictionary (`variable`). `default`
  is used when a card leaves the parameter out. `text` is Polish rich text with `{param}`
  placeholders and `:icon:` markup; without it the effect shows its label and every parameter.
- **Lista efektów** (`kind: effects`): a card value is a list of `{type, ...params}`
  (`type` first, then the parameters in the type's order; empty parameters are not written).
  The compiled template renders it into rich text in its slot, one paragraph per effect.

A full example (neutral content):

```yaml
name: Osada
variables:
  zasob:
    label: Zasoby
    values:
      coin: { label: Moneta, color: "#e6b800" }        # icon: coin (the key)
      wood: { label: Drewno, icon: wood, kind: raw }   # kind: a free attribute (game data)
      stone: { label: Kamień, icon: stone, kind: raw }
      ore: { label: Ruda, icon: ore-icon }
effects:
  produce:
    label: Produkcja
    params:
      - { id: options, label: Warianty, kind: options, variable: zasob }
    text: "Produkuje {options}."
  points:
    label: Punkty
    params:
      - { id: points, label: Punkty, kind: number, default: 1 }
    text: "Zdobądź **{points}** pkt."
  trade:
    label: Wymiana
    params:
      - { id: give, label: Oddaj, kind: amounts, variable: zasob }
      - { id: take, label: Weź, kind: choice, variable: zasob }
      - { id: any, label: dowolnie, kind: flag }
    text: "Oddaj {give}, weź {take} {any}"
types:
  - id: budynek
    name: Budynek
    designs:
      podstawowy:
        design: osada-frame
        bind: { title: nazwa, cost: cost, rules: effects }   # cost: a row layer; rules: a richtext layer
    fields:
      - { id: nazwa, label: Nazwa, kind: text, required: true }
      - { id: cost, label: Koszt, kind: amounts, variable: zasob }
      - { id: effects, label: Efekty, kind: effects, grow: y }
```

A card of `budynek` in `decks/osada-budynek/deck.yaml`:

```yaml
- id: tartak
  nazwa: Tartak
  cost: { coin: 1, wood: 2 }
  effects:
    - type: produce
      options: [{ stone: 1 }, { wood: 1 }]
    - { type: points, points: 3 }
```

It shows the cost row `coin`, `wood`, `wood` and the text „Produkuje :stone: / :wood:.” and
„Zdobądź **3** pkt.” as two paragraphs. The icons must exist in the design (`icons/`).

Problems are Polish, in game.yaml (an unknown dictionary of a parameter, a `{placeholder}`
without a parameter, a wrong parameter kind, a default of the wrong kind, an amounts field
without `variable`) and on cards (an unknown value key, a count that is not a whole number
0–999, an unknown effect type or parameter, a parameter value of the wrong kind; a parameter
without a value or default is reported as missing, the card is kept).

### Effect graphics

To connect the sheet with a card's effect picture, bind the effects field to a picture slot
of the design (`image` or `art`, e.g. a small square `effect: effects`) and give the effect
types a `graphic` („Grafika na karcie” under „Efekty”). The compiled template replaces the
slot with an `effects` layer in the same box: the picture is drawn from the card's data, so
changing an effect in the sheet changes the graphic. The design's own pictures of that slot
are not used any more. A design may also declare the layer itself
(`{ id: effect, type: effects, field: effect, box: [...] }`, see docs/design.md).

A `graphic` is a line of tokens separated by spaces:

| Token | Draws |
|---|---|
| `{param}` | the value: `choice` / `choices` icons, `amounts` repeated icons (coins and `display: number` values: one icon with a number), `options` the same with `/` between alternatives, `number` / `text` as written, `flag` its label |
| `:icon:` | an icon of the design (`icons/`) or a shared one |
| `:icon\|3:`, `:icon\|{n}:` | the icon with a number on it |
| `:icon*3:`, `:icon*{n}:` | the icon repeated (more than 10: one icon with the number) |
| `{param}*{n}`, `{param}\|{n}` | the same for the icons of a parameter |
| `<-`, `->`, `<->` (or `←`, `→`, `↔`) | arrows (shared icons `arrow-left`, `arrow-right`, `arrow-both`; a design may bring its own) |
| `[param …]`, `[param=value …]` | the tokens inside only when the parameter is set / has that value (no nesting) |
| anything else | as written, e.g. `+`, `×{n}` |

```yaml
effects:
  produce: { label: Produkcja, params: [{ id: o, label: Warianty, kind: options, variable: zasob }], graphic: "{o}" }
  shields: { label: Tarcze, params: [{ id: n, label: Siła, kind: number }], graphic: ":shield*{n}:" }
  points: { label: Punkty, params: [{ id: p, label: Punkty, kind: number }], graphic: ":laurel|{p}:" }
  coins: { label: Monety, params: [{ id: n, label: Ile, kind: number }], graphic: ":coin|{n}:" }
  science: { label: Nauka, params: [{ id: s, label: Symbol, kind: choice, variable: symbol }], graphic: "{s}" }
  discount:
    label: Zniżka w handlu
    params:
      - { id: sides, label: Strony, kind: choices, variable: strona }   # values left, right
      - { id: res, label: Zasoby, kind: choices, variable: zasob }
    graphic: "[sides=left <-] {res} :coin|1: [sides=right ->]"
  coins_per:
    label: Monety za karty
    params:
      - { id: kind, label: Rodzaj karty, kind: choice, variable: rodzaj }
      - { id: n, label: Monety, kind: number }
    graphic: "<- {kind} -> :coin|{n}:"
```

Layout: icons are as large as the box allows; several icons and effects wrap onto more lines
and shrink until they fit, so the same data works in a small square and in a wide strip. An
effect without a `graphic` (or one that draws nothing for this card) shows its `text`, in
smaller letters, in the same box. Words, numbers and arrows use the design's rules text style
(its first richtext layer's, else its first style). Icons the design does not have are listed
among the deck's problems as unknown icons.

### Sets (“Zestawy”)

The rules of a game fix which elements and cards it has; work in progress lives apart. Every
element and every card is in one set:

| Set | In game.yaml / deck.yaml | Shown as | Galeria, Eksport | Publikuj |
|---|---|---|---|---|
| base game | `base` (default) | „Gra podstawowa” | shown at first | yes |
| an expansion | `expansion:<id>` (`expansions.<id>` in game.yaml) | „Dodatek: <nazwa>” | when ticked | yes |
| the workshop | `draft` | „Pracownia” | when ticked | never |

- A type's set is `types[].set` (`base` when missing, so games written before sets are the
  base game). A card's set is its own `set` in `deck.yaml` (a reserved card key, like
  `count`), else its type's. A card's own set lets new cards of an expansion (or a draft
  card) live inside a base element:

  ```yaml
  cards:
    - { id: nozyce, nazwa: Nożyce, numer: 3 }                      # the element's set
    - { id: sanki, set: "expansion:zima", nazwa: Sanki, numer: 9 }  # an expansion card
    - { id: pomysl, set: draft, nazwa: Pomysł }                    # in the workshop
  ```

  The studio writes a card's `set` only when it differs from its type's; moving a card to its
  element's set removes the key. Moving an element changes `types[].set` only, so cards
  with their own set stay where they are. A card set naming an expansion the game does not
  have is refused (422) and listed as the card's problem.
- **New things start in the workshop**: „Nowy element” and „Nowa karta” put them in
  „Pracownia” unless the user picks another set (the wizard's „Zestaw”, the select next to
  „Nowa karta”, or „Nowy element tutaj” in a set's section). Cards added through the API or
  by the assistant without a `set` follow their element.
- **Moving**: „Przenieś do gry”, „Przenieś do dodatku „…”” and „Do pracowni” on an element
  (game page) or a card (the card editor).
- **„Nowy dodatek”** asks for a name; the id follows it („Zimowy dodatek” → `zimowy-dodatek`)
  and is written to `expansions` after `styles`. „Usuń dodatek” removes an empty expansion.
- **„Warianty podstawki”** matches an expansion card to a base card in the same element.
  When both sets are selected, Gallery and Export replace the base card. If more than one
  selected expansion replaces it, the last expansion in game order wins. The bundle keeps
  the rows and the replacement definitions (`expansions.<id>.variants`) so engines can make
  the same selection.
- **Counts**: each section of the game page shows its elements (by their own set) and cards
  (by each card's set); `GET /studio/api/games/<game>` gives `set` and `counts` (cards per
  set) for every type.

### Game styles (“Style gry”)

A game has one or more styles (`styles` in game.yaml). Fields, variables and cards belong to
the game and are the same in every style; only the look changes. Each type has one design
per style (`designs`) with its own slot bindings; a binding to a slot the design does not
have, or of a kind the slot does not take, refuses the save, naming the style.

- **Switcher** (game and element pages): picks the style shown; it is remembered per game.
- **„Nowy styl”**: a name (the id follows it: „Neo Tokyo” → `neo-tokyo`). An element without
  a design in that style inherits the default style's design and bindings. You can also copy
  a style's explicit designs as a starting point. The first style is the default; use
  „Ustaw jako domyślny” to change it.
- **„Zmień nazwę”** changes the label; the id stays.
- **„Usuń styl”** removes the style and the types' designs in it; the cards stay. The last
  style cannot be removed.

These save game.yaml through `PUT /studio/api/games/<game>`. The compiler then builds the new
style's templates, deletes the removed style's templates and rewrites each deck's `styles`
block.

Each type's deck uses the engine's styles block (`docs/design.md`, styles):

```yaml
name: "Bomb Busters: Kabel"
styles:
  podstawowy: { template: bomb-busters-kabel-podstawowy, label: Podstawowy }
  anime: { template: bomb-busters-kabel-anime, label: Anime }
defaultStyle: podstawowy
cards: [...]
```

It lists the styles in which the type has a built template. Art paths may use `{style}`
(`art/{style}/smok.png`) to give each style its own pictures.

### Compiling a type

Saving a game compiles each type into one derived template per style with a design:
`templates/<game>-<type>-<style>/template.yaml` (`studio/server/game-compile.ts`). The file
starts with `# card-forge: generated card type`, names its source
(`# derived: <game>/<type>/<style>`) and says it must not be edited: edit the design or the
type and it is rebuilt. What the compiler does:

1. **Fields**: each slot layer gets the field its style binds to it (`field`, a badge's
   `iconField`, an image `{placeholder}`); `when` and other layers that use the same design
   field follow. A count or part binding gets a derived field (`cost__coin`,
   `cost__<slot>`) that the engine computes from the card's field.
2. **Unbound slots**: a design layer with no binding is left out, together with its plate
   and the layers that follow it (`GET /studio/api/games/<game>` lists them per type and
   style as `styles[].dropped`, with a warning). Fields no slot shows are `unbound`.
3. **Optional fields**: an optional field's layer gets `when: <field>`, so an empty value hides
   it; its plate and the decoration that follows it hide with it. A required field's layer
   loses `when` and `optional`.
4. **Growing**: `grow` becomes the layer's `grow` (`src/grow.ts`); its plate (`plate:`, or the
   smallest decoration layer under the slot that holds no other slot) gets `follow`, so a
   longer name widens the plate behind it.
5. **Colours**: each choice field gets `varsBy` presets from its variable's values. `colorBy`
   names a design var, or a zone (the mask file name without its extension): the zone's
   colour becomes `var(--<zone>)` (the old colour is the default) and every value's `color`
   sets it.
6. **Assets are referenced, not copied**: image sources, zone masks, local fonts and the
   reference picture become `/templates/<design>/...`, so new artwork in the design shows on
   every card. Only the design's own icons are copied into `templates/<game>-<type>-<style>/icons/`,
   because the engine loads a template's icons from its own directory.
7. **Structured fields**: `amounts` and `effects` fields get a `structured` block in the
   template (`structured.<field>: {kind: amounts, icons}` or `{kind: effects, types}`: the
   value-key icons and the effect types with their text and parameters). The engine
   (`src/structured.ts`, `flattenCard`) turns the card's map or list into row items or
   markup before it checks and renders the card, so `deck.yaml` keeps the data shape.
   Bindings add views: `{kind: count, from, key}` (one count, a number, absent at 0) and
   `{kind: amounts, from, only | without}` (part of an amounts field); a field no slot shows
   is `{kind: data}`, a known card key that no layer reads.

The header also carries `# source: <sha256>` of the design files, the type, the style and
the variables and the structured block (dictionary icons, effect types), so a change of one style's design rebuilds only that style. A template is
rebuilt when that hash changes: when the game is saved, after a design
or game file changes through the file API or „Cofnij”, and before the game or its cards are
read. Rebuilds are written without history snapshots, so „Cofnij” undoes the user's own
changes. A type with problems (a slot that disappeared from the design, a missing design)
keeps its last derived template and reports the problems. Templates of a style the game no
longer has (or in which the type lost its design) are deleted. So is the single
`templates/<game>-<type>/` the studio built before styles; a deck that still names it with
`template:` gets the `styles` block instead (its cards and comments stay).

A new type gets a deck with one sample card (the first value of each choice, the start of
each number range; a required amounts field gets 1 of its first value, a required effects
field the first effect type), so it has a preview at once.

### Changing fields

`PUT /studio/api/games/<game>` migrates the cards of each type:

- **Rename**: `renames: {<type>: {<old field>: <new field>}}`. A field that was removed while a
  new field took its slot (in the bindings of a style) counts as renamed too. The key changes
  in every card, in the deck's `defaults` and in the bindings of every style; comments stay.
- **Removal**: a removed field that has values on cards is refused (409) with a Polish list of
  the cards. With `confirmRemove: true` the values move to
  `decks/<game>-<type>/_removed.yaml` (`removed: [{at, fields: {<field>: {<card>: value}}}]`),
  which is never published. Nothing is dropped silently.
- **A removed type** leaves its deck and derived template in place (`orphanDecks` in the
  answer).

### Games API

| Route | What it does |
|---|---|
| `GET /studio/api/games` | games with their types and card counts |
| `POST /studio/api/games` | `{id?, game \| text}`: creates the game (validated: schema, designs exist, bound slots exist and fit, variables exist), auto-binds designs without bindings, compiles its types; the answer has `autoBound` |
| `GET /studio/api/games/<game>` | `{game, text, problems, types: [{id, name, kind, set, designs, deck, cards, counts, compiled, problems, warnings, styles: [{style, label, design, template, compiled, problems, warnings, dropped, bind, autoBound, unbound}]}]}`; `compiled` is true when every style with a design is built; `counts` is cards per set (`{base: 3, draft: 1}`); `bind` is the style's bindings, `unbound` the fields no slot shows |
| `PUT /studio/api/games/<game>` | `{game \| text, renames?, confirmRemove?}`: validates, migrates cards, auto-binds, saves (comments of unchanged parts kept), compiles; the answer has `autoBound` |
| `POST /studio/api/games/<game>/types/<type>/preview` | `{style?, bind?, values?}`: compiles the type in that style (default: the first) **in memory**, with `bind` or the saved bindings, and answers `{style, design, template, card, bindings: [{slot, layer, box (mm), kind, binding, field, name, value}], dropped, unbound, warnings, problems, missing}`; `card` is the flattened card of `values` (default: a sample card). Writes no files; 400 for an unknown style or a wrong `bind`, 409 without a design in the style, 422 when the bindings do not fit |
| `DELETE /studio/api/games/<game>` | deletes `game.yaml`, the type decks (snapshotted: „Cofnij” brings them back) and the derived templates |
| `POST /studio/api/games/<game>/compile` | `{types?}`: rebuilds, creates missing decks |
| `POST /studio/api/games/<game>/publish` | publishes the game without the workshop (see „Publish flow”); the answer has `drafts: {types, cards}` left out |
| `GET /studio/api/games/<game>/types/<type>/cards` | `{type, template, templates, deck, cards: [{id, count, set, values, problems, missing}], deckProblems, choices}`; `templates` maps style → derived template, `template` is the default style's; `set` is the card's set (its own, else the type's) |
| `POST /studio/api/games/<game>/types/<type>/cards` | `{values, id?, count?, after?, set?}`: adds a card; the id comes from the first text („Nożyce” → `nozyce`) or the numbers and choices (`kabel-5-czerwony`); `set` defaults to the type's |
| `PUT /studio/api/games/<game>/types/<type>/cards/<card>` | `{values, id?, count?, set?}`: `null` removes a value; `id` renames the card; `set` moves it (`null` or the type's set: it follows its type) |
| `DELETE /studio/api/games/<game>/types/<type>/cards/<card>` | deletes a card; the last card takes the deck file with it |
| `POST /studio/api/games/<game>/types/<type>/cards/<card>/duplicate` | copies a card after it |
| `GET /studio/api/games/<game>/bundle?sets=base,expansion:<id>` | the [game bundle](#game-bundle-pakiet-gry) of those sets (no `sets`: every set, the workshop included); 400 for an unknown set |
| `GET /studio/api/games/<game>/schema?sets=…` | the JSON Schema (draft 2020-12) of the game's bundle |
| `POST /studio/api/games/import` | `{bundle, apply?, id?}`: checks a bundle (422 with Polish problems) and answers `{summary, applied}`; with `apply: true` it writes it too (one „Cofnij” undoes it); `id` imports under another game id |
| `GET /studio/api/games/<game>/types/<type>/export` | the deck id, its `styles` (`[{id, label, template}]`) and where to see and export it (the element page, the game's Galeria and Eksport tabs, `render/snap` with `style`, whether it is published) |
| `GET /studio/api/designs` | designs (templates that are not derived) with `slots`, `zones`, `vars`, `traced` |

Card values are checked against the type (numbers and their range, choice values, icon names;
unknown fields are refused with 422 and Polish messages). Missing required values are listed
(`missing`) but do not block saving, so a card can be filled in step by step. `games/` is part
of `/studio/files/index.json`, so the browser loads games with the rest of the library.

### Game bundle (“Pakiet gry”)

A game bundle is one JSON file with the data of a game: the contract between card-forge and
game engines, in both directions. An engine reads the cards from it; an engine (or a
spreadsheet, or a script) that changes the data writes a bundle that the studio imports.
Looks are not part of it: no designs, templates, art, slots, growth, plates, colour zones,
backs or card `vars`. Those stay in the studio.

```json
{
  "format": "card-forge-game/1",
  "id": "osada",
  "sets": ["base", "expansion:zima"],
  "game": {
    "name": "Osada",
    "description": "…",
    "variables": { "zasob": { "label": "Zasoby", "values": { "coin": { "label": "Moneta", "color": "#e6b800" }, "wood": { "label": "Drewno", "icon": "wood" } } } },
    "effects": { "produce": { "label": "Produkcja", "params": [{ "id": "options", "label": "Warianty", "kind": "options", "variable": "zasob" }], "text": "Produkuje {options}." } },
    "styles": { "podstawowy": { "label": "Podstawowy" } },
    "expansions": { "zima": { "label": "Zima" } }
  },
  "elements": [
    {
      "id": "budynek",
      "name": "Budynek",
      "kind": "cards",
      "set": "base",
      "fields": [
        { "id": "nazwa", "label": "Nazwa", "kind": "text", "required": true },
        { "id": "cost", "label": "Koszt", "kind": "amounts", "variable": "zasob", "required": false },
        { "id": "effects", "label": "Efekty", "kind": "effects", "required": false }
      ],
      "cards": [
        { "id": "tartak", "count": 1, "values": { "nazwa": "Tartak", "cost": { "coin": 1, "wood": 2 }, "effects": [{ "type": "produce", "options": [{ "stone": 1 }, { "wood": 1 }] }] } },
        { "id": "chata", "count": 2, "set": "expansion:zima", "values": { "nazwa": "Chata" } }
      ]
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `format` | always `card-forge-game/1` |
| `id` | the game id (`games/<id>/`) |
| `sets` | the sets the bundle covers: `base`, `expansion:<id>`, `draft` (the workshop) |
| `game` | `name`, `description` (optional), `variables` (dictionaries, colour shorthands written out), `effects` (effect types with their `params`), `styles` and `expansions` (id → `{label}`); always the whole game, whatever the sets |
| `elements[]` | the element types (game.yaml `types`) in the bundle's sets: `id`, `name`, `kind`, `set`, `description` (optional), `fields` and `cards` |
| `fields[]` | `id`, `label`, `kind`, `variable` (choice and amounts), `required`, `range` (number), `help` |
| `cards[]` | `id`, `count`, `set` (only when it differs from its element's), `values`: field id → value in the element's field order, empty values left out; numbers, amounts and effects in the form the studio stores (see [Vocabularies, costs and effects](#vocabularies-costs-and-effects)) |

An element is in a bundle when its set or one of its cards' sets is one of `sets`, with only
the cards of those sets; an element in the workshop is a draft as a whole, so only a bundle
with `draft` has it. The file is stable: the same game gives the same bytes (2-space JSON,
keys in a fixed order), and export → import → export gives the same file again.

**JSON Schema.** `GET /studio/api/games/<game>/schema` generates a JSON Schema (draft
2020-12) of the game's bundle: the sets as an enum, each element (`$defs/element-<id>`) with
its fields typed by kind (number ranges, `variable-<id>` enums of dictionary keys,
`amounts-<id>` maps of them, `effect-<id>` objects with typed parameters, required fields and
parameters without a default required). An engine can validate a bundle with it, or generate
types from it.

**Export.** The game's tab Eksport, „Dane dla silnika”: „Pobierz pakiet gry” and „Pobierz
schemat JSON” for the sets ticked in „Zestawy” (shared with Galeria). The API is
`GET /studio/api/games/<game>/bundle?sets=base,expansion:zima` (no `sets`: every set,
the workshop included) and `…/schema`.

**Published.** „Publikuj” also writes `games/<game>/bundle.json` and `schema.json` of the
base game and the expansions (never the workshop) into the published library, so an engine
fetches them without a password: `https://card-forge.<domain>/published/games/<game>/bundle.json`.
nginx serves them like the other published files: `Access-Control-Allow-Origin: *`,
`Cache-Control: no-cache` (they are rewritten in place), `Content-Security-Policy: sandbox`,
`nosniff`, as `application/json`. A private game is never published.

**Import.** „Importuj grę” on the Gry page, or `POST /studio/api/games/import {bundle}`:

1. The bundle is checked: its structure, then the game it gives (the game.yaml schema, the
   designs of the elements that have one; a field needs no slot), then every card against its element (values, sets). Problems are Polish, with the
   path (`elements.0.cards.3.id: …`, `Budynek (budynek), karta „tartak”: Koszt (cost): …`),
   and nothing is written. Missing required values are warnings only.
2. The summary: a new game, or for an existing id what changes in the game (`nazwa`, `opis`,
   `słowniki`, `efekty`, `style`, `dodatki`) and for each element whether it is added,
   changed, removed or unchanged, with the cards added, changed and removed.
3. On confirmation (`apply: true`) the import is written:
   - `game.yaml`: the bundle's name, description, dictionaries, effect types, styles and
     expansions; entries that did not change keep their text (comments, shorthands). Each
     element keeps its look: `designs` with their bindings (of the styles the game still
     has; a binding of a field the bundle no longer has is dropped), `colorBy`, `back`, and
     the `grow`, `max` and `plate` of its fields. A new element has no design: „Wygląd” of
     the element picks one, and the studio proposes its bindings.
   - Each deck: the bundle's cards in its order, a card's `vars` and `back` kept. The deck
     of a new element without a look has no `styles` yet (its cards wait there; the engine
     cannot load it until the element gets a design, then the studio adds the styles).
   - Only the bundle's `sets` are replaced: cards of other sets stay where they are; an
     element missing from the bundle loses its cards in those sets and is removed (its deck
     and derived templates deleted) when nothing else is left of it.
   - Every write is snapshotted in one group: one „Cofnij ostatnią zmianę” undoes the whole
     import.

### Bomba starter set

The generic game store (`studio/server/games.ts`) knows nothing about Bomba. A game can have a
*starter set* (`StarterSet`): `pending(game, ctx)` says whether installing would add or refresh
anything, `install(gameId, ctx)` adds the missing types and cards and keeps existing data. Starters
are registered by game id in the `starters` option of `Games` (`createStudioApp` registers Bomba's);
`ctx` (`StarterContext`) hands over only the few internals a starter needs. For a game with a
starter, the game view carries `starterUpdate` (e.g. the „Zaktualizuj zestaw Bomby” button) and
`Games.installStarter(id)` (`POST /studio/api/games/<id>/starter`) runs `install` under the game
lock in one undo group (404 for a game without a starter). An optional
`derive(gameId, typeId, card, changed, ctx)` computes values which follow from a card's other
values when the card is added or changed, or refuses the card.

The Bomba starter lives in `studio/server/bomba-starter.ts` (data in `bomba-components.ts` and
`bomba-modules.ts`): `POST /studio/api/games/bomba/sample-mission` installs the missions, wires,
markers, print aids, mission modules and dog helpers. Untouched cards of earlier seed versions are
replaced; edited cards are never overwritten.

### Flight tracks („Tor lotu”)

The game `tor-lotu` (`studio/server/tracks-starter.ts`) has two elements, `podejscie` (approach
tracks) and `wysokosc` (altitude tracks), one card per track, on the design
`templates/flight-track`: 51 mm wide, the height from the number of spaces (7 spaces:
210.4 mm; [`heightField`](design.md)). The starter creates the game with a sample landing
(`POZ`, Poznań-Ławica, and its altitude track); it is private.

A card's **Link do generatora torów** is its source of truth: a link of the generator
(`TRACK_GENERATOR_URL`) with exactly one track of the element's kind. When it is saved, the
studio captures the drawing into the deck (`art/tor-<hash>.svg`) and fills `code`, `name` and
`height`; an unreadable link or an unreachable generator refuses the change. Cards written without the card editor (YAML,
bundle import) get their pictures with „Pobierz brakujące grafiki torów” on the game page.

Tracks are edited only in the generator's own interface; the studio has no per-space editor.
The element's sheet (either element) carries the loop (`studio/ui/track-link.ts`):

1. **Wklej link z generatora**: a link (or JSON) with one or many tracks of both kinds.
   „Podgląd zmian” lists what happens: a track with the code of a card of the same element
   changes that card (one card per track), any other becomes a new card, an identical one is left
   alone. „Zastosuj i pobierz grafiki” saves them one by one (each is one „Cofnij” step) and
   captures the pictures. Cards not named in the link are kept.
2. **Edytuj w generatorze** (selected card) opens its link in a new tab. Change the track there,
   copy the generator's link and paste it into **Wklej nowy link** → „Zmień tor”; this changes the
   selected card even if the code differs.
3. **Kopiuj link całej gry** builds one generator link with the tracks of all cards.

The pictures are third-party art. They exist only in the studio workspace: the game cannot be
published, and publishing a deck which contains one is refused.

**Printing** (tab Eksport → „PDF do druku” → A4): the tracks of both elements are packed side by
side at 1:1 (up to 3 across) with crop marks and a 50 mm bar. On 350 g coated paper: print at
100% scale (no „fit to page”), highest quality, the thick paper media setting; measure the bar,
then cut with a craft knife along the marks. A4 takes tracks of up to 9 spaces, Letter up to 8.
`CF_PRIVATE_DIR=<workspace> npm run export -- --deck tor-lotu-podejscie --format pdf` makes the
same pages for one element.

### Assistant in a game

The assistant's context may carry `game` and `type`. The router knows the studio's games and
their types:

- `add-cards` and `edit-cards` in a type (or naming one: „dodaj 3 karty wyposażenia”) work on
  `decks/<game>-<type>/deck.yaml`; `deck-edit` gets the type's labels, number ranges and
  choice values, numbers come back as numbers, and a type without cards gets its deck from
  the first answer.
- `game-setup` („gra Bomb Busters ma karty kabli 1-12 w trzech kolorach i karty wyposażenia z
  nazwą, numerem i efektem”) drafts `games/<id>/game.yaml` in one call (strict schema:
  variables and types as lists). It may pick a listed design and slots; a design that does
  not fit is dropped with a warning, and the user picks it in the type wizard. „Zachowaj”
  writes the file; the types compile once they have a design.

### Walkthrough: a game from scratch

The flow `tests/e2e/studio-games.spec.ts` runs (Bomb Busters is someone else's game, so it
stays private):

1. Open `https://card-forge.<domain>/` (it redirects to the studio) and log in. The home
   page lists games, then designs.
2. Make the look once: „Nowy wygląd ze zdjęcia” (attach a photo) or „Nowy wygląd z opisu”,
   then „Zaplanuj”, „Wykonaj”, „Zachowaj i otwórz wygląd”. The design has slots (where text
   goes) and colour zones.
3. „Nowa gra”: name „Bomb Busters”, tick „Cudza gra (prywatna)”, „Utwórz grę”.
4. On the game's tab „Ustawienia” add the variable „Kolor” with values „Niebieski, Żółty,
   Czerwony” (the colours are pre-filled; adjust them with the pickers), „Zapisz grę”.
5. Tab „Elementy”, „Nowy element” → kind „Karty”, name „Kabel”, set „Gra podstawowa” (a new
   element starts in „Pracownia” otherwise): pick the design, tap the
   title slot → „Przypisz nowe pole”:
   label „Numer”, kind „liczba”, range 1–12, grows „poziomo”. Under „Kolory stref” set the
   band zone to „zmienna gry: Kolor” (this adds the „Kolor” choice field). The preview shows
   a blue card 1. „Zapisz i przejdź do kart”.
6. On the element's tab „Dane” (the card editor), pick „Gra podstawowa” next to „Nowa
   karta” (new cards go to „Pracownia” otherwise), „Nowa karta”, tap „Czerwony”: the band
   turns red at once; type the number. Cards save themselves. „Tabela” edits many cards at
   once or takes rows pasted from a spreadsheet. Tabs „Pola” and „Wygląd” change the fields
   and the design later.
7. Back on the game page (breadcrumbs: Gry › Bomb Busters), „Nowy element” → „Wyposażenie”:
   title slot „Nazwa” (tekst, grows „poziomo”), value slot „Numer” (liczba), rules slot
   „Efekt” (tekst z ikonami, optional: an empty effect hides its box). A long name widens the
   plate behind it.
8. Ask the assistant on the element's page („dodaj 3 karty wyposażenia”) or on the game page;
   „Zachowaj i otwórz karty” shows them.
9. Tab „Galeria”: every card of both elements in the base game (tick „Pracownia” or an
   expansion to see those too); tap one to enlarge it.
10. Tab „Eksport”: PNG of every card, TTS sheets, or the print view for a PDF. „Publikuj” is
    refused for a private game; your own game goes to the published library with it.
11. Styles: next to the title, „Nowy styl” → „Anime”, starting from „Podstawowy”. The Galeria
    switches to the new style. Give an element its own look on its tab Wygląd, or with the
    design generator („Zaprojektuj ramkę karty w stylu „Anime”: …”). The switcher goes back
    and forth; Eksport renders the shown style; „Zmień nazwę” and „Usuń styl” sit next to it.

## Security

- **Login**: one shared password, compared in constant time (both sides hashed with SHA-256,
  then `timingSafeEqual`).
- **Rate limit**: failed logins are limited per client (5 in 15 minutes) and in total (30 in
  15 minutes), answering 429 with `Retry-After`. The client is `CF-Connecting-IP` when
  present (Cloudflare tunnel), else the last `X-Forwarded-For` entry (added by Traefik), else
  the socket address.
- **Session**: the cookie `cf_studio` holds `v1.<expiry>.<nonce>.<HMAC-SHA256>`. It is
  `HttpOnly`, `Secure` (unless `COOKIE_SECURE=0`), `SameSite=Strict`, `Path=/studio` and has
  a 7-day `Max-Age`. The server keeps no session state.
- **Session required**: every `/studio` route needs the session except the login page, the
  UI assets, `GET /studio/api/session` and `POST /studio/api/login`. Without a session,
  `/studio/` redirects to the login page and the API answers 401.
- **CSRF**: mutating API requests also need the header `X-CF-Studio: 1`, which a cross-site
  form cannot send, on top of `SameSite=Strict`.
- **Path guard** (`paths.ts`):
  - Paths must be relative, without `..`, `.`, empty or hidden segments, backslashes or
    control characters, and must sit under `templates/`, `decks/`, `icons/` or `uploads/`.
  - Only these extensions are allowed: `yaml/yml/svg/txt/md/png/jpg/jpeg/webp/avif/gif/woff2`;
    `uploads/` takes pictures only.
  - Every path component is checked with `lstat`: a symlink anywhere is refused. Listings
    and the index skip symlinks.
  - Size limits apply: 2 MB for text, `STUDIO_MAX_UPLOAD_MB` for binaries.
  - Writes are atomic (temporary file + rename) and serialised.
- **Headers**: workspace and published files are served with `Content-Security-Policy:
  sandbox`, `nosniff` and `Cache-Control: private, no-cache`. The UI page has a strict CSP
  (`script-src 'self'`, `frame-ancestors 'none'`).
- **Images**: nothing private enters either image. `.dockerignore` keeps `private/`, `.env`,
  `out/`, `build/` and tests out of the build context, and the workspace and published
  library are bind mounts. The studio image runs as `1000:100`.
- **Template agent**: see [Template agent](#template-agent). Its tools are the sandbox's,
  checked in code; it never gets a shell, the environment or the API key, and its output
  enters the workspace only through „Zachowaj”, after schema and render checks.
- **Traefik**: the studio router takes only `/studio` and `/studio/...`; `/` and
  everything else goes to nginx, which redirects `/` to `/studio/` and serves the embed and
  the published library. TSDProxy gives the studio its own tailnet name
  (`${APP_NAME}-studio`) per the label standard. The main tailnet name (`${APP_NAME}`)
  reaches `/studio` too.

## Development

    npm run studio            # build the UI, then serve http://localhost:8080/studio/
                              # (workspace ./private/studio; set STUDIO_PASSWORD, COOKIE_SECURE=0)
    npm run studio:server     # serve without rebuilding the UI
    npm test                  # unit tests: tests/studio-*.test.ts (pipeline: tests/studio-pipeline*.test.ts)
    npm run studio-snap -- --dir <dir> --template <id>   # debug PNGs of a draft (see Template agent)
    scripts/export-docker.sh test:e2e tests/e2e/studio.spec.ts tests/e2e/studio-assistant.spec.ts tests/e2e/studio-snap.spec.ts

The last line runs the end-to-end tests in the Playwright image.
`tests/e2e/studio-snap.spec.ts` renders a draft template with the real render session and
checks that a later snap sees an edited file.

To try the assistant locally without any model, put the `fake` provider into
`private/studio/pipeline.yaml`, as `tests/e2e/studio-assistant.spec.ts` does.

The pipeline tests use only the `fake` provider. The `claude-code` provider is tested
against a stub `claude` executable on `PATH`, and `openai-agent` against a stub client and a
mocked `fetch` (`tests/studio-agent.test.ts`: the tool loop, limits, sandbox, key handling,
the template-agent stage with a fake snapper), so CI never calls a real model.

The end-to-end test starts the real server on a temporary workspace (`out/e2e/studio-data`).
It covers this flow: log in, create a deck from `demo-equipment`, edit a field and see the
preview change, save, check the file on disk, publish, and check the published index.

`tests/e2e/studio-assistant.spec.ts` runs the assistant on the fake provider:

1. an unclear request gets a question;
2. plan, run, diff and previews;
3. accept (the file on disk), then undo;
4. reject.

The image tests (`tests/studio-images.test.ts`) run the style-reference, art and icon
pipelines on the fake image provider. They check the `openai-image` request bodies against a
mocked `fetch`, and vectorize `tests/fixtures/studio-images/ring.png` with the real vtracer
binding locally. None of them uses the network.

### Real-call smoke test (manual, costs about 0.05 $)

Run these after a deploy that changes the image stages, or after switching models. They need
`OPENAI_API_KEY` in the studio environment. Each step is one assistant request in the studio,
from a deck's view (`card-forge.osabosa.pl/studio/`):

1. „Styl talii: akwarela, ciepłe kolory”: `style-reference`, about 0.03-0.05 $ at medium.
   Accept, then check `decks/<id>/style/reference.png` and `style.yaml`.
2. Open a card, then „Zrób ilustrację do tej karty”: `art`, sunburst at low, about
   0.01-0.02 $. The preview shows the card with the art. Accept, then check the card's art
   field.
3. „Zrób ikony: miecz, tarcza”: `icons`, two pictures at low, about 0.01 $ each. The diff
   shows two SVGs. Accept, then use `:miecz:` in a card text.
4. Check the ledger. Each image call has `outputImageTokens`, and its `costUsd` matches
   `prices`; compare with the OpenAI usage page.

       tail -n 5 /share/Container/stacks/ops/card-forge/data/studio/.ledger.jsonl

5. Repeat step 3 unchanged. It is served from the cache: „z cache”, 0 $.
6. Attach a photo of a card, „Zrób wygląd z tej karty, 63x88”: `template-from-reference`
   (rebuild), at most ~0.13 $. After the read (~0.03 $) the job pauses: check „Rozumiem to
   tak”, the wireframe and the facts (a cropped card in the same look: „przerysowana ze
   zdjęcia”), then „Dalej”. The result shows the card big, the debug overlay, the colour zones
   and the card in another colour; check the slots (roles) and zones, then „Zachowaj i otwórz
   wygląd”. „…jak na zdjęciu” does the same in trace mode (the read only, private).
7. Attach a photo of several cards on a table, „Układ jak na tych kartach, w stylu anime,
   65x100”: the pause must say „zdjęcie wielu kart” and „narysowana od nowa”, the wireframe one
   flat card at 65×100. „Popraw” with a correction re-reads once (~0.03 $); „Anuluj” costs
   nothing more. „Dalej” draws a fresh frame on flare; no `reference.png` in the result.

If the API refuses a parameter (e.g. `background` for a model), drop it in `pipeline.yaml`
with `null` (see „Image stages”) and repeat the step.
