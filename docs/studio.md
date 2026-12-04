# card-forge studio

The studio is a password-protected editor at `https://card-forge.<domain>/studio/`. It edits
decks and templates in a private workspace on the NAS, previews cards live, and publishes a
finished deck to the gallery with one click. Everything stays private until „Publikuj”.

Every view has an AI assistant panel. You describe a change (optionally with pictures),
check the plan and its cost, run it, and look at the diff and previews. Then you keep or
discard the result. See [AI assistant](#ai-assistant).

## Architecture

```
browser ── Traefik ─┬─ /studio, /studio/...  (priority 1000) ──> card-forge-studio  (Node, :8080)
                    └─ everything else                       ──> card-forge         (nginx, :80)
```

- **Container `${APP_NAME}-studio`**: image `ghcr.io/beton-dysk/card-forge-studio`
  (`Dockerfile.studio`, built by GitHub Actions like the gallery image; the NAS only pulls).
  - Base: `mcr.microsoft.com/playwright:v1.65.2-noble`, so Node and Chromium are both there.
  - The image also has the Claude Code CLI, for the assistant later.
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
- **UI** (`studio/ui/`): vanilla TypeScript with the `h()` helper and plain CSS, like the
  gallery; UI strings are Polish. `vite build --mode studio` builds it into
  `build/studio-ui/`, part of `npm run build`. Like the gallery, it bundles only the public
  library.
- **Render session**: `POST /studio/api/render/snap` renders a card with the render session
  of `src/export/session.ts`.
  - Chromium starts on the first call and closes after 5 minutes without use.
  - The render page loads the workspace through `?base=/studio/files/` with an internal
    session cookie.

### Libraries in the UI

The UI merges three libraries, like the gallery:

- **bundled**: the repository, in the build;
- **published**: `/studio/published/`, a read-only view of the published folder;
- **studio**: `/studio/files/`, the workspace.

The last two are loaded with `loadPublished`'s format (`index.json` + files), so
`/studio/files/index.json` has exactly the format of `docker/published-index.sh`:
`{"generated": <epoch>, "files": [{"path", "size", "mtime"}]}`.

On a path conflict, bundled files win, then the workspace, then the published folder. So a
studio deck or template must not reuse a committed id.

### UI views

- **Talie** (`#/`): the studio decks, and „Nowa talia z szablonu”, which creates a deck from
  any bundled, published or studio template. The new deck gets one sample card with
  placeholders for the required fields.
- **Deck editor** (`#/deck/<id>`):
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
- **Header**:
  - the spend meter (`GET /studio/api/spend`): USD spent of the monthly budget, Claude plan
    usage separately, and a warning when `pipeline.yaml` is invalid;
  - „Cofnij ostatnią zmianę”, the gallery link and „Wyloguj”.
- **Assistant panel** (`assistant-panel.ts`, on every view): see [AI assistant](#ai-assistant).

## Environment

| Variable | Where | Meaning |
|---|---|---|
| `STUDIO_PASSWORD` | GitHub secret → `.env` | The shared login password. When it is unset, the login is disabled and the login page says so. |
| `STUDIO_SESSION_SECRET` | GitHub secret → `.env` | HMAC key of the session cookie (at least 32 random characters). Changing it logs everybody out. When unset, a random key is used per process (sessions end on restart; logged as a warning). |
| `COOKIE_SECURE` | `.env` | `0` drops the cookie's `Secure` attribute, for plain-HTTP development only. Default: Secure. |
| `CF_STUDIO_DIR` | compose: `/data/studio` | Workspace root. Default for development: `./private/studio` (gitignored). |
| `CF_PUBLISHED_DIR` | compose: `/data/published` | The gallery's published library, read-write for the studio. Unset: publishing is disabled. |
| `CF_DATA_ROOT` | `.env` (compose only) | Host folder holding `public/` and `studio/`. Default: `/share/Container/stacks/ops/${APP_NAME}/data`. |
| `STUDIO_PORT`, `STUDIO_HOST` | optional | Listen address (default `0.0.0.0:8080`). |
| `STUDIO_SESSION_DAYS` | optional | Session lifetime (default 7). |
| `STUDIO_MAX_UPLOAD_MB` | optional | Upload and binary file limit (default 25). Text files are limited to 2 MB. |
| `CLAUDE_CODE_OAUTH_TOKEN` | GitHub secret → `.env` | Token of the owner's Claude subscription (`claude setup-token`) for the `claude-code` provider. Read the [subscription policy](#subscription-policy) first. |
| `OPENAI_API_KEY` | GitHub secret → `.env` | Key of the `openai-text` provider (paid; counts against the budget). |

### Moving the data

`docker-compose.yml` uses one host root for both services:

- `${CF_DATA_ROOT}/public` → the gallery's `/usr/share/nginx/html/published` (read-only)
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
  icons/<name>.svg            shared icons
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
back through the history. The last 200 snapshots are kept.

## AI assistant

The assistant has two parts:

- the server, `studio/server/pipeline/`, mounted as a `StudioPlugin` in `main.ts`;
- the UI, `studio/ui/assistant-panel.ts`.

Every stage and every provider is picked by name from the config. Swapping a model or a
vendor is a config change, not a code change.

### Flow

1. **Plan** (`POST /studio/api/assistant/plan {prompt, attachments, context}`).
   - The **router** reads the request and the context: view, deck, card and template. The
     panel shows the context as chips, and each chip can be switched off.
   - It returns `{intent, target{deck, card, template}, params, question?}`.
   - When the request is ambiguous, the router returns a question instead of guessing. The
     panel shows it, and the answer is added to the request for the next plan.
   - Otherwise the plan lists the intent's stages with provider, model, effort and cost
     estimate. It also shows the month's spend and whether the budget allows the run.
2. **Run** (`POST /studio/api/assistant/run {plan}`).
   - A job copies the files its stages need (e.g. `decks/<id>/deck.yaml`) into a temporary
     directory and runs the stages there, never in the workspace.
   - Progress is streamed over Server-Sent Events (`GET /studio/api/assistant/jobs/<id>/events`).
3. **Result**:
   - a unified diff of every changed file;
   - PNG previews of the changed cards, rendered by the server's render session
     (`jobs.previews`; Chromium starts lazily).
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
| `style-reference` | a style reference picture | not yet (image stages) |
| `art` | an illustration for a card | not yet (image stages) |
| `icons` | icons, vectorised | not yet (image stages) |
| `template-from-reference` | a template from a photo of a card | not yet (agent stage) |
| `frame-from-description` | a new frame from a description | not yet (agent stage) |
| `unknown` | none of these; the router asks a question | – |

An intent without stages is recognised and reported as not available yet.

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
| `prices.<model>` | USD per million `input`/`output` tokens, per `image`, per `call`. Used for estimates, and for actual costs when the provider reports only tokens. |
| `router` | `provider`, `model`, `effort`, optional `fallback {provider, model, effort}`. Default: `claude-code` with `haiku`, effort `low`; fallback `openai-text`. |
| `intents.<intent>.stages` | Ordered steps: `stage`, `provider`, `model`, `effort`, `params`, optional `fallback`. |
| `jobs` | `previews` (render the changed cards), `maxPreviews`. |

Example override that routes everything through OpenAI (see the policy below):

```yaml
router: { provider: openai-text, model: gpt-5-mini, effort: low, fallback: null }
intents:
  edit-cards: { stages: [{ stage: deck-edit, provider: openai-text, model: gpt-5-mini, effort: medium }] }
  add-cards: { stages: [{ stage: deck-edit, provider: openai-text, model: gpt-5-mini, effort: medium }] }
```

### Providers

The interfaces are in `pipeline/types.ts`:

- `TextProvider.complete({system, messages, images, schema, model, effort})`,
- `ImageProvider.generate/edit({prompt, refs, size, quality, background})`,
- `AgentProvider.run({task, workdir, tools, model, maxTurns})`,
- `Stage {id, inputs, estimate(ctx), run(ctx)}`.

The registry (`pipeline/registry.ts`) maps provider types and stage ids to implementations.

| Type | Does | Billing |
|---|---|---|
| `claude-code` | text, agent | `claude-plan` |
| `openai-text` | text | `usd` |
| `fake` | text, image, agent | `free` |

**`claude-code`** runs the unmodified Claude Code CLI, which the studio image installs:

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

**`fake`** gives deterministic answers and never calls anything. All tests and CI use it.
`options.responses.<schema name>` sets a fixed answer, and `options.fail` makes calls fail.

Image providers (t4) and agent stages (t5) plug into the same interfaces.

Every provider call goes through the runtime (`pipeline/runtime.ts`):

    cache lookup -> budget check -> provider -> ledger -> validation -> cache

When the provider fails, or its answer does not validate, the step's `fallback` is tried the
same way.

### Subscription policy

The `claude-code` provider uses the owner's personal Claude subscription (the token from
`claude setup-token`). That is allowed **only while the studio is used by the owner alone**.
Routing other people's requests through a personal plan is not allowed.

If the studio password is ever shared with anyone else, first switch the router and every
stage to `openai-*` (or to an Anthropic API key provider) in `pipeline.yaml`, as in the
example above. The same note is at the top of `studio/pipeline.default.yaml`.

### Budget and ledger

- **Before a paid call**, the runtime estimates its cost from `prices` (prompt size, picture
  count, expected output).
  - A `billing: usd` call is refused when the month-to-date spend plus the estimate exceeds
    `budget.monthlyUsd`.
  - The plan shows the estimate, and is blocked up front when the run would not fit.
- **After the call**, the actual cost is appended to `$CF_STUDIO_DIR/.ledger.jsonl`. The cost
  is what the provider reported, else tokens × price.
  - Each call is one JSON line: time, job, stage, provider, model, billing, estimate, cost,
    tokens, cached, error.
  - Failed calls are logged too.
- **Months** are calendar months in UTC; a new month starts from zero.
- **`claude-code` costs** are tracked as **Claude plan usage**: the `total_cost_usd` that
  Claude Code reports, a USD equivalent. They are shown separately in the header and never
  count against the USD budget.

### Cache

The cache key is the sha256 of the stage, provider, model, params (effort, schema), prompt,
and the sha256 of every input file. Answers are stored in `$CF_STUDIO_DIR/.cache/<key>.json`.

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
   - every studio template the deck uses (front, style and back templates). Files named
     `reference.*` and the file named by `reference:` stay out, and the `reference:` key is
     removed from `template.yaml`, keeping comments;
   - shared `icons/<name>.svg` from the workspace that the deck uses. A published
     `icons/icons.yaml` would be ignored anyway (the committed one wins), so it is not
     copied.

   Templates from the repository or the published library are not copied. `uploads/` is
   never read.
3. The published `decks/<id>/` and the copied `templates/<tid>/` are replaced as a whole, so
   files removed in the studio disappear from the gallery too.

The gallery's index refreshes every 30 s; the studio's view of the published folder
(`/studio/published/index.json`) is immediate.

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
- **Traefik**: the studio router takes only `/studio` and `/studio/...`, so `/` and
  everything else stays with the gallery. TSDProxy gives the studio its own tailnet name
  (`${APP_NAME}-studio`) per the label standard. The gallery's tailnet name reaches
  `/studio` too.

## Development

    npm run studio            # build the UI, then serve http://localhost:8080/studio/
                              # (workspace ./private/studio; set STUDIO_PASSWORD, COOKIE_SECURE=0)
    npm run studio:server     # serve without rebuilding the UI
    npm test                  # unit tests: tests/studio-*.test.ts (pipeline: tests/studio-pipeline*.test.ts)
    scripts/export-docker.sh test:e2e tests/e2e/studio.spec.ts tests/e2e/studio-assistant.spec.ts

The last line runs the end-to-end tests in the Playwright image.

To try the assistant locally without any model, put the `fake` provider into
`private/studio/pipeline.yaml`, as `tests/e2e/studio-assistant.spec.ts` does.

The pipeline tests use only the `fake` provider. The `claude-code` provider is tested
against a stub `claude` executable on `PATH`, so CI never calls a real model.

The end-to-end test starts the real server on a temporary workspace (`out/e2e/studio-data`).
It covers this flow: log in, create a deck from `demo-equipment`, edit a field and see the
preview change, save, check the file on disk, publish, and check the published index.

`tests/e2e/studio-assistant.spec.ts` runs the assistant on the fake provider:

1. an unclear request gets a question;
2. plan, run, diff and previews;
3. accept (the file on disk), then undo;
4. reject.
