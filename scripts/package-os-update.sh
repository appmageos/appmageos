#!/usr/bin/env bash
set -euo pipefail

# Produce the delta OS-update artifacts for one release from a built raw
# disk image (TASK-229, delta-upgrade-pipeline-latest §13-§18).
#
#   desync make   -> releases/<version>/root.caibx  + shared store/v1/
#   raw copy      -> releases/<version>/root.verity
#   raw copy      -> releases/<version>/AppMageOS_<version>.efi   (the UKI)
#   root + /var   -> releases/<version>/container.json (+ .sig) and the two files it names (package-container-image.sh)
#   emitted       -> releases/<version>/manifest.json  (+ .sig)
#   emitted       -> channels/<channel>.json           (+ .sig)  [written LAST]
#
# The EROFS root is a blob -> .caibx (chunked blob index), never .caidx.
# The shared chunk store is reused across releases; this only ADDS chunks.
#
# Usage:
#   scripts/package-os-update.sh <profile> <raw-image> <version> <release-sequence> [channel] [out-dir]
#     profile          release   (dev not supported -- see spec §61)
#     raw-image        dist/release/appmageos-release_<v>.raw
#     version          0.2.1
#     release-sequence monotonic integer, e.g. 21   (anti-replay, spec §14)
#     channel          stable    (default)
#     out-dir          dist/public/updates   (default -- OSPortal 'local' backend serves this)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PROFILE="${1:?usage: $0 <profile> <raw-image> <version> <release-sequence> [channel] [out-dir]}"
IMAGE="${2:?raw image path}"
[[ ! -e "${IMAGE%.raw}.not-releasable.txt" ]] || { cat "${IMAGE%.raw}.not-releasable.txt" >&2; exit 1; }
VERSION="${3:?version}"
RELEASE_SEQ="${4:?release sequence integer}"
CHANNEL="${5:-stable}"
OUT_DIR="${6:-dist/public/updates}"
# APPMAGE_UPDATE_NO_CHANNEL=1 -> produce the release artifacts + signed
# manifest but do NOT (re)write the channel pointer. Used when staging a
# prior release's caibx purely as a delta seed for a test.
WRITE_CHANNEL="${APPMAGE_UPDATE_NO_CHANNEL:+0}"; WRITE_CHANNEL="${WRITE_CHANNEL:-1}"

[[ "$PROFILE" == "release" ]] || { echo "only the release profile is supported (spec §61)" >&2; exit 2; }
[[ -f "$IMAGE" ]] || { echo "no such image: $IMAGE" >&2; exit 1; }
[[ "$RELEASE_SEQ" =~ ^[0-9]+$ ]] || { echo "release-sequence must be an integer" >&2; exit 2; }

DESYNC="${DESYNC:-$ROOT_DIR/.runtime/build/desync}"
if ! command -v "$DESYNC" >/dev/null 2>&1; then
  DESYNC="$ROOT_DIR/.runtime/cache/desync-bin"
  scripts/fetch-desync.sh "$DESYNC" >&2
fi

command -v losetup >/dev/null || { echo "losetup required" >&2; exit 127; }

# Discoverable Partitions Spec type UUIDs (x86-64).
ROOT_PARTTYPE="4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
ROOT_VERITY_PARTTYPE="2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
XBOOTLDR_PARTTYPE="bc13c2ff-59e6-4262-a352-b275fd6f7172"
ESP_PARTTYPE="c12a7328-f81f-11d2-ba4b-00a0c93ec93b"

OUT_DIR="$(mkdir -p "$OUT_DIR" && cd "$OUT_DIR" && pwd)"   # absolute -- sudo desync writes here
REL_DIR="$OUT_DIR/releases/$VERSION"
STORE_DIR="$OUT_DIR/store/v1"
CH_DIR="$OUT_DIR/channels"
mkdir -p "$REL_DIR" "$STORE_DIR" "$CH_DIR"

