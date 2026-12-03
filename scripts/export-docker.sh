#!/usr/bin/env bash
# Runs a card-forge npm script (export, snap, test:e2e) inside the official Playwright image,
# for hosts without Chromium system libraries (e.g. the server's terminal container).
#
#   scripts/export-docker.sh export --deck demo --format png
#   scripts/export-docker.sh snap --deck demo --card kabel --mode debug
#   scripts/export-docker.sh test:e2e
#
# The image tag matches the installed @playwright/test version. The repository is mounted
# at its own path, CF_PRIVATE_DIR (default ./private) read-only at /private and, when set,
# CF_PUBLISHED_DIR read-only at /published. The container runs as 1000:100 with limited
# memory; output lands in out/ of the repository.
#
# Environment: CF_PRIVATE_DIR, CF_PUBLISHED_DIR, CF_DOCKER_MEMORY (default 1g),
# CF_PLAYWRIGHT_IMAGE (override).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ $# -lt 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
fi
script="$1"
shift

# Playwright version: installed package first, then the lock file.
version=""
if [[ -f "$root/node_modules/@playwright/test/package.json" ]]; then
  version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$root/node_modules/@playwright/test/package.json" | head -n 1)"
fi
if [[ -z "$version" ]]; then
  version="$(awk '/"node_modules\/@playwright\/test"/ { found = 1 } found && /"version"/ { gsub(/[",]/, "", $2); print $2; exit }' "$root/package-lock.json")"
fi
if [[ -z "$version" ]]; then
  echo "export-docker: cannot find the @playwright/test version (run npm install)" >&2
  exit 1
fi
image="${CF_PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v${version}-noble}"

private="${CF_PRIVATE_DIR:-private}"
[[ "$private" = /* ]] || private="$root/$private"

args=(
  --rm --init
  --user 1000:100
  --memory "${CF_DOCKER_MEMORY:-1g}"
  --shm-size 256m
  -v "$root:$root"
  -w "$root"
  -e HOME=/tmp
  -e npm_config_cache=/tmp/.npm
  -e npm_config_update_notifier=false
  -e CI="${CI:-}"
)
if [[ -d "$private" ]]; then
  args+=(-v "$private:/private:ro" -e CF_PRIVATE_DIR=/private)
fi
published="${CF_PUBLISHED_DIR:-}"
if [[ -n "$published" ]]; then
  [[ "$published" = /* ]] || published="$root/$published"
  if [[ -d "$published" ]]; then
    args+=(-v "$published:/published:ro" -e CF_PUBLISHED_DIR=/published)
  fi
fi
[[ -t 0 && -t 1 ]] && args+=(-t)

if [[ ! -d "$root/node_modules/@playwright/test" ]]; then
  echo "export-docker: installing dependencies (npm ci) in $image" >&2
  docker run "${args[@]}" "$image" npm ci --no-audit --no-fund
fi

exec docker run "${args[@]}" "$image" npm run --silent "$script" -- "$@"
