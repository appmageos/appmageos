#!/usr/bin/env bash
set -euo pipefail
trap 'echo "check-package-profiles.sh: FAILED at line $LINENO: ${BASH_COMMAND}" >&2' ERR

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly COMMON="$ROOT_DIR/mkosi.conf"
source "$ROOT_DIR/scripts/lib/check-assertions.sh"

grep -Fq 'scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-avx2" avx2' "$ROOT_DIR/scripts/build-os.sh"
grep -Fq 'scripts/fetch-bun.sh "$BUILD_TREE/usr/lib/appmage/runtime/bun-baseline" baseline' "$ROOT_DIR/scripts/build-os.sh"
grep -Fq 'SHASUMS256.txt' "$ROOT_DIR/scripts/fetch-bun.sh"

for package in \
  cage greetd-regreet swaylock swaybg wallutils qt6-wayland \
  python-evdev papirus-icon-theme gutenprint foomatic-db-engine \
  foomatic-db-ppds foomatic-db-gutenprint-ppds open-vm-tools \
  virtualbox-guest-utils-nox hyperv qemu-guest-agent; do
  reject_grep_match -Eq "^[[:space:]]+${package}$" "$COMMON"
done

for package in restic fuse2 rsync adwaita-icon-theme wayfire xdg-desktop-portal-wlr podman podman-docker podman-compose fuse-overlayfs tmux spice-vdagent xorg-xwayland xclip clipnotify; do
  grep -Eq "^[[:space:]]+${package}$" "$COMMON"
done

grep -qx '    qemu-guest-agent' "$ROOT_DIR/mkosi.profiles/vm/mkosi.conf"
# Compatibility/clipboard packages are shared by installed hardware and VMs;
# the VM profile must not redeclare them (TASK-058, production clipboard fix).
for package in spice-vdagent xorg-xwayland xclip clipnotify; do
  reject_grep_match -Eq "^[[:space:]]+${package}$" "$ROOT_DIR/mkosi.profiles/vm/mkosi.conf"
done
# TASK-195 unified release images include all agents, each gated by its actual
# hypervisor. The old one-package vmware/virtualbox/hyperv profiles were removed.
for package in qemu-guest-agent open-vm-tools virtualbox-guest-utils-nox hyperv; do
  grep -qx "    $package" "$ROOT_DIR/mkosi.profiles/release/mkosi.conf"
done
for pair in vmtoolsd:vmware vmware-vmblock-fuse:vmware vboxservice:oracle hv_kvp_daemon:microsoft hv_vss_daemon:microsoft; do
  grep -qx "ConditionVirtualization=${pair#*:}" "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/${pair%:*}.service.d/appmage-virt-condition.conf"
done
for hypervisor in qemu kvm; do
  grep -qx "ConditionVirtualization=|$hypervisor" "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/qemu-guest-agent.service.d/appmage-virt-condition.conf"
done

# One image serves computers and containers: what needs a device, or is the host's work, stays off in a container.
for unit in systemd-firstboot greetd iwd bluetooth upower power-profiles-daemon \
  podman podman-restart podman-auto-update podman-clean-transient; do
  grep -qx 'ConditionVirtualization=!container' "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/$unit.service.d/appmage-virt-condition.conf"
done
for unit in appmage-installerd appmage-default-user appmage-incus-permission-watch; do
  grep -qx 'ConditionVirtualization=!container' "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/$unit.service"
done
# This one runs there too: it keeps the machine ID, or every start would be a first start.
[[ ! -e "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/systemd-machine-id-commit.service.d" ]]
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-container-init"

grep -qx 'Include=../dev/mkosi.conf' "$ROOT_DIR/mkosi.profiles/dev-container/mkosi.conf"
grep -Fq 'appmageos-dev-container' "$ROOT_DIR/mkosi.postinst"
grep -Fq 'usermod --add-subuids 100000-165535 appmage' "$ROOT_DIR/mkosi.postinst"
grep -Fq 'usermod --add-subgids 100000-165535 appmage' "$ROOT_DIR/mkosi.postinst"

grep -qx '    linux-firmware' "$COMMON"

reject_grep_match -Riq 'Papirus' \
  "$ROOT_DIR/mkosi.extra/etc/skel/.config/gtk-3.0" \
  "$ROOT_DIR/mkosi.extra/etc/skel/.config/gtk-4.0" \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/server/defaults" \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/server/services/IconService.js"

grep -Fq 'greeter_config=/etc/greetd/wayfire-login.ini' "$ROOT_DIR/mkosi.extra/usr/lib/appmage/start-login-shell"
grep -Fq 'exec wayfire -c "$greeter_config"' "$ROOT_DIR/mkosi.extra/usr/lib/appmage/start-login-shell"
grep -Fq 'appmage_login_shell = /usr/bin/shell --login-mode' "$ROOT_DIR/mkosi.extra/etc/greetd/wayfire-login.ini"
grep -Fq 'm greeter network' "$ROOT_DIR/mkosi.extra/usr/lib/sysusers.d/appmage-greeter-network.conf"
grep -Fq 'refresh_guest_runtime_namespaces()' "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq "'user-session-server@*.service'" "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq 'timeout 15s systemctl --user -M "${user_name}@" restart appmage-desktop-shell.service' "$ROOT_DIR/scripts/sync-all.sh"
reject_grep_match -Eq '^[[:space:]]*[^#[:space:]].*try-restart appmage-desktop-shell.service' "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq "pgrep -u greeter -f 'shell --login-mode'" "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq -- '--restart-session' "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq 'Explicitly restarting the complete greetd/login session.' "$ROOT_DIR/scripts/sync-all.sh"
grep -Fq 'refresh_guest_runtime_namespaces' "$ROOT_DIR/scripts/sync-all.sh"
reject_grep_match -Fq '/run/appmage/sessions/1000/transport.sock' "$ROOT_DIR/scripts/sync-all.sh"
reject_grep_match -Rq 'exec cage' "$ROOT_DIR/mkosi.extra/usr/lib/appmage"
reject_grep_match -Rqs 'cage -s' "$ROOT_DIR/mkosi.extra/etc/greetd" "$ROOT_DIR/mkosi.profiles"
for config in \
  "$ROOT_DIR/mkosi.extra/etc/greetd/config.toml"; do
  grep -Fq 'command = "/usr/lib/appmage/start-login-shell"' "$config"
done
# Dev profile may optionally override greetd; only check it if the file exists.
if [[ -f "$ROOT_DIR/mkosi.profiles/dev/mkosi.extra/etc/greetd/config.toml" ]]; then
  grep -Fq 'command = "/usr/lib/appmage/start-login-shell"' \
    "$ROOT_DIR/mkosi.profiles/dev/mkosi.extra/etc/greetd/config.toml"
fi

echo "Preview package profiles, firmware coverage, and Adwaita defaults are valid."