LOOP_DEV=""
UKI_MNT=""
BOX_MNT=""
cleanup() {
  if [[ -n "$BOX_MNT" ]]; then for m in root var; do ! mountpoint -q "$BOX_MNT/$m" || sudo umount "$BOX_MNT/$m"; done; rmdir "$BOX_MNT"/{root,var} "$BOX_MNT" || true; fi
  [[ -n "$UKI_MNT" ]] && mountpoint -q "$UKI_MNT" 2>/dev/null && sudo umount "$UKI_MNT"
  [[ -n "$UKI_MNT" ]] && rmdir "$UKI_MNT" 2>/dev/null || true
  [[ -n "$LOOP_DEV" ]] && sudo losetup -d "$LOOP_DEV" 2>/dev/null || true
}
trap cleanup EXIT

echo "==> Attaching $IMAGE"
LOOP_DEV="$(sudo losetup -f --show -P "$IMAGE")"
sudo udevadm settle --timeout=10 2>/dev/null || true

pj="$(lsblk -J -o PATH,PARTTYPE,PARTUUID,PARTLABEL "$LOOP_DEV")"
pick() { # $1 parttype  $2 label-predicate: 'ne _empty' | 'any'
  python3 - "$pj" "$1" "$2" <<'PY'
import json,sys
data=json.loads(sys.argv[1]); want=sys.argv[2].lower(); mode=sys.argv[3]
# lsblk -J on a loop device returns partitions FLAT in blockdevices[], not
# nested under the disk's children -- handle both shapes.
devs=[]
for top in data.get("blockdevices",[]):
    devs.append(top)
    devs.extend(top.get("children",[]) or [])
for d in devs:
    if (d.get("parttype") or "").lower()!=want: continue
    label=d.get("partlabel") or ""
    if mode=="ne _empty" and label=="_empty": continue
    print(f"{d['path']}\t{d.get('partuuid') or ''}\t{label}"); break
PY
}

root_line="$(pick "$ROOT_PARTTYPE" 'ne _empty')"
[[ -n "$root_line" ]] || { echo "no occupied root partition found" >&2; exit 1; }
root_dev="$(cut -f1 <<<"$root_line")"; root_uuid="$(cut -f2 <<<"$root_line")"

verity_line="$(pick "$ROOT_VERITY_PARTTYPE" 'ne _empty')"
[[ -n "$verity_line" ]] || { echo "no occupied verity partition found (release requires one)" >&2; exit 1; }
verity_dev="$(cut -f1 <<<"$verity_line")"; verity_uuid="$(cut -f2 <<<"$verity_line")"

boot_line="$(pick "$XBOOTLDR_PARTTYPE" any)"; [[ -n "$boot_line" ]] || boot_line="$(pick "$ESP_PARTTYPE" any)"
[[ -n "$boot_line" ]] || { echo "no XBOOTLDR/ESP partition for the UKI" >&2; exit 1; }
boot_dev="$(cut -f1 <<<"$boot_line")"

# roothash = the two PARTUUID halves concatenated, dashes stripped (spec §2,
# frozen decision #2). Verified live: this equals the UKI's embedded roothash=.
roothash="${root_uuid//-/}${verity_uuid//-/}"
root_partuuid_expected="$root_uuid"
verity_partuuid_expected="$verity_uuid"

# The number published is the number inside the image (its anti-replay floor). A test that relabels an
# image sets APPMAGE_UPDATE_TEST_SEQUENCE=1; an image from before 0.3.1 carries none.
UKI_MNT="$(mktemp -d)"
sudo mount -o ro "$root_dev" "$UKI_MNT"
image_seq="$(jq -r '.releaseSequence // empty' "$UKI_MNT/usr/lib/appmage/release.json" 2>/dev/null || true)"
sudo umount "$UKI_MNT"; rmdir "$UKI_MNT"; UKI_MNT=""
if [[ -n "$image_seq" && "$image_seq" != "$RELEASE_SEQ" && "${APPMAGE_UPDATE_TEST_SEQUENCE:-0}" != 1 ]]; then
  echo "FAIL: the image carries release sequence $image_seq, not $RELEASE_SEQ (mkosi.release-sequence)" >&2
  exit 1
