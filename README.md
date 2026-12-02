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
| `Dockerfile`, `index.html` | The app: replace them with the real service. `.dockerignore` keeps repository files out of the image. |
| `docker-compose.yml` | Service definition with the standard labels; never add `ports:`. |
| `lab.toml`, `CLAUDE.md` | Agent tooling configuration and project rules. |
| `.github/workflows/deploy.yml` | `main` → QNAP webhook (`/hooks/deploy-project`). Needs the `WEBHOOK_SECRET` secret. |
| `.github/workflows/validate.yml` | PR check: homelab policies (`.github/lab/labcheck.py`) and `[test] cmd`. |
| `.github/workflows/preview.yml` | Label a PR `preview` to deploy `<app>-pr<N>.osabosa.pl`; removed when the PR closes. |
