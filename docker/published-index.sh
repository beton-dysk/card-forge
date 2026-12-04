#!/bin/sh
# Index of the runtime published library (docs/design.md, section 10).
#
# Installed as /docker-entrypoint.d/40-cf-published-index.sh in the nginx image: the stock
# nginx entrypoint runs it before nginx starts. It writes the index once, then refreshes it
# in the background every CF_PUBLISHED_REFRESH seconds, so files added on the NAS show up
# without a redeploy. The published folder is a read-only bind mount, so the index lives
# elsewhere and nginx serves it at /published/index.json (docker/nginx.conf).
#
# Index format: {"generated": <epoch>, "files": [{"path": "decks/x/deck.yaml", "size": 123,
# "mtime": <epoch>}, ...]}. Only regular files under templates/, decks/, icons/, fonts/ and games/
# are listed; hidden files and directories are skipped. A missing or empty folder gives an
# empty list.
#
#   published-index.sh          write the index, then refresh it in the background
#   published-index.sh --once   write the index and exit
#
# Environment: CF_PUBLISHED_ROOT (default /usr/share/nginx/html/published),
# CF_PUBLISHED_INDEX (default /var/cache/cf-published/index.json),
# CF_PUBLISHED_REFRESH (seconds, default 30).

root="${CF_PUBLISHED_ROOT:-/usr/share/nginx/html/published}"
index="${CF_PUBLISHED_INDEX:-/var/cache/cf-published/index.json}"
refresh="${CF_PUBLISHED_REFRESH:-30}"

list_files() {
  [ -d "$root" ] || return 0
  cd "$root" || return 0
  set --
  for top in templates decks icons fonts games; do
    [ -d "$top" ] && set -- "$@" "$top"
  done
  [ $# -gt 0 ] || return 0
  # "<size> <mtime> <path>" per file; symlinks are not followed.
  find "$@" -name '.*' -prune -o -type f -exec stat -c '%s %Y %n' {} + 2>/dev/null
}

write_index() {
  mkdir -p "$(dirname "$index")" || return 1
  tmp="$index.tmp.$$"
  list_files | awk -v now="$(date +%s)" '
    BEGIN { printf "{\"generated\":%d,\"files\":[", now; n = 0 }
    match($0, /^[0-9]+ [0-9]+ /) {
      size = $1; mtime = $2; path = substr($0, RLENGTH + 1)
      # Control characters and backslashes are not valid in library paths; skip such names.
      if (path ~ /[\001-\037\177\\]/) next
      gsub(/"/, "\\\"", path)
      printf "%s\n{\"path\":\"%s\",\"size\":%d,\"mtime\":%d}", (n++ ? "," : ""), path, size, mtime
    }
    END { printf "\n]}\n" }
  ' >"$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$index"
  status=$?
  rm -f "$tmp"
  return $status
}

if ! write_index; then
  echo "$0: cannot write $index" >&2
fi

if [ "${1:-}" != "--once" ]; then
  (
    while sleep "$refresh"; do
      write_index || echo "$0: cannot write $index" >&2
    done
  ) </dev/null >/dev/null &
  echo "$0: published library index at $index (refresh every ${refresh}s)"
fi
