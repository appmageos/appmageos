#!/usr/bin/env bash
set -euo pipefail

# Signs an OS-update file (a release manifest.json or a channel pointer
# channels/<channel>.json) with the AppMageOS release signing key, writing
# <file>.sig next to it: ECDSA P-384 over SHA-384, DER. The installed
# machine's UpdateEngine (appmage_dbus_server/system_update.py) refuses the
# file unless the signature verifies with one of the keys baked into its
# image at /usr/lib/appmage/update/trusted-keys/*.pem.
#
# The key comes from APPMAGE_UPDATE_SIGNING_KEY: a key file for test releases or a
# pkcs11: URI for the hardware key. See scripts/lib/release-signing.sh and
# release-engineering.md §7.
#
# Usage: scripts/sign-update-manifest.sh <file>

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FILE="${1:?Usage: $0 <file>}"
# shellcheck source=lib/release-signing.sh
source "$ROOT_DIR/scripts/lib/release-signing.sh"

release_sign update "$FILE"
echo "==> Signed: $FILE.sig"
