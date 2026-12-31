#!/usr/bin/env bash
# scripts/import-incus-image.sh
# Imports the AppMageOS development image into Incus using OSPortal URL.
# Can be run from host targeting a Dev instance (--instance <name>), or inside guest.
set -euo pipefail

INSTANCE=""
PORTAL_URL=""
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --instance|-i)
      INSTANCE="$2"
      shift 2
      ;;
    --portal-url|-u)
      PORTAL_URL="$2"
      shift 2
      ;;
    --force|-f)
      FORCE=1
      shift
      ;;
    *)
      if [ -z "$INSTANCE" ]; then
        INSTANCE="$1"
      elif [ -z "$PORTAL_URL" ]; then
        PORTAL_URL="$1"
      fi
      shift
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# If --instance is specified, dispatch execution to the instance via `just run`
if [ -n "$INSTANCE" ]; then
  echo "==> Running Incus image import on instance: $INSTANCE"
  # Copy this script into target instance and execute it inside
  just write --instance "$INSTANCE" "/tmp/import-incus-image-guest.sh" "$SCRIPT_DIR/import-incus-image.sh" 2>/dev/null || \
    just run --instance "$INSTANCE" -- tee /tmp/import-incus-image-guest.sh < "$SCRIPT_DIR/import-incus-image.sh" >/dev/null

  GUEST_ARGS=""
  [ -n "$PORTAL_URL" ] && GUEST_ARGS="--portal-url '$PORTAL_URL'"
  [ "$FORCE" -eq 1 ] && GUEST_ARGS="$GUEST_ARGS --force"

  just run --instance "$INSTANCE" -- chmod +x /tmp/import-incus-image-guest.sh
  just run --instance "$INSTANCE" -- /tmp/import-incus-image-guest.sh $GUEST_ARGS
  exit 0
fi

# --- Executing inside the target system (guest or host) ---

# 1. Discover or verify Incus availability
if ! command -v incus >/dev/null 2>&1; then
  echo "Error: incus command not found on target machine." >&2
  exit 1
fi

# Check if image already exists
if incus image list -c a | grep -qw "appmageos-dev"; then
  if [ "$FORCE" -eq 0 ]; then
    echo "==> Incus image 'appmageos-dev' is already imported into image store."
    incus image list -c a,f,d,t,s "appmageos-dev"
    exit 0
  fi
  echo "==> Force flag provided. Removing existing 'appmageos-dev' image..."
  incus image delete appmageos-dev || true
fi

# 2. Discover working OSPortal URL
if [ -z "$PORTAL_URL" ]; then
  CANDIDATE_URLS=(
    "http://os-dev.appmage.online:4035"
    "http://10.0.2.2:4035"
    ${APPMAGE_LAN_PORTAL_URL:+"$APPMAGE_LAN_PORTAL_URL"}
    "http://localhost:4035"
    "https://os.appmage.online"
  )
  for u in "${CANDIDATE_URLS[@]}"; do
    if curl -s -f -m 3 "$u/artifacts/index.json" >/dev/null 2>&1; then
      PORTAL_URL="$u"
      break
    fi
  done
fi

if [ -z "$PORTAL_URL" ]; then
  echo "Error: Could not reach OSPortal artifacts endpoint. Specify --portal-url explicitly." >&2
  exit 1
fi

echo "==> Using OSPortal URL: $PORTAL_URL"

TMP_BASE="/tmp"
[ -d /var/tmp ] && [ -w /var/tmp ] && TMP_BASE="/var/tmp"
TMP_DIR="$(mktemp -d "$TMP_BASE/appmageos-incus-import-XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# 3. Download metadata and qcow2 from OSPortal
METADATA_URL="$PORTAL_URL/artifacts/images/dev/metadata.tar.xz"
QCOW2_URL="$PORTAL_URL/artifacts/images/dev/appmageos-dev.qcow2"
UNIFIED_URL="$PORTAL_URL/artifacts/images/dev/appmageos-dev.incus.tar"

# unsigned-download: a development image from the maintainers' own portal, only ever run as a virtual machine
echo "==> Fetching Incus metadata from $METADATA_URL..."
if ! curl -f -L --progress-bar -o "$TMP_DIR/metadata.tar.xz" "$METADATA_URL"; then
  echo "==> Trying unified tarball from $UNIFIED_URL..."
  # unsigned-download: the same development image in one file
  if curl -f -L --progress-bar -o "$TMP_DIR/appmageos-dev.incus.tar" "$UNIFIED_URL"; then
    echo "==> Importing unified Incus image..."
    incus image import "$TMP_DIR/appmageos-dev.incus.tar" --alias appmageos-dev
    echo "==> Verification:"
    incus image list -c a,f,d,t,s "appmageos-dev"
    exit 0
  fi
  echo "Error: Failed to download Incus image metadata from OSPortal." >&2
  exit 1
fi

echo "==> Downloading compressed AppMageOS QCOW2 from $QCOW2_URL..."
mkdir -p /var/lib/appmage/images 2>/dev/null || true
TARGET_QCOW2="/var/lib/appmage/images/appmageos-dev.qcow2"
if [ ! -w /var/lib/appmage/images ]; then
  TARGET_QCOW2="$TMP_DIR/disk.qcow2"
fi

# unsigned-download: the disk of the same development image
curl -f -L --progress-bar -o "$TARGET_QCOW2" "$QCOW2_URL"

# 4. Import into Incus image store
echo "==> Importing image into Incus store with alias 'appmageos-dev'..."
incus image import "$TMP_DIR/metadata.tar.xz" "$TARGET_QCOW2" --alias appmageos-dev

echo "==> Image import successful!"
incus image list -c a,f,d,t,s "appmageos-dev"
