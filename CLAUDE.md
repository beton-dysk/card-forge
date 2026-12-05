# Project: card-forge

Card template engine: turn a card design into a fillable component, render decks to PNG, TTS sheets and print PDFs

Part of the beton-dysk homelab. `main` deploys to `https://card-forge.${DOMAIN}` (and the tailnet) via `.github/workflows/deploy.yml` → QNAP webhook. The rules of the stacks repository's `CLAUDE.md` apply here too: No-Ports, Traefik/TSDProxy label standard, `${VAR}` syntax, English only, Conventional Commits.

## Layout
- `docker-compose.yml`: the service(s). Container, router, middleware and TSDProxy names use `${APP_NAME}`, so preview copies (`card-forge-prN`) never collide with production.
- `lab.toml`: lab tooling config (protected paths, smoke paths, preview, tests, code graph).
- `.github/workflows/`:
  - `validate`: PR check (static checks + `[test] cmd`),
  - `preview`: label `preview` → `card-forge-prN.osabosa.pl`,
  - `deploy`: `main` → build and push `ghcr.io/beton-dysk/card-forge` (`latest`, `sha-<short>`) → production.

## Rules
- Persistent data lives under `/share/Container/stacks/ops/${APP_NAME}/` on the NAS, owned by `1000:100`. Never commit it.
- Secrets come from GitHub Secrets, packed into `.env` on deploy. Previews only receive `PREVIEW_*` secrets (prefix stripped).
- Work in a worktree on a `<type>/<scope>-<slug>` branch. Merge only via `lab land`.

## Development notes
- **Stack:** TypeScript (strict), Vite, vanilla custom elements (`<cf-card>`), zod, yaml, Vitest. Node 22+. Relative imports use `.ts` extensions.
- **Deploy = GHCR image:** GitHub Actions builds the `Dockerfile` and pushes `ghcr.io/beton-dysk/card-forge` (`latest` + `sha-<short>` from `main`, `pr-<N>` from previews). `docker-compose.yml` has no `build:`; it pulls `${IMAGE_TAG:-latest}` with `pull_policy: always`, so the NAS never compiles. The package is public: nothing private may enter the image (`.dockerignore`; card art and runtime data stay in NAS bind mounts).
- **Commands:** `npm run dev` (local dev server for engine work, includes the private library), `npm test`, `npm run typecheck`, `npm run build` (static `dist/` plus the studio UI in `build/studio-ui/`; the nginx image from the Dockerfile serves only the embed module `dist/embed/`, its assets and the published library, and `/` redirects to the studio), `npm run studio` (studio on :8080).
- **Docs:** `docs/design.md` (spec: template/deck format, markup, scaling, fitting, modes, API), `docs/authoring.md` (how to turn a picture of a card into a template; follow it), `docs/studio.md` (the studio).
- **Studio:** a second service `studio` (`Dockerfile.studio`, image `ghcr.io/beton-dysk/card-forge-studio`) serves the password-protected editor under `/studio` (Traefik PathPrefix router with a higher priority than the nginx router). It has a Hono server in `studio/server/` (strip-types) and a UI in `studio/ui/` (`vite build --mode studio`). The workspace is `${CF_DATA_ROOT}/studio`. „Publikuj” copies into `${CF_DATA_ROOT}/public`, the published library served by the nginx image. One host root `CF_DATA_ROOT` (default `/share/Container/stacks/ops/${APP_NAME}/data`) holds both. See `docs/studio.md`.
- **Layout:** `src/` engine (`schema`, `loader`, `markup`, `render`, `fit`, `element`; `src/node/` and `src/vite/` are Node-only), `templates/`, `decks/`, `icons/`, `fonts/fonts.yaml` (OFL `@fontsource/*` registry, always with `latin-ext`).
- **Key decisions:** every length is `calc(var(--mm) * n)` with `--mm` from container query units; text fitting is measured offscreen at 10 px/mm and stored as unitless `--fit`, so line breaks do not depend on render size; `renderCard().ready` resolves with a render report (overflows, missing fields/icons).
- **Copyright:** never commit third-party card scans or art. They go to the private library `CF_PRIVATE_DIR` (default `./private`, gitignored; server: `/share/Container/stacks/ops/card-forge/data`), which only the dev server reads. Demo content must be original.
