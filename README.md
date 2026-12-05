# card-forge

Card template engine: turn a card design into a fillable component, render decks to PNG, TTS sheets and print PDFs

Created from **beton-dysk/nas-app-template**: a static Nginx site wired into the homelab conventions.
- Traefik + TSDProxy labels, with names scoped by `${APP_NAME}`.
- Deploys to the QNAP webhook on every merge to `main`.
- PR previews at `<app>-pr<N>.osabosa.pl`.
- lab agent tooling.

## Create a new project from this template

Use `/lab:new-project <name> "<description>"` in Claude Code, or `lab new-project` from the stacks repository. It creates the repository from this template and replaces the APP_NAME / DESCRIPTION placeholders. Then it deploys to `https://<name>.osabosa.pl`.

## Files

| File | Purpose |
|---|---|
| `Dockerfile`, `docker/nginx.conf` | nginx image: the embeddable module (`/embed/card-forge.js`, `/assets/`) and the published library (`/published/`) that other apps load; `/` redirects to the studio. `.dockerignore` keeps repository files out of the image. |
| `docker-compose.yml` | Service definition with the standard labels; never add `ports:`. Pulls `ghcr.io/beton-dysk/card-forge:${IMAGE_TAG:-latest}` (`pull_policy: always`), no local build. |
| `lab.toml`, `CLAUDE.md` | Agent tooling configuration and project rules. |
| `.github/workflows/deploy.yml` | `main` → build and push both images (nginx and studio) to GHCR (`latest`, `sha-<short>`), then the QNAP webhook (`/hooks/deploy-project`) pulls them. Needs the `WEBHOOK_SECRET` secret. |
| `.github/workflows/validate.yml` | PR check: homelab policies (`.github/lab/labcheck.py`) and `[test] cmd`. |
| `.github/workflows/preview.yml` | Label a PR `preview` to build `:pr-<N>` and deploy `<app>-pr<N>.osabosa.pl` (`IMAGE_TAG=pr-<N>`); removed when the PR closes. |

## Studio

card-forge is the studio: `https://card-forge.osabosa.pl/` redirects to `https://card-forge.osabosa.pl/studio/`, a password-protected editor (there is no public gallery). Its home lists games; a game has elements (karty, żetony, plansza, inne), a Galeria of all its cards, export (PNG, TTS, PDF) and settings. It edits games, designs, decks and templates in a private workspace, previews cards live and publishes finished cards to the published library, which other apps (e.g. boardgame-studio) load through the embed ([docs/embed.md](docs/embed.md)). It runs as a second container (`Dockerfile.studio`, `ghcr.io/beton-dysk/card-forge-studio`). It needs the `STUDIO_PASSWORD` and `STUDIO_SESSION_SECRET` secrets. See [docs/studio.md](docs/studio.md).

## Image (GHCR)

The NAS never builds: GitHub Actions pushes `ghcr.io/beton-dysk/card-forge` and `ghcr.io/beton-dysk/card-forge-studio`, and the webhook only runs `docker compose pull` / `up`. Both packages must be **public** (or the NAS needs `docker login ghcr.io`). Check it under GitHub → beton-dysk → Packages → card-forge → Package settings → Change visibility. Never put private files (card scans/art, `.env`) into the build context; `.dockerignore` keeps them out.
