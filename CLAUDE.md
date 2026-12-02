# Project: {{APP_NAME}}

{{DESCRIPTION}}

Part of the beton-dysk homelab. `main` deploys to `https://{{APP_NAME}}.${DOMAIN}` (and the tailnet) via `.github/workflows/deploy.yml` → QNAP webhook. The rules of the stacks repository's `CLAUDE.md` apply here too: No-Ports, Traefik/TSDProxy label standard, `${VAR}` syntax, English only, Conventional Commits.

## Layout
- `docker-compose.yml`: the service(s). Container, router, middleware and TSDProxy names use `${APP_NAME}`, so preview copies (`{{APP_NAME}}-prN`) never collide with production.
- `lab.toml`: lab tooling config (protected paths, smoke paths, preview, tests, code graph).
- `.github/workflows/`:
  - `validate`: PR check (static checks + `[test] cmd`),
  - `preview`: label `preview` → `{{APP_NAME}}-prN.osabosa.pl`,
  - `deploy`: `main` → production.

## Rules
- Persistent data lives under `/share/Container/stacks/ops/${APP_NAME}/` on the NAS, owned by `1000:100`. Never commit it.
- Secrets come from GitHub Secrets, packed into `.env` on deploy. Previews only receive `PREVIEW_*` secrets (prefix stripped).
- Work in a worktree on a `<type>/<scope>-<slug>` branch. Merge only via `lab land`.

## Development notes
<!-- Stack, how to run it and its tests, important decisions. Keep it short. -->
