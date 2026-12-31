#!/bin/sh
# Downloads every input in sources.tsv into $1 and checks its sha256. usage: fetch.sh <data-dir> [sources.tsv]
set -eu
D="$1"; S="${2:-$(dirname "$0")/sources.tsv}"
grep -v '^#' "$S" | while IFS="$(printf '\t')" read -r file sha url _; do
    mkdir -p "$D/$(dirname "$file")"
    [ -s "$D/$file" ] || { curl -fsSL --retry 5 --retry-all-errors -C - -o "$D/$file.part" "$url"; mv "$D/$file.part" "$D/$file"; }
    [ "$sha" = - ] || echo "$sha  $D/$file" | sha256sum -c --quiet
    echo "ok $file"
done
