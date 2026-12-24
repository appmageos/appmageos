#!/usr/bin/env bash
set -euo pipefail

# Extracts the systemd-sysupdate artifacts (root[, verity], UKI) from a
# built disk image and produces a signed SHA256SUMS manifest, matching the
# filename conventions the *.transfer files in mkosi.profiles/{dev,release}/
# mkosi.extra/usr/lib/sysupdate.d/ expect (TASK-217/218).
#
# Usage: scripts/package-update-artifacts.sh <dev|release> <image-path> <version>
#   scripts/package-update-artifacts.sh release dist/release/appmageos.raw 0.2.0
#   scripts/package-update-artifacts.sh dev dist/dev/appmageos-dev_0.2.0.raw 0.2.0
#
# Writes into dist/<profile>/updates/ (release) or dist/dev/updates-dev/
# (dev), matching the *.transfer files' own Path= prefixes -- NOT yet
# wired into publish-release.sh's upload step (that's the next piece).
#
# NOT independently verified against a real A/B-layout build yet (only
# tested against the pre-TASK-217 single-root dev image, to validate the
# extraction mechanics -- partition discovery, streaming dd+xz, UKI
# extraction). Re-verify the root/root-b "_empty" distinction and the
# verity pairing specifically once a real rebuild exists.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PROFILE="${1:?Usage: $0 <dev|release> <image-path> <version>}"
IMAGE="${2:?Usage: $0 <dev|release> <image-path> <version>}"
VERSION="${3:?Usage: $0 <dev|release> <image-path> <version>}"
[[ "$PROFILE" == "dev" || "$PROFILE" == "release" ]] || { echo "profile must be dev or release" >&2; exit 2; }
[[ -f "$IMAGE" ]] || { echo "No such image: $IMAGE" >&2; exit 1; }
[[ "$PROFILE" == "dev" ]] || scripts/check-image-packages.py releasable "$IMAGE"

# Discoverable Partitions Specification type UUIDs (x86-64) -- same
# constants appmage-installerd.py uses (_ROOT_PARTTYPE etc.), duplicated
# here rather than imported since this runs at build/publish time, not
# as part of the installer daemon.
ROOT_PARTTYPE="4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
ROOT_VERITY_PARTTYPE="2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
XBOOTLDR_PARTTYPE="bc13c2ff-59e6-4262-a352-b275fd6f7172"
ESP_PARTTYPE="c12a7328-f81f-11d2-ba4b-00a0c93ec93b"

NAME_PREFIX="AppMageOS"
[[ "$PROFILE" == "dev" ]] && NAME_PREFIX="AppMageOS-dev"
OUT_DIR="dist/$PROFILE/updates$([[ "$PROFILE" == "dev" ]] && echo "-dev" || echo "")"
mkdir -p "$OUT_DIR"

command -v losetup >/dev/null 2>&1 || { echo "losetup is required" >&2; exit 127; }

LOOP_DEV=""
XBOOTLDR_MOUNT=""
cleanup() {
  [[ -n "$XBOOTLDR_MOUNT" ]] && mountpoint -q "$XBOOTLDR_MOUNT" 2>/dev/null && umount "$XBOOTLDR_MOUNT"
  [[ -n "$XBOOTLDR_MOUNT" ]] && rmdir "$XBOOTLDR_MOUNT" 2>/dev/null || true
  [[ -n "$LOOP_DEV" ]] && losetup -d "$LOOP_DEV" 2>/dev/null || true
}
trap cleanup EXIT

echo "==> Attaching $IMAGE as a loop device (partition-scanned)"
LOOP_DEV="$(losetup -f --show -P "$IMAGE")"
udevadm settle --timeout=10 2>/dev/null || true

partitions_json="$(lsblk -J -o NAME,PATH,PARTTYPE,PARTUUID,PARTLABEL "$LOOP_DEV")"

