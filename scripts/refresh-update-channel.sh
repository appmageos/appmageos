#!/usr/bin/env bash
set -euo pipefail
# Gives the current channel pointer a new expiry and signs it again: the release it points to stays
# the same. Run it before the pointer expires (its expiresAt), then publish it with
# scripts/publish-os-update.sh <version>. Computers refuse an expired pointer: they keep working and
# say that the update information is out of date.
#
# Usage: scripts/refresh-update-channel.sh [channel] [updates-dir]
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FILE="${2:-$ROOT_DIR/dist/public/updates}/channels/${1:-stable}.json"
[[ -f "$FILE" ]] || { echo "no channel pointer at $FILE" >&2; exit 1; }
next="$(mktemp -d)"; trap 'rm -rf "$next"' EXIT
cp "$FILE" "$next/pointer.json"
python3 "$ROOT_DIR/scripts/update-metadata.py" refresh "$next/pointer.json"
"$ROOT_DIR/scripts/sign-update-manifest.sh" "$next/pointer.json"
# Only a signed pointer replaces the current one.
mv "$next/pointer.json" "$FILE"; mv "$next/pointer.json.sig" "$FILE.sig"
echo "==> $FILE is valid until $(jq -r .expiresAt "$FILE")"
