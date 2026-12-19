#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../lib/sync-symlink.sh"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
printf '%s' original > "$fixture/unit"
ln -s unit "$fixture/source"
printf '%s' dereferenced > "$fixture/destination"
sync_install_symlink "$fixture/source" "$fixture/destination" bash -c
test -L "$fixture/destination"
test "$(readlink "$fixture/destination")" = unit
test "$(<"$fixture/unit")" = original
sync_install_symlink "$fixture/source" "$fixture/destination" bash -c
ln -s /usr/lib/systemd/user/spice-vdagent.service "$fixture/absolute"
sync_install_symlink "$fixture/absolute" "$fixture/destination" bash -c
test "$(readlink "$fixture/destination")" = /usr/lib/systemd/user/spice-vdagent.service
if sync_install_symlink "$fixture/unit" "$fixture/destination" bash -c; then exit 1; fi
ln -s "unsafe'link" "$fixture/unsafe"
if sync_install_symlink "$fixture/unsafe" "$fixture/destination" bash -c; then exit 1; fi
printf '%s\n' 'PASS: relative/absolute links, regular-file repair, idempotency and unsafe-input rejection'
