#!/usr/bin/env bash
# Sign-in page height check (TASK-925): renders the page in WebKit at the required logical sizes, one JSON line.
# WebKit needs libraries a desktop host may lack, so it runs in Playwright's own image (Docker).
# Usage: run.sh [--source <OsLoginShell.js>] [--lang en,es,ta,hi,ar]
#   --source checks another copy of OsLoginShell.js (e.g. `git show HEAD~1:<path> > old.js`).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../../../../.." && pwd)"
mounts=(-v "$repo:$repo:ro")
args=("$@")
for i in "${!args[@]}"; do
  if [ "${args[$i]}" = --source ]; then
    src="$(cd "$(dirname "${args[$((i + 1))]}")" && pwd)/$(basename "${args[$((i + 1))]}")"
    args[$((i + 1))]="$src"; mounts+=(-v "$src:$src:ro")
  fi
done
docker run --rm --ipc host "${mounts[@]}" -w "$here" \
  "${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.59.1-noble}" \
  sh -c 'cd /tmp && npm init -y >/dev/null && npm i --silent playwright-core@1.59.1 >/dev/null && PLAYWRIGHT_CORE=/tmp/node_modules/playwright-core/index.mjs node "$0/measure.mjs" "$@"' "$here" "${args[@]}"
