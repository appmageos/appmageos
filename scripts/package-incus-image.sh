#!/usr/bin/env bash
# scripts/package-incus-image.sh
# Packages a raw AppMageOS image (release or dev) into a compressed, Incus-importable
# qcow2 and metadata bundle, served by OSPortal at /artifacts/images/<profile>/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET="${1:-release}"
PROFILE="release"
RAW_IMAGE=""

if [[ -f "$TARGET" ]]; then
  RAW_IMAGE="$TARGET"
  if [[ "$RAW_IMAGE" =~ dev ]]; then
    PROFILE="dev"
  else
    PROFILE="release"
  fi
elif [[ "$TARGET" == "dev" || "$TARGET" == "release" ]]; then
  PROFILE="$TARGET"
else
  echo "Usage: $0 [release|dev|<path-to-raw-image>]" >&2
  exit 1
fi

DIST_DIR="$ROOT_DIR/dist/$PROFILE"
mkdir -p "$DIST_DIR"

if [[ -z "$RAW_IMAGE" ]]; then
  if [[ "$PROFILE" == "release" ]]; then
    RAW_IMAGE="$(ls -t "$DIST_DIR"/appmageos-release_*.raw 2>/dev/null | head -n 1 || true)"
    if [[ -z "$RAW_IMAGE" || ! -f "$RAW_IMAGE" ]]; then
      # Fall back to dev image if release hasn't been built yet
      DEV_RAW="$(ls -t "$ROOT_DIR/dist/dev"/appmageos-dev_*.raw 2>/dev/null | head -n 1 || true)"
      if [[ -n "$DEV_RAW" && -f "$DEV_RAW" ]]; then
        echo "==> Notice: No release raw image found in $DIST_DIR, using dev build as source baseline for release packaging."
        RAW_IMAGE="$DEV_RAW"
      fi
    fi
  else
    RAW_IMAGE="$(ls -t "$DIST_DIR"/appmageos-dev_*.raw 2>/dev/null | head -n 1 || true)"
  fi
fi

if [[ -z "$RAW_IMAGE" || ! -f "$RAW_IMAGE" ]]; then
  echo "Error: No raw image found in $DIST_DIR. Build one first with 'just build-os $PROFILE' or specify path." >&2
  exit 1
fi

echo "==> Packaging Incus image (Profile: $PROFILE)"
echo "==> Source raw image: $RAW_IMAGE"

# Determine version from mkosi.version or image filename
VERSION=""
if [[ -f "$ROOT_DIR/mkosi.version" ]]; then
  VERSION="$(tr -d '[:space:]' < "$ROOT_DIR/mkosi.version")"
fi
if [[ -z "$VERSION" ]]; then
  IMAGE_BASENAME="$(basename "$RAW_IMAGE")"
  VERSION="$(echo "$IMAGE_BASENAME" | sed -n 's/.*appmageos-[a-z]*_\([0-9.]*\)\.raw/\1/p')"
fi
VERSION="${VERSION:-0.2.0}"

if [[ "$PROFILE" == "release" ]]; then
  OUT_QCOW2="$DIST_DIR/appmageos.qcow2"
  OUT_METADATA="$DIST_DIR/metadata.tar.xz"
  OUT_UNIFIED="$DIST_DIR/appmageos.incus.tar"
  DESCRIPTION="AppMageOS Virtual Machine (${VERSION})"
  VARIANT="release"
else
  OUT_QCOW2="$DIST_DIR/appmageos-dev.qcow2"
  OUT_METADATA="$DIST_DIR/metadata.tar.xz"
  OUT_UNIFIED="$DIST_DIR/appmageos-dev.incus.tar"
  DESCRIPTION="AppMageOS Development VM (${VERSION})"
  VARIANT="dev"
fi

TMP_DIR="$(mktemp -d /tmp/appmageos-incus-pkg-XXXXXX)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# 1. Convert raw to compressed qcow2 (idempotent: skip if output exists and is newer than raw)
if [[ -f "$OUT_QCOW2" && "$OUT_QCOW2" -nt "$RAW_IMAGE" ]]; then
  echo "==> Compressed qcow2 is already up to date: $OUT_QCOW2 ($(du -h "$OUT_QCOW2" | cut -f1))"
