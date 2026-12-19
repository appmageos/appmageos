#!/usr/bin/env bash
# Loading/caching proof: plays the synthetic film with the BASE player ("old") and the working tree ("new") under one
# network profile, one JSON line each. Profiles: lan (100 Mbit/s, 2 ms), internet (10 Mbit/s swinging ±50 %,
# 150 ms RTT, Range stripped, no event stream: a buffering proxy), wan (internet with Range kept). Needs ffmpeg, Chrome and PLAYWRIGHT_CORE.
# Usage: run.sh <lan|internet|wan> [old|new|both] [chromium|webkit]   (webkit runs in the Playwright image, Docker)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export WORK="${WORK:-${TMPDIR:-/tmp}/studio-preview-loading}"
"$here/make-media.sh" >/dev/null
mkdir -p "$WORK/old-player"
for f in $(git -C "$here" ls-tree --name-only "${BASE:-HEAD}" ../../../src/client/preview/); do git -C "$here" show "${BASE:-HEAD}:./$f" > "$WORK/old-player/$(basename "$f")" 2>/dev/null || git -C "$here" show "${BASE:-HEAD}:$f" > "$WORK/old-player/$(basename "$f")"; done
case "${1:-lan}" in
  lan) export RATE_MBIT=100 RTT_MS=2 VARY=0 STRIP_RANGE=0 NO_SSE=0 ;;
  internet) export RATE_MBIT=10 RTT_MS=150 VARY=0.5 STRIP_RANGE=1 NO_SSE=1 ;;
  wan) export RATE_MBIT=10 RTT_MS=150 VARY=0.5 STRIP_RANGE=0 NO_SSE=1 ;;   # the internet profile with Range kept
  *) echo "unknown profile $1" >&2; exit 2 ;;
esac
port="${PORT:-$((47911 + RANDOM % 500))}"
PORT="$port" node "$here/serve.mjs" & server=$!
trap 'kill $server' EXIT
sleep 1
which="${2:-both}"
for e in old new; do
  [ "$which" = both ] || [ "$which" = "$e" ] || continue
  if [ "${3:-chromium}" = webkit ]; then
    # WebKit needs libraries a desktop host may lack: it runs in Playwright's own image (host network: the server above)
    pwdir="$(cd "$(dirname "$PLAYWRIGHT_CORE")" && pwd)"
    diag=(); [ -n "${DIAG:-}" ] && diag=(-v "$(dirname "$DIAG"):$(dirname "$DIAG")" -e DIAG)
    docker run --rm --network host --ipc host -v "$here:/h:ro" -v "$pwdir:/pw:ro" -e PLAYWRIGHT_CORE=/pw/index.mjs \
      -e EDIT_AT -e JUMP_AT -e JUMP_TO -e LIMIT_S -e OPEN_LIMIT_MS "${diag[@]}" \
      "${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.59.1-noble}" node /h/run.mjs "$e" "http://127.0.0.1:$port" webkit
  else
    PROFILE="$1" node "$here/run.mjs" "$e" "http://127.0.0.1:$port" chromium
  fi
done