find_partition() {
  # $1: parttype (lowercase), $2 (optional): required partlabel exact match,
  # $3 (optional): "not" to require partlabel != the given value instead.
  python3 -c "
import json, sys
data = json.loads('''$partitions_json''')
want_type = '$1'.lower()
label_filter = '$2'
mode = '$3'
for dev in data.get('blockdevices', [{}])[0].get('children', []):
    ptype = (dev.get('parttype') or '').lower()
    label = dev.get('partlabel') or ''
    if ptype != want_type:
        continue
    if label_filter:
        if mode == 'not' and label == label_filter:
            continue
        if mode != 'not' and label != label_filter:
            continue
    print(f\"{dev['path']}\t{dev.get('partuuid') or ''}\t{label}\")
    break
"
}

root_line="$(find_partition "$ROOT_PARTTYPE" "_empty" "not")"
[[ -n "$root_line" ]] || { echo "Could not find the occupied root partition (type=$ROOT_PARTTYPE, label != _empty)" >&2; exit 1; }
root_dev="$(cut -f1 <<<"$root_line")"
root_uuid="$(cut -f2 <<<"$root_line")"
echo "==> root: $root_dev (uuid=$root_uuid)"

verity_dev=""
if [[ "$PROFILE" == "release" ]]; then
  verity_line="$(find_partition "$ROOT_VERITY_PARTTYPE" "" "")"
  [[ -n "$verity_line" ]] || { echo "Could not find the root-verity partition (release requires one)" >&2; exit 1; }
  verity_dev="$(cut -f1 <<<"$verity_line")"
  verity_uuid="$(cut -f2 <<<"$verity_line")"
  echo "==> verity: $verity_dev (uuid=$verity_uuid)"
fi

# $BOOT resolution (UAPI Boot Loader Spec, matches the transfer files' own
# PathRelativeTo=boot): a dedicated XBOOTLDR partition if one exists
# (coexist installs only -- carved out live by the installer, never part
# of either profile's own repart config), else the ESP itself, which is
# where a whole-disk install's UKI actually lives.
boot_line="$(find_partition "$XBOOTLDR_PARTTYPE" "" "")"
if [[ -z "$boot_line" ]]; then
  boot_line="$(find_partition "$ESP_PARTTYPE" "" "")"
fi
[[ -n "$boot_line" ]] || { echo "Could not find an XBOOTLDR or ESP partition to read the UKI from" >&2; exit 1; }
xbootldr_dev="$(cut -f1 <<<"$boot_line")"

echo "==> Streaming root -> $OUT_DIR/${NAME_PREFIX}_${VERSION}_${root_uuid}.root.xz"
dd if="$root_dev" bs=4M status=progress | xz -T0 -6 > "$OUT_DIR/${NAME_PREFIX}_${VERSION}_${root_uuid}.root.xz"

if [[ -n "$verity_dev" ]]; then
  echo "==> Streaming verity -> $OUT_DIR/${NAME_PREFIX}_${VERSION}_${verity_uuid}.verity.xz"
  dd if="$verity_dev" bs=4M status=progress | xz -T0 -6 > "$OUT_DIR/${NAME_PREFIX}_${VERSION}_${verity_uuid}.verity.xz"
fi

echo "==> Extracting UKI from $xbootldr_dev"
XBOOTLDR_MOUNT="$(mktemp -d)"
mount -o ro "$xbootldr_dev" "$XBOOTLDR_MOUNT"
uki_src="$(find "$XBOOTLDR_MOUNT/EFI/Linux" -maxdepth 1 -name '*.efi' -print -quit)"
[[ -n "$uki_src" ]] || { echo "No UKI found under $XBOOTLDR_MOUNT/EFI/Linux" >&2; exit 1; }
# Not compressed -- matches the *.transfer files' own
# MatchPattern=AppMageOS[-dev]_@v.efi (no .xz suffix), since sysupdate's
# url-file source type decompresses on download but a UKI this size isn't
# worth the CPU cost the way root/verity are.
cp "$uki_src" "$OUT_DIR/${NAME_PREFIX}_${VERSION}.efi"
umount "$XBOOTLDR_MOUNT"
rmdir "$XBOOTLDR_MOUNT"
XBOOTLDR_MOUNT=""

echo "==> Generating SHA256SUMS"
(cd "$OUT_DIR" && sha256sum "${NAME_PREFIX}_${VERSION}"*.{xz,efi} 2>/dev/null > SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)

echo "==> Signing manifest"
if [[ "$PROFILE" == release && -n "${SUDO_USER:-}" ]]; then
  # Release keys live only on the board (release-engineering.md §7). Sign as the
  # person running the release, whose card service and PIN the board uses.
  sig_dir="$(runuser -u "$SUDO_USER" -- mktemp -d)"
  install -o "$SUDO_USER" -m 0644 "$OUT_DIR/SHA256SUMS" "$sig_dir/SHA256SUMS"
  # The person's own HOME and PATH: sudo's secure_path leaves out ~/.local/bin, where mkosi lives.
  sudo_home="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
  runuser -u "$SUDO_USER" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$SUDO_USER")" HOME="$sudo_home" \
    PATH="$sudo_home/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "$ROOT_DIR/scripts/release-keys/board-signing.sh" sign update "$sig_dir/SHA256SUMS"
  install -m 0644 "$sig_dir/SHA256SUMS.sig" "$OUT_DIR/SHA256SUMS.sig"
  rm -rf "$sig_dir"
else
  scripts/sign-update-manifest.sh "$OUT_DIR/SHA256SUMS"
fi

echo "==> Done. Artifacts in $OUT_DIR:"
ls -la "$OUT_DIR"
