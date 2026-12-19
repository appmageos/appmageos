#!/usr/bin/env bash
set -euo pipefail

# Distribution script for AppMageOS
# Usage: ./scripts/dist.sh <dev|release>

PROFILE="${1:-}"

if [[ -z "$PROFILE" ]]; then
    echo "Error: Profile (dev or release) must be specified."
    echo "Usage: $0 <dev|release>"
    exit 1
fi

# Legacy aliases kept for backward compatibility
[[ "$PROFILE" == "vm" ]] && PROFILE="dev"
[[ "$PROFILE" == "hardware" || "$PROFILE" == "installed" ]] && PROFILE="release"

if [[ "$PROFILE" != "dev" && "$PROFILE" != "release" ]]; then
    echo "Error: Invalid profile '$PROFILE'. Must be dev or release."
    exit 1
fi

# 1. Read current version from mkosi.version
if [[ ! -f mkosi.version ]]; then
    echo "Error: mkosi.version file not found in root directory."
    exit 1
fi
VERSION=$(tr -d '[:space:]' < mkosi.version)
echo "Distributing AppMageOS Version: $VERSION (Profile: $PROFILE)"

# 2. Build the OS image using mkosi
echo "Building AppMageOS image..."
./scripts/build-os.sh "$PROFILE"

# 3. Locate the image only within its profile-owned output directory.
OUTPUT_DIR="dist/$PROFILE"
IMAGE_ID="appmageos-$PROFILE"
RAW_IMAGE=$(find -L "$OUTPUT_DIR" -maxdepth 1 -type f -name "${IMAGE_ID}_*.raw" -printf '%T@ %p\n' | sort -n | tail -n 1 | cut -d' ' -f2-)

if [[ -z "$RAW_IMAGE" || ! -f "$RAW_IMAGE" ]]; then
    echo "Error: Built raw image file not found in $OUTPUT_DIR/."
    exit 1
fi

echo "Found raw image: $RAW_IMAGE"

# 4. Compress the raw image using zstd -19
ZST_IMAGE="${RAW_IMAGE}.zst"
echo "Compressing $RAW_IMAGE to $ZST_IMAGE using zstd -19 (this may take a moment)..."
zstd -19 -f -k "$RAW_IMAGE"

# 5. Generate SHA256 checksum manifest
MANIFEST="${ZST_IMAGE}.sha256"
echo "Generating SHA256 checksum manifest..."
(cd "$OUTPUT_DIR" && sha256sum "$(basename "$ZST_IMAGE")" > "$(basename "$MANIFEST")")

echo "Distribution build complete!"
echo "Artifact: $ZST_IMAGE"
echo "Manifest: $MANIFEST"
