#!/usr/bin/env bash
set -euo pipefail

# TASK-229 / spec §15: content-defined chunking is only worth doing if two
# builds of the same source produce near-identical EROFS root partitions.
# If they don't, every delta will be ~100% and the feature is pointless.
#
# This builds the release image TWICE (second with an optional trivial
# source change) and reports the delta ratio between the two roots.
#
# Usage:
#   scripts/check-erofs-determinism.sh                 # same source twice
#   scripts/check-erofs-determinism.sh --touch <path>  # flip one file between builds
#
# Acceptance (spec §15): a no-op or single-file change -> well under ~10%
# unique chunks. Worse than that means investigate mkfs.erofs determinism
# (SOURCE_DATE_EPOCH, --all-time, stable file ordering), mkosi Seed=, and
# volatile files baked into root.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TOUCH_PATH=""
[[ "${1:-}" == "--touch" ]] && { TOUCH_PATH="${2:?path to touch}"; shift 2; }

DESYNC="${DESYNC:-$ROOT_DIR/.runtime/cache/desync-bin}"
command -v "$DESYNC" >/dev/null || scripts/fetch-desync.sh "$DESYNC" >&2

WORK="$ROOT_DIR/.runtime/erofs-determinism"
mkdir -p "$WORK"

extract_root() { # <raw> <out.img>
  local ld; ld="$(sudo losetup -f --show -P "$1")"
  sudo udevadm settle --timeout=10 2>/dev/null || true
  local p; p="$(lsblk -nrpo PATH,PARTTYPE "$ld" | awk '$2=="4f68bce3-e8cd-4db1-96e7-fbcaf984b709"{print $1; exit}')"
  sudo dd if="$p" of="$2" bs=4M status=none
  sudo chown "$(id -u):$(id -g)" "$2"
  sudo losetup -d "$ld"
}

echo "==> Build 1"
./scripts/build-os.sh release
cp "$(ls -t dist/release/appmageos-release_*.raw | head -1)" "$WORK/build1.raw"
extract_root "$WORK/build1.raw" "$WORK/root1.img"

[[ -n "$TOUCH_PATH" ]] && { echo "// determinism probe $(date +%s)" >> "$TOUCH_PATH"; }

echo "==> Build 2"
./scripts/build-os.sh release
extract_root "$(ls -t dist/release/appmageos-release_*.raw | head -1)" "$WORK/root2.img"

[[ -n "$TOUCH_PATH" ]] && git checkout -- "$TOUCH_PATH" 2>/dev/null || true

echo "==> Chunking both"
rm -rf "$WORK/store"; mkdir -p "$WORK/store"
"$DESYNC" make -s "$WORK/store" "$WORK/root1.caibx" "$WORK/root1.img" 2>/dev/null
"$DESYNC" make -s "$WORK/store" "$WORK/root2.caibx" "$WORK/root2.img" 2>/dev/null

echo "==> Delta: root2 seeded against root1"
INFO_JSON="$("$DESYNC" info -s "$WORK/store" --seed "$WORK/root1.caibx" "$WORK/root2.caibx")"
[[ -n "$INFO_JSON" ]] || { echo "!! desync info produced no output" >&2; exit 1; }
echo "$INFO_JSON" | python3 - <<'PY'
import sys,json
d=json.load(sys.stdin)
total=d["size"]; miss=d["dedup-size-not-in-seed-nor-cache"]
pct=100.0*miss/total if total else 0
print(f"    full root:      {total/1e9:.2f} GB")
print(f"    unique to N+1:  {miss/1e6:.1f} MB")
print(f"    delta ratio:    {pct:.2f}%")
print("    VERDICT:", "OK" if pct < 10 else "INVESTIGATE erofs/mkosi determinism (spec §15)")
PY
