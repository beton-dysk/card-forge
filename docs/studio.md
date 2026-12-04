# card-forge studio

The studio is a password-protected editor at `https://card-forge.<domain>/studio/`. It edits
decks and templates in a private workspace on the NAS, previews cards live, and publishes a
finished deck to the gallery with one click. Everything stays private until „Publikuj”.

The AI assistant is a later step: every view already has an empty assistant panel
(`studio/ui/assistant.ts`), and the server takes route plugins (`StudioPlugin` in
`studio/server/app.ts`).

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
- **Header**: a spend placeholder (`GET /studio/api/spend`), „Cofnij ostatnią zmianę”, the
  gallery link and „Wyloguj”.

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
    npm test                  # unit tests: tests/studio-*.test.ts
    scripts/export-docker.sh test:e2e tests/e2e/studio.spec.ts   # end to end in the Playwright image

The end-to-end test starts the real server on a temporary workspace (`out/e2e/studio-data`).
It covers this flow: log in, create a deck from `demo-equipment`, edit a field and see the
preview change, save, check the file on disk, publish, and check the published index.
