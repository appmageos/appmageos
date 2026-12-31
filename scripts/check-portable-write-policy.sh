#!/usr/bin/env bash
set -euo pipefail
# See check-boot-branding.sh for why this trap exists: bare assertions
# under set -e print nothing on failure, which has cost real debugging
# time before. TASK-107.
trap 'echo "check-portable-write-policy.sh: FAILED at line $LINENO: ${BASH_COMMAND}" >&2' ERR

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/lib/check-assertions.sh"
readonly UNIT="$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-portable-write-policy.service"
readonly SCRIPT="$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-portable-write-policy.sh"
readonly PRESET="$ROOT_DIR/mkosi.extra/usr/lib/systemd/system-preset/20-appmage-live.preset"
readonly INSTALLERD="$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-installerd.py"
readonly MARKER_PATH="/var/lib/appmage/provisioning/portable-usb-mode"

test -f "$UNIT"
test -x "$SCRIPT"

# TASK-133: this unit was originally gated to Persistent-USB installs only
# (ConditionPathExists against the marker below) -- deliberately widened
# to run unconditionally on every install mode, since disposable cache
# has no reason to touch persistent storage regardless of what's backing
# /var. If a Condition against the marker reappears here, that's a
# regression back to the old, narrower behavior -- fail loudly rather
# than silently reintroducing it.
reject_grep_match -qF "ConditionPathExists=$MARKER_PATH" "$UNIT"
# Any other Condition*= (e.g. against portable.json or installed.json) would
# narrow it again just as silently, and so would a gate inside the script.
reject_grep_match -qE '^[[:space:]]*Condition[A-Za-z]*=' "$UNIT"
# TASK-107 (0.3): the script itself branches on installed.json (persistent cache vs live tmpfs)
# and reads portable-usb-mode as a slow-device signal, so those names are allowed in it now.
# /var/tmp is tmpfs in the live session and on sticks, an emptied folder on an internal disk;
# /var/cache is tmpfs only in the live session.
grep -qE '^  mount -t tmpfs .* appmage-vartmp /var/tmp$' "$SCRIPT"
grep -qE '^  is_mountpoint "\$VAR/cache" \|\| mount -t tmpfs .* /var/cache$' "$SCRIPT"
grep -qE '^Storage=none$' "$SCRIPT"
# The 0.2 behaviour (an unconditional tmpfs over /var/cache, wiping every persistent cache at
# boot) must never come back: the only /var/cache tmpfs mount is the indented live-session one.
reject_grep_match -qE '^mount -t tmpfs .* /var/cache$' "$SCRIPT"
grep -qF 'chattr +C "$cache"' "$SCRIPT"
# Slow var device: bounded global dirty limits, never a per-device strict cap (2026-12-17: the
# strict 2 MiB cap throttled every /var writer and froze the desktop on a portable install).
grep -qF 'dirty_background_bytes' "$SCRIPT"
reject_grep_match -qE '^[^#]*echo 1 > "\$bdi/strict_limit"' "$SCRIPT"
# No io.max / IOWriteBandwidthMax throttling (priority inversion behind a shared commit).
reject_grep_match -qE '^[^#]*(io\.max|IOWriteBandwidthMax|IOReadBandwidthMax)' "$SCRIPT"
# The installer and boot-time subvolume creation set No_COW on the cache subvolume.
grep -qF 'VAR_NOCOW_SUBVOLUME_PATHS = frozenset({"cache"})' "$INSTALLERD"
grep -qF 'chattr +C "$path"' "$ROOT_DIR/mkosi.extra/usr/lib/appmage/prepare-persistent-storage"
grep -qF "enable appmage-cache-trim.timer" "$PRESET"

# Static enablement is required because /usr is read-only (erofs) on
# release builds -- enablement can't be created at runtime there, so if
# this preset line is missing, the unit silently never runs at all.
grep -qF "enable appmage-portable-write-policy.service" "$PRESET"

# The marker is still written by the portable-persist install flow: the
# script reads it as one "slow device" signal (TASK-107, 0.3), never as a
# gate on the unit, and appmage-authzd uses it for RBAC-mode signalling.
grep -qF '"/var/lib/appmage/provisioning/portable-usb-mode"' "$INSTALLERD"

# The script must only ever touch /var and /etc (both real, writable,
# non-erofs locations regardless of profile) -- never /usr, which would
# be a write attempt against read-only root on release builds.
reject_grep_match -E '^\s*(mount|cat|install|rm)\b.*[^a-zA-Z]/usr[/ ]' "$SCRIPT"

# Behaviour, not only text: the boot policy and the per-account cache policy against fake roots.
(cd "$ROOT_DIR" && node scripts/with-test-home.mjs python3 -B -m unittest -q tests.test_storage_write_policy tests.test_cache_policy 2>&1 | tail -1 | grep -qx OK)

echo "appmage-portable-write-policy: persistent No_COW cache, live tmpfs, slow-device caps, preset and installer are consistent."
