#!/usr/bin/env bash
set -euo pipefail
# Live-deploy the working-tree UpdateEngine/DownloadManager code onto a
# BOOTED release golden-clone VM, so the delta-update path can be iterated
# without a full image rebuild (TASK-229).
#
# The release root is erofs+dm-verity read-only. Rather than overlay the
# whole /usr/lib/appmage (which yanks files out from under every running
# service), this uses per-unit systemd BindPaths drop-ins: only the three
# update units see the patched files, nothing else is disturbed.
#
# Usage: scripts/upgrade-e2e-deploy-daemon.sh <instance>

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="${1:?usage: $0 <instance>}"
X="$ROOT_DIR/mkosi.extra/usr/lib/appmage"
U="$ROOT_DIR/mkosi.extra/usr/lib/systemd/system"
O=/var/lib/appmage/daemon-override

it_log "[$N] staging patched daemon files -> $O"
it_sh "$N" "mkdir -p $O/appmage_dbus_server $O/bin" >/dev/null
for f in system_update.py download_manager.py system_mode.py; do
  ( cd "$ROOT_DIR" && just write --instance "$N" "$O/appmage_dbus_server/$f" "$X/appmage_dbus_server/$f" ) >/dev/null
done
for f in appmage-dbus-server.py appmage-download-worker appmage-os-update-finalize appmage-os-update-check appmage-rootctl; do
  ( cd "$ROOT_DIR" && just write --instance "$N" "$O/bin/$f" "$X/$f" ) >/dev/null
done
for u in appmage-download-worker@.service appmage-os-update-check.service appmage-os-update-check.timer \
         appmage-os-update-finalize@.service appmage-os-update-postboot.service \
         appmage-os-update-went-back.service; do
  ( cd "$ROOT_DIR" && just write --instance "$N" "/etc/systemd/system/$u" "$U/$u" ) >/dev/null
done

it_log "[$N] installing per-unit BindPaths drop-ins + reloading"
deploy="$(mktemp)"
cat > "$deploy" <<'SH'
set -e
O=/var/lib/appmage/daemon-override
chmod 0755 "$O"/bin/* "$O"/appmage_dbus_server/*.py 2>/dev/null || true

# Bind INDIVIDUAL files (not the package dir -- that would shadow every
# other appmage_dbus_server module and break the import).
PYBIND=""
for f in system_update.py download_manager.py system_mode.py; do
  PYBIND="${PYBIND}BindReadOnlyPaths=$O/appmage_dbus_server/$f:/usr/lib/appmage/appmage_dbus_server/$f"$'\n'
done

mkdir -p /etc/systemd/system/appmage-dbus-server.service.d
{ echo "[Service]"
  echo "BindReadOnlyPaths=$O/bin/appmage-dbus-server.py:/usr/lib/appmage/appmage-dbus-server.py"
  printf '%s' "$PYBIND"
} > /etc/systemd/system/appmage-dbus-server.service.d/10-e2e-override.conf

for tmpl in appmage-download-worker@ appmage-os-update-finalize@; do
  bin="${tmpl%@}"
  mkdir -p "/etc/systemd/system/${tmpl}.service.d"
  { echo "[Service]"
    echo "BindReadOnlyPaths=$O/bin/${bin}:/usr/lib/appmage/${bin}"
    echo "BindReadOnlyPaths=$O/bin/appmage-rootctl:/usr/lib/appmage/appmage-rootctl"
    printf '%s' "$PYBIND"
  } > "/etc/systemd/system/${tmpl}.service.d/10-e2e-override.conf"
done
# /usr/local/bin is on the read-only erofs root -- no wrapper there. The
# finalize unit calls /usr/lib/appmage/appmage-rootctl (bound above);
# manual/test calls use that full path too.

python3 -m py_compile "$O/bin/appmage-dbus-server.py" "$O/appmage_dbus_server/system_update.py" || exit 2
systemctl daemon-reload
systemctl restart appmage-dbus-server.service || true
sleep 3
systemctl is-active appmage-dbus-server.service || true
P=$(systemctl show -p MainPID --value appmage-dbus-server.service)
grep -q VALIDSIG "/proc/$P/root/usr/lib/appmage/appmage_dbus_server/system_update.py" 2>/dev/null \
  && echo "OVERRIDE-LIVE" || echo "OVERRIDE-MISSING"
SH
out="$(it_sh "$N" "$(cat "$deploy")" 2>&1 || true)"
rm -f "$deploy"
echo "$out"
echo "$out" | grep -q OVERRIDE-LIVE || it_fail "[$N] daemon override not visible in the service namespace"
it_log "[$N] daemon override live (per-unit BindPaths)"