fi

echo "==> root=$root_dev  verity=$verity_dev  roothash=$roothash"

echo "==> desync make -> $REL_DIR/root.caibx  (store $STORE_DIR)"
# NB: desync (0.9.6, unverified on 1.1.5) `make --print-stats` writes stats to stdout INSTEAD of
# writing the index -- do not pass it here. Get counts from `desync info`.
# Progress goes to stderr; keep it out of the log but capture the tail on
# failure. TERM=dumb keeps desync from emitting terminal control codes.
dm_err="$(mktemp)"
if ! sudo env TERM=dumb "$DESYNC" make -s "$STORE_DIR" "$REL_DIR/root.caibx" "$root_dev" 2>"$dm_err"; then
  echo "desync make failed:" >&2; tail -20 "$dm_err" >&2; rm -f "$dm_err"; exit 1
fi
rm -f "$dm_err"
[[ -f "$REL_DIR/root.caibx" ]] || { echo "desync make exited 0 but wrote no index at $REL_DIR/root.caibx" >&2; exit 1; }
sudo chown "$(id -u):$(id -g)" "$REL_DIR/root.caibx"
sudo chown -R "$(id -u):$(id -g)" "$STORE_DIR"

root_index_sha="$(sha256sum "$REL_DIR/root.caibx" | cut -d' ' -f1)"
root_payload_bytes="$(sudo blockdev --getsize64 "$root_dev")"
chunk_count="$("$DESYNC" info "$REL_DIR/root.caibx" 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("total",0))' 2>/dev/null || echo 0)"

echo "==> verity -> $REL_DIR/root.verity"
sudo dd if="$verity_dev" of="$REL_DIR/root.verity" bs=4M conv=fsync status=none
sudo chown "$(id -u):$(id -g)" "$REL_DIR/root.verity"
verity_sha="$(sha256sum "$REL_DIR/root.verity" | cut -d' ' -f1)"
verity_bytes="$(stat -c%s "$REL_DIR/root.verity")"

echo "==> UKI"
UKI_MNT="$(mktemp -d)"
sudo mount -o ro "$boot_dev" "$UKI_MNT"
uki_src="$(sudo find "$UKI_MNT/EFI/Linux" -maxdepth 1 -name '*.efi' -print -quit)"
[[ -n "$uki_src" ]] || { echo "no UKI under EFI/Linux" >&2; exit 1; }
sudo cp "$uki_src" "$REL_DIR/AppMageOS_${VERSION}.efi"
sudo chown "$(id -u):$(id -g)" "$REL_DIR/AppMageOS_${VERSION}.efi"
sudo umount "$UKI_MNT"; rmdir "$UKI_MNT"; UKI_MNT=""
uki_sha="$(sha256sum "$REL_DIR/AppMageOS_${VERSION}.efi" | cut -d' ' -f1)"

# Sanity gate (spec §3): the UKI's embedded roothash= must match.
uki_roothash="$(python3 - "$REL_DIR/AppMageOS_${VERSION}.efi" <<'PY'
import sys,subprocess,re
try:
    out=subprocess.run(["objcopy","-O","binary","--only-section=.cmdline",sys.argv[1],"/dev/stdout"],
                        capture_output=True,check=True).stdout.decode("utf-8","replace")
except Exception:
    out=""
m=re.search(r"roothash=([0-9a-fA-F]{64,128})",out)
print(m.group(1).lower() if m else "")
PY
)"
if [[ -n "$uki_roothash" && "$uki_roothash" != "$roothash" ]]; then
  echo "FAIL: UKI embedded roothash ($uki_roothash) != derived roothash ($roothash)" >&2
  exit 1
