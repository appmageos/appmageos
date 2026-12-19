#!/usr/bin/env bash
set -euo pipefail
# Serve a directory of systemd-sysupdate artifacts over plain HTTP on the
# LAN, for the A/B upgrade e2e loop (TASK-217/220). The image's *.transfer
# files hardcode https://os.appmage.online/...; the test points a
# definitions override at THIS server instead (see test-upgrade-e2e.sh).
#
# Binds 0.0.0.0 so a VM (SLIRP -> host) and a LAN test machine both reach it.
#
# Usage: scripts/serve-update-artifacts.sh <dir> [port]
#   default port 8099. Prints the base URL, runs in the foreground.
#   The test starts/stops this itself; run it by hand only to debug.

DIR="${1:?Usage: $0 <dir> [port]}"
PORT="${2:-8099}"
[[ -d "$DIR" ]] || { echo "No such directory: $DIR" >&2; exit 1; }

# The transfer Path= is .../updates/ -- serve $DIR AS that path so a
# verbatim URL swap (host only) works.
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/updates"
# Hard-link the artifacts in (same filesystem in .runtime); fall back to copy.
for f in "$DIR"/*; do
  [[ -e "$f" ]] || continue
  ln "$f" "$ROOT/updates/" 2>/dev/null || cp "$f" "$ROOT/updates/"
done

lan_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)"
echo "==> Serving $DIR"
echo "==> VM (SLIRP):   http://10.0.2.2:${PORT}/updates/"
echo "==> LAN:          http://${lan_ip:-<host-ip>}:${PORT}/updates/"
echo "==> Contents:"; ls -la "$ROOT/updates/" | sed 's/^/    /'
exec python3 -m http.server "$PORT" --bind 0.0.0.0 --directory "$ROOT"
