#!/usr/bin/env bash
# The disk-unlock PCR signing key for one image build (TASK-910,
# project/docs/architecture/specs/disk-encryption-and-home-storage.md §5.3, Q2).
#
#   scripts/prepare-pcr-unlock-key.sh <profile> <tools-dir> <image-tree>
#
# - release: the pcr-signing key on the hardware key (2026-12-18 ceremony), as the pkcs11 URI
#   build-os.sh sets (APPMAGE_BOARD_PCR_URI). Missing is an error, never a silent substitute.
# - dev (and every other profile): a local key under .runtime/keys, made on
#   first use and kept, so successive dev images unlock each other's installs.
#   Never committed (.runtime is ignored).
#
# <tools-dir> (fresh, private, removed with the build) receives the ukify
# wrapper (scripts/mkosi-tools/ukify) and the key pair; build-os.sh hands it to
# mkosi as --extra-search-path. <image-tree> receives only the PUBLIC key, at
# /usr/lib/appmage/tpm2-pcr-unlock-public-key.pem: the installer binds a
# protected install's var to it, and the re-seal service and Settings use it.
# Idempotent.
set -euo pipefail

PROFILE=$1
TOOLS_DIR=$2
IMAGE_TREE=$3
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$PROFILE" == "release" ]]; then
  # The disk-unlock PCR key is on the hardware key (pcr-signing, made 2026-12-18); the ukify
  # wrapper signs through it (unlock.uri). Never a key file for a release.
  : "${APPMAGE_BOARD_PCR_URI:?release builds sign with the board: build-os.sh sets APPMAGE_BOARD_PCR_URI}"
  crt="${APPMAGE_BOARD_PCR_CERT:?}"
  key=""
else
  dev_dir="$ROOT_DIR/.runtime/keys"
  key="$dev_dir/appmage-pcr-unlock-dev.key"
  crt="$dev_dir/appmage-pcr-unlock-dev.crt"
  if [[ ! -f "$key" || ! -f "$crt" ]]; then
    install -d -m0700 "$dev_dir"
    ( umask 077
      openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
        -keyout "$key" -out "$crt" -subj "/O=AppMage/CN=AppMage OS dev disk-unlock PCR key" 2>/dev/null )
    echo "==> Made a local dev disk-unlock PCR key: $key"
  fi
fi

bits=$(openssl x509 -in "$crt" -noout -text 2>/dev/null | sed -n 's/.*Public-Key: (\([0-9]*\) bit.*/\1/p')
[[ "$bits" == "2048" ]] || { echo "Build refused: the disk-unlock PCR key must be RSA 2048 (got '${bits:-unknown}')." >&2; exit 1; }

install -d -m0700 "$TOOLS_DIR"
install -m0755 "$ROOT_DIR/scripts/mkosi-tools/ukify" "$TOOLS_DIR/ukify"
if [[ -n "$key" ]]; then
  install -m0600 "$key" "$TOOLS_DIR/unlock.key"
else
  ( umask 077; printf '%s\n' "$APPMAGE_BOARD_PCR_URI" > "$TOOLS_DIR/unlock.uri" )
fi
install -m0644 "$crt" "$TOOLS_DIR/unlock.crt"
openssl x509 -in "$crt" -noout -pubkey > "$TOOLS_DIR/unlock.pub"

install -d -m0755 "$IMAGE_TREE/usr/lib/appmage"
install -m0644 "$TOOLS_DIR/unlock.pub" "$IMAGE_TREE/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem"
echo "==> Disk-unlock PCR key: $(openssl x509 -in "$crt" -noout -fingerprint -sha256 | cut -d= -f2)"
