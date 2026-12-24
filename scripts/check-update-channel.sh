#!/usr/bin/env bash
set -euo pipefail
# How long the published update information of a channel is still valid. A person signs it by hand
# (refresh-update-channel.sh), and after its expiry no computer finds an update, so this fails 30 days
# before. .github/workflows/update-channel.yml runs it every week, and a failed run sends a mail.
#
# Usage: scripts/check-update-channel.sh [channel] [file]    file: this pointer instead of the published one
# Exit: 0 valid for longer, 1 sign it again now, 2 could not be checked.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHANNEL="${1:-stable}"
FILE="${2:-}"
if [[ -z "$FILE" ]]; then
  source "$ROOT_DIR/scripts/lib/image-portal-url.sh"
  FILE="$(mktemp)"; trap 'rm -f "$FILE"' EXIT
  url="$(image_portal_url release "${APPMAGE_IMAGE_PORTAL_URL:-}")"
  curl -fsSL --proto '=https,http' --retry 3 --connect-timeout 10 -m 60 -o "$FILE" "${url%/}/artifacts/public/updates/channels/$CHANNEL.json" \
    || { echo "The update information of channel $CHANNEL could not be read from $url." >&2; exit 2; }
fi
python3 "$ROOT_DIR/scripts/update-metadata.py" remaining "$FILE"
