#!/usr/bin/env bash
set -euo pipefail

readonly SOURCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly DESTINATION="${1:-$SOURCE_ROOT/mkosi.cache/clamav-signatures}"

command -v freshclam >/dev/null || { echo "freshclam is required to refresh the signed image seed." >&2; exit 1; }
command -v sigtool >/dev/null || { echo "sigtool is required to validate the signed image seed." >&2; exit 1; }
mkdir -p "$DESTINATION"
chmod 0700 "$DESTINATION"
BUILD_FRESHCLAM_CONFIG="$(mktemp)"
DOWNLOAD_DIRECTORY="$(mktemp -d /tmp/appmage-clamav-signatures.XXXXXX)"
trap 'rm -f "$BUILD_FRESHCLAM_CONFIG"; rm -rf "$DOWNLOAD_DIRECTORY"' EXIT
printf 'DatabaseMirror database.clamav.net\n' > "$BUILD_FRESHCLAM_CONFIG"

cache_valid=true
for database in main.cvd daily.cvd bytecode.cvd; do
    path="$DESTINATION/$database"
    if [[ ! -s "$path" ]] || ! sigtool --info "$path" >/dev/null 2>&1; then cache_valid=false; fi
done
if [[ "$cache_valid" == true ]] && [[ -z "${APPMAGE_REFRESH_SIGNATURES:-}" ]] && ! find "$DESTINATION/daily.cvd" -mmin +10080 -print -quit | grep -q .; then
    exit 0
fi

# FreshClam performs the vendor-supported TLS download and CVD signature
# verification. The invoking developer remains the cache owner; no root files
# are introduced into the worktree.
freshclam --config-file="$BUILD_FRESHCLAM_CONFIG" --datadir="$DOWNLOAD_DIRECTORY" --user="$(id -un)" --stdout --no-warnings

for database in main.cvd daily.cvd bytecode.cvd; do
    path="$DOWNLOAD_DIRECTORY/$database"
    test -s "$path" || { echo "FreshClam did not produce $database." >&2; exit 1; }
    sigtool --info "$path" >/dev/null
    install -m 0644 "$path" "$DESTINATION/$database"
done