else
  echo "==> Converting raw image to compressed qcow2 ($OUT_QCOW2)..."
  qemu-img convert -O qcow2 -c -p "$RAW_IMAGE" "$TMP_DIR/disk.qcow2"
  mv "$TMP_DIR/disk.qcow2" "$OUT_QCOW2"
  echo "==> Compressed qcow2 ready: $OUT_QCOW2 ($(du -h "$OUT_QCOW2" | cut -f1))"
fi

# In release profile, ensure appmageos-release.qcow2 is also available as an alias
if [[ "$PROFILE" == "release" ]]; then
  (cd "$DIST_DIR" && ln -sf "appmageos.qcow2" "appmageos-release.qcow2")
fi

# 2. Generate Incus metadata.yaml
cat > "$TMP_DIR/metadata.yaml" <<EOF
architecture: x86_64
creation_date: $(date +%s)
properties:
  description: ${DESCRIPTION}
  os: AppMageOS
  release: ${VERSION}
  variant: ${VARIANT}
EOF

# 3. Create metadata.tar.xz
echo "==> Packaging Incus metadata ($OUT_METADATA)..."
tar -C "$TMP_DIR" -cJf "$OUT_METADATA" metadata.yaml

# 4. Create unified Incus image tarball (contains metadata.yaml and disk.qcow2)
echo "==> Packaging unified Incus image tarball ($OUT_UNIFIED)..."
tar -C "$TMP_DIR" -cf "$OUT_UNIFIED" metadata.yaml
(
  cd "$DIST_DIR"
  ln -f "$OUT_QCOW2" "$TMP_DIR/disk.qcow2" 2>/dev/null || ln -sf "$OUT_QCOW2" "$TMP_DIR/disk.qcow2"
  tar -h -C "$TMP_DIR" -uf "$OUT_UNIFIED" disk.qcow2
)

# 5. Write an image manifest (image.json) for external inventory and discovery. The digests let a
# host check what it downloaded before importing it (cloud-try-compute-pool.md §5.5: hosts import
# `appmageos-<version>` and verify `sha256`).
QCOW2_SHA256="$(sha256sum "$OUT_QCOW2" | cut -d' ' -f1)"
METADATA_SHA256="$(sha256sum "$OUT_METADATA" | cut -d' ' -f1)"
# What Incus calls the image: the digest of both files, metadata first.
FINGERPRINT="$(cat "$OUT_METADATA" "$OUT_QCOW2" | sha256sum | cut -d' ' -f1)"
cat > "$DIST_DIR/image.json" <<EOF
{
  "os": "AppMageOS",
  "version": "${VERSION}",
  "variant": "${VARIANT}",
  "architecture": "x86_64",
  "format": "qcow2",
  "qcow2File": "$(basename "$OUT_QCOW2")",
  "qcow2Bytes": $(stat -c%s "$OUT_QCOW2" 2>/dev/null || stat -f%z "$OUT_QCOW2" 2>/dev/null || echo 0),
  "sha256": "${QCOW2_SHA256}",
  "alias": "appmageos-${VERSION}",
  "metadataFile": "metadata.tar.xz",
  "metadataSha256": "${METADATA_SHA256}",
  "fingerprint": "${FINGERPRINT}",
  "unifiedTarFile": "$(basename "$OUT_UNIFIED")",
  "publishedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

echo "==> Packaging complete! Artifacts served under OSPortal /artifacts/images/$PROFILE/:"
echo "    - $OUT_QCOW2 ($(du -h "$OUT_QCOW2" | cut -f1))"
echo "    - $OUT_METADATA ($(du -h "$OUT_METADATA" | cut -f1))"
echo "    - $OUT_UNIFIED ($(du -h "$OUT_UNIFIED" | cut -f1))"
echo "    - $DIST_DIR/image.json"
