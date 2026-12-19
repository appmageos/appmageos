#!/usr/bin/env bash
set -euo pipefail

# Garbage-collect the shared CAS chunk store (TASK-229, spec §19).
#
# NEVER `rclone sync --delete` a CAS store: a retained older release's
# .caibx references chunks that do not appear in the newest release. GC
# must compute the LIVE set as the union of chunks referenced by every
# .caibx we intend to keep, then prune only what nothing references.
#
# Runs SEPARATELY from publishing -- a failed publish must never delete
# chunks a previous release needs.
#
# Usage:
#   scripts/gc-chunk-store.sh [updates-dir] [--keep <version> ...] [--apply]
#     default updates-dir: dist/public/updates
#     without --keep: keeps every release under releases/
#     without --apply: dry run (prints what would be pruned)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

UPD_DIR="dist/public/updates"
APPLY=0
KEEP=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --keep) KEEP+=("$2"); shift 2 ;;
    -* ) echo "unknown flag: $1" >&2; exit 2 ;;
    * ) UPD_DIR="$1"; shift ;;
  esac
done

STORE_DIR="$UPD_DIR/store/v1"
[[ -d "$STORE_DIR" ]] || { echo "no chunk store at $STORE_DIR" >&2; exit 1; }

DESYNC="${DESYNC:-$ROOT_DIR/.runtime/cache/desync-bin}"
command -v "$DESYNC" >/dev/null || scripts/fetch-desync.sh "$DESYNC" >&2

mapfile -t caibx_all < <(find "$UPD_DIR/releases" -name '*.caibx' | sort)
if [[ ${#KEEP[@]} -gt 0 ]]; then
  caibx=()
  for v in "${KEEP[@]}"; do
    for f in "$UPD_DIR/releases/$v"/*.caibx; do [[ -f "$f" ]] && caibx+=("$f"); done
  done
else
  caibx=("${caibx_all[@]}")
fi
[[ ${#caibx[@]} -gt 0 ]] || { echo "no .caibx indexes to keep -- refusing to GC everything" >&2; exit 1; }

echo "==> live set from ${#caibx[@]} index(es):"
printf '    %s\n' "${caibx[@]}"

live="$(mktemp)"; present="$(mktemp)"; trap 'rm -f "$live" "$present"' EXIT
for f in "${caibx[@]}"; do "$DESYNC" list-chunks "$f"; done | sort -u > "$live"
echo "==> $(wc -l < "$live") live chunks"

# Chunk files are store/v1/<first-4-hex>/<full-hash>.cacnk
find "$STORE_DIR" -name '*.cacnk' -printf '%f\n' | sed 's/\.cacnk$//' | sort -u > "$present"

# Set difference: present but not live = orphans to prune.
mapfile -t orphans < <(comm -23 "$present" "$live")
kept=$(( $(wc -l < "$present") - ${#orphans[@]} ))
echo "==> kept $kept, $([[ "$APPLY" == 1 ]] && echo "pruning" || echo "would prune") ${#orphans[@]} orphan(s)"
for id in "${orphans[@]}"; do
  cf="$STORE_DIR/${id:0:4}/${id}.cacnk"
  [[ -f "$cf" ]] || continue
  if [[ "$APPLY" == 1 ]]; then rm -f "$cf"; else echo "    would prune $cf"; fi
done
[[ "$APPLY" == 1 ]] && find "$STORE_DIR" -type d -empty -delete || true
