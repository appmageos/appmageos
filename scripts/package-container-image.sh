#!/usr/bin/env bash
# package-container-image.sh ROOT VAR VERSION RELEASE-SEQUENCE OUTDIR
#
# Makes our container image for Incus from the two mounted partitions of a release image, the signed root (ROOT) and /var
# (VAR), and signs its description. Called by package-os-update.sh, so it is signed in the same step as the update:
#   container-rootfs.squashfs    the same files with the same owners; nothing is added or changed. Squashfs can't hold ACLs: those of three
#                                folders in /var (wallpaper, journal, TPM keys) are left out, and systemd-tmpfiles sets them at every start
#   container-metadata.tar.gz    what Incus wants to know about it
#   container.json, .sig         files, sizes, SHA-256 and the fingerprint Incus gives the image, signed with the update key
# A computer accepts the image only through that description (appmage_dbus_server/own_images.py).
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
R="${1:?root}"; V="${2:?var}"; VERSION="${3:?version}"; SEQUENCE="${4:?release sequence}"; OUT="${5:?output folder}"
command -v mksquashfs >/dev/null || { echo "mksquashfs (squashfs-tools) is needed for the container image" >&2; exit 127; }
W="$(mktemp -d)"; TREE="$W/tree"
cleanup() { for m in "$TREE/var" "$TREE"; do ! mountpoint -q "$m" 2>/dev/null || sudo umount "$m"; done; rm -rf --one-file-system "$W"; }
trap cleanup EXIT
mkdir "$TREE"
sudo mount --bind "$R" "$TREE"; sudo mount -o remount,bind,ro "$TREE"
sudo mount --bind "$V" "$TREE/var"; sudo mount -o remount,bind,ro "$TREE/var"
rm -f "$OUT"/container{-rootfs.squashfs,-metadata.tar.gz,.json,.json.sig}
sudo mksquashfs "$TREE" "$OUT/container-rootfs.squashfs" -comp zstd -Xcompression-level 15 -noappend -no-progress -quiet
sudo chown "$(id -u):$(id -g)" "$OUT/container-rootfs.squashfs"
cat > "$W/metadata.yaml" <<YAML
architecture: x86_64
creation_date: $(date +%s)
properties:
  description: AppMageOS ${VERSION} container
  os: AppMageOS
  release: "${VERSION}"
  variant: container
YAML
tar -C "$W" --owner=0 --group=0 -czf "$OUT/container-metadata.tar.gz" metadata.yaml
python3 "$ROOT_DIR/scripts/update-metadata.py" container "$OUT/container.json" "$VERSION" "$SEQUENCE" "$OUT/container-metadata.tar.gz" "$OUT/container-rootfs.squashfs"
"$ROOT_DIR/scripts/sign-update-manifest.sh" "$OUT/container.json"
