#!/usr/bin/env bash
# Portable-USB partition step on image files, never a real disk
# (image-size-and-partition-layout.md §5.2). Runs the pinned builder's
# systemd-repart (the OS's own version) against live-repart.d on sparse files
# laid out like a flashed release image, and checks:
#   - a 64 GB and a 48 GB stick: slots B and C (10 GiB each) and their verity
#     slots (128 MiB each) are created, var reaches its 15 GiB floor, root A
#     and A-verity keep their PARTUUIDs and sizes;
#   - a 40 GB and a 32 GB stick: repart refuses (portable setup reports
#     "64 GB"; the exact need is about 42.4 GB, so 48 GB sticks also work);
#   - a medium that already has slot B, with --include-partitions=var only:
#     var grows, nothing else changes.
# Usage: scripts/test/portable-repart-image.sh
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
"$ROOT_DIR/scripts/ensure-shell-builder.sh" >/dev/null
WORK="$(readlink -f "$ROOT_DIR/.runtime")/portable-repart-test"
mkdir -p "$WORK"
trap 'rm -f "$WORK"/*.img' EXIT
cat > "$WORK/inner.sh" <<'INNER'
#!/usr/bin/env bash
set -euo pipefail
ROOT=4f68bce3-e8cd-4db1-96e7-fbcaf984b709; VER=2c7357ed-ebd2-46d9-aec1-23d437ec2bf5
VAR=4d21b016-b534-45c2-a9fb-5c16e091fd2d; ESP=c12a7328-f81f-11d2-ba4b-00a0c93ec93b
A_UUID=afa4de5c-1574-45a7-1134-24ba58f27bfe; AV_UUID=91ec8388-c4a9-e509-77bf-97428dae66af
make_image() { # $1 file  $2 size  $3 with-slot-b(0|1)
  rm -f "$1"; truncate -s "$2" "$1"
  {
    echo "label: gpt"
    echo "start=2048, size=$((1024*2048)), type=$ESP, name=esp"
    echo "size=$((3277*2048)), type=$ROOT, name=AppMageOS_0.3.0, uuid=$A_UUID"
    echo "size=$((26*2048)), type=$VER, name=AppMageOS_0.3.0_verity, uuid=$AV_UUID"
    if [[ $3 == 1 ]]; then
      echo "size=$((6144*2048)), type=$ROOT, name=_empty"
      echo "size=$((64*2048)), type=$VER, name=_empty"
    fi
    echo "size=$((101*2048)), type=$VAR, name=var"
  } | sfdisk -q "$1"
}
table() { sfdisk -J "$1" | python3 -c '
import json,sys
for p in json.load(sys.stdin)["partitiontable"]["partitions"]:
    print(p["type"].lower(), p.get("name",""), p.get("uuid","").lower(), p["size"]*512)'; }
fail() { echo "FAIL: $*"; exit 1; }
GIB=$((1024**3))

for size in 64000000000 48000000000; do
  make_image /work/$size.img $size 0
  systemd-repart --dry-run=no --no-pager --definitions=/defs --include-partitions=root,root-verity,var /work/$size.img >/work/$size.log 2>&1 || { cat /work/$size.log; fail "$size-byte stick refused"; }
  t="$(table /work/$size.img)"; echo "$t"
  grep -q "^$ROOT AppMageOS_0.3.0 $A_UUID $((3277*1024*1024))$" <<<"$t" || fail "root A changed"
  grep -q "^$VER AppMageOS_0.3.0_verity $AV_UUID $((26*1024*1024))$" <<<"$t" || fail "A-verity changed"
  [[ $(grep -c "^$ROOT _empty .* $((10*GIB))$" <<<"$t") == 2 ]] || fail "not two 10 GiB slots"
  [[ $(grep -c "^$VER _empty .* $((128*1024*1024))$" <<<"$t") == 2 ]] || fail "not two 128 MiB verity slots"
  var=$(awk -v v="$VAR" '$1==v{print $4}' <<<"$t"); (( var >= 15*GIB )) || fail "var only $var bytes"
  echo "ok: $size-byte stick, var $((var / 1024**2)) MiB"
done

for size in 40000000000 32000000000; do
  make_image /work/$size.img $size 0
  if systemd-repart --dry-run=no --no-pager --definitions=/defs --include-partitions=root,root-verity,var /work/$size.img >/work/$size.log 2>&1; then fail "$size-byte stick accepted"; fi
  grep -q "Can't fit" /work/$size.log || { cat /work/$size.log; fail "unexpected refusal"; }
  echo "ok: $size-byte stick refused"
done

make_image /work/old.img 32000000000 1
systemd-repart --dry-run=no --no-pager --definitions=/defs --include-partitions=var /work/old.img >/work/old.log 2>&1 || { cat /work/old.log; fail "var-only grow failed"; }
t="$(table /work/old.img)"
[[ $(grep -c _empty <<<"$t") == 2 ]] || fail "slot B count changed"
grep -q "^$ROOT _empty .* $((6*GIB))$" <<<"$t" || fail "existing slot B resized"
echo "ok: medium with slot B only grows var"
INNER
chmod +x "$WORK/inner.sh"
docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:/work" \
  -v "$ROOT_DIR/mkosi.extra/usr/lib/appmage/live-repart.d:/defs:ro" appmage-shell-builder /work/inner.sh