fi
[[ -n "$uki_roothash" ]] && echo "==> UKI roothash matches derived roothash" || echo "==> (objcopy unavailable -- skipped UKI roothash cross-check)" >&2

# The same release as a container image. APPMAGE_UPDATE_NO_CONTAINER=1 leaves it out, for tests of the update alone:
# publish-os-update.sh publishes no release without it.
rm -f "$REL_DIR"/container{.json,.json.sig,-metadata.tar.gz,-rootfs.squashfs}
if [[ "${APPMAGE_UPDATE_NO_CONTAINER:-0}" != 1 ]]; then
  echo "==> container image"
  var_dev="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1])["blockdevices"]; print(next((p["path"] for t in d for p in [t,*(t.get("children") or [])] if p.get("partlabel")=="var"), ""))' "$pj")"
  [[ -n "$var_dev" ]] || { echo "no var partition for the container image" >&2; exit 1; }
  BOX_MNT="$(mktemp -d)"; mkdir "$BOX_MNT"/{root,var}
  sudo mount -o ro "$root_dev" "$BOX_MNT/root"; sudo mount -o ro "$var_dev" "$BOX_MNT/var"
  scripts/package-container-image.sh "$BOX_MNT/root" "$BOX_MNT/var" "$VERSION" "$RELEASE_SEQ" "$REL_DIR"
fi

VAR_SCHEMA_VERSION="${APPMAGE_VAR_SCHEMA_VERSION:-1}"
MIN_COMPAT_VAR_SCHEMA="${APPMAGE_MIN_COMPAT_VAR_SCHEMA:-1}"
MIN_UPDATER_VERSION="${APPMAGE_MIN_UPDATER_VERSION:-1}"
MIN_SLOT_BYTES="${APPMAGE_MIN_SLOT_BYTES:-6442450944}"

echo "==> manifest.json"
facts="$(mktemp)"
cat > "$facts" <<JSON
{"channel":"$CHANNEL","version":"$VERSION","releaseSequence":$RELEASE_SEQ,
 "root":{"index":"root.caibx","indexSha256":"$root_index_sha","payloadSize":$root_payload_bytes,
         "chunkCount":$chunk_count,"expectedPartUuid":"$root_partuuid_expected"},
 "chunkStore":{"stores":["../../store/v1/"]},
 "verity":{"artifact":"root.verity","sha256":"$verity_sha","size":$verity_bytes,
           "expectedPartUuid":"$verity_partuuid_expected"},
 "roothash":"$roothash",
 "uki":{"artifact":"AppMageOS_${VERSION}.efi","sha256":"$uki_sha","bootAttempts":3},
 "requirements":{"minimumSlotBytes":$MIN_SLOT_BYTES,"minimumUpdaterVersion":$MIN_UPDATER_VERSION,
                 "varSchemaVersion":$VAR_SCHEMA_VERSION,"minimumCompatibleVarSchemaVersion":$MIN_COMPAT_VAR_SCHEMA},
 "releaseNotes":{"summary":"","url":""}}
JSON
python3 scripts/update-metadata.py manifest "$REL_DIR/manifest.json" "$facts"
rm -f "$facts"
scripts/sign-update-manifest.sh "$REL_DIR/manifest.json"

# Channel pointer -- the COMMIT POINT, emitted + signed LAST (spec §18).
echo "==> channels/$CHANNEL.json  (commit point -- written last)"
python3 scripts/update-metadata.py channel "$CH_DIR/$CHANNEL.json" "$REL_DIR/manifest.json"
scripts/sign-update-manifest.sh "$CH_DIR/$CHANNEL.json"

echo "==> Done. $REL_DIR:"
ls -la "$REL_DIR" "$CH_DIR" | sed 's/^/    /'
du -sh "$STORE_DIR" | sed 's/^/    store: /'
