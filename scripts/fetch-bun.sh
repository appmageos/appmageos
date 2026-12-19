#!/usr/bin/env bash
set -euo pipefail

readonly VERSION="${BUN_VERSION:-1.4.5}"
readonly OUTPUT="${1:?usage: fetch-bun.sh <output-path> [avx2|baseline]}"
readonly VARIANT="${2:-avx2}"
readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly RELEASE_URL="https://github.com/oven-sh/bun/releases/download/bun-v$VERSION"

# Bun's default Linux x64 build assumes AVX2 -- an instant, unconditional
# SIGILL on Goldmont/Atom-class CPUs (e.g. Pentium N4200) and anything older
# than Haswell/Excavator that lacks it. Confirmed live, 2026-08-21: this is
# not a rare edge case, it crash-loops appmage-machine-agent forever on such
# hardware. Bun also publishes an official "baseline" build (SSE4.2 floor,
# no AVX2 assumed) for exactly this case -- fetch and pin both variants so
# the OS can dispatch to the right one per-machine instead of dropping
# low-end hardware support.
#
# Pinned to 1.4.5 (2026-11-30). 1.4.0 was tried on 2026-08-22 and reverted
# the same day: upstream oven-sh/bun#39830 let a paused net.Socket stop
# draining a long-lived, quiet connection, which left AppMageCompositorService's
# persistent Wayfire IPC subscription half-closed and triggered Wayfire's own
# ipc plugin EOF bug (plugins/ipc/ipc.cpp never read()s when FIONREAD is 0), so
# it spun a full core forever (TASK-169). #39830 merged 2026-08-24 and ships in
# 1.4.1+. Upgrade verification for this pin must include several minutes of a
# real desktop session with Wayfire's own CPU staying low (TASK-171), because
# that regression showed up only in the compositor process, never in Bun.
case "$VARIANT" in
  avx2)
    readonly ARCHIVE_NAME="bun-linux-x64.zip"
    readonly ARCHIVE_DIR="bun-linux-x64"
    readonly PINNED_SHA256="94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb"
    ;;
  baseline)
    readonly ARCHIVE_NAME="bun-linux-x64-baseline.zip"
    readonly ARCHIVE_DIR="bun-linux-x64-baseline"
    readonly PINNED_SHA256="dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463"
    ;;
  *)
    echo "unknown bun variant: $VARIANT (expected avx2 or baseline)" >&2
    exit 2
    ;;
esac

readonly CACHE_DIR="$ROOT_DIR/.runtime/cache/bun-$VERSION-$VARIANT"
readonly ARCHIVE="$CACHE_DIR/$ARCHIVE_NAME"
readonly CHECKSUMS="$CACHE_DIR/SHASUMS256.txt"

mkdir -p "$CACHE_DIR" "$(dirname "$OUTPUT")"
[[ -f "$CHECKSUMS" ]] || curl --fail --location --output "$CHECKSUMS" "$RELEASE_URL/SHASUMS256.txt"
[[ -f "$ARCHIVE" ]] || curl --fail --location --output "$ARCHIVE" "$RELEASE_URL/$ARCHIVE_NAME"

expected="$(awk -v name="$ARCHIVE_NAME" '$2 == name { print $1; exit }' "$CHECKSUMS")"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "No trusted checksum for $ARCHIVE_NAME in Bun $VERSION manifest." >&2; exit 1; }
[[ "$expected" == "$PINNED_SHA256" ]] || { echo "Bun upstream checksum does not match repository pin ($VARIANT)." >&2; exit 1; }
actual="$(sha256sum "$ARCHIVE" | awk '{ print $1 }')"
[[ "$actual" == "$PINNED_SHA256" ]] || { echo "Bun archive checksum mismatch ($VARIANT)." >&2; exit 1; }

temporary="$OUTPUT.tmp"
unzip -p "$ARCHIVE" "$ARCHIVE_DIR/bun" > "$temporary"
chmod 0755 "$temporary"
mv -f "$temporary" "$OUTPUT"
"$OUTPUT" --version | grep -Fx "$VERSION" >/dev/null
