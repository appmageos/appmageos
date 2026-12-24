#!/usr/bin/env bash
set -euo pipefail

root="${1:-/}"
workspace_dir="${APPMAGE_SOURCE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
source_dir="$workspace_dir/subsystems/web-runtime/apps/user-session-server"
machine_agent_dir="$workspace_dir/subsystems/web-runtime/apps/machine-agent"

if [[ ! -f "$workspace_dir/.runtime/build/remote-capture-poc/libgstappmagepipewire.so" ||
      ! -f "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-remote.so" ||
      ! -f "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-capture.so" ||
      ! -f "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-a11y.so" ]]; then
  "$workspace_dir/scripts/build-remote-capture-poc.sh"
fi
if [[ ! -f "$workspace_dir/.runtime/build/voip/appmage_voip.so" ]]; then
  "$workspace_dir/scripts/build-voip-module.sh"
fi

install -d "$root/usr/share/appmage/web-runtime/apps/user-session-server" "$root/usr/lib/appmage" \
  "$root/usr/lib/systemd/system" "$root/usr/lib/sysusers.d" "$root/usr/lib/tmpfiles.d" \
  "$root/usr/lib/user-tmpfiles.d" "$root/usr/share/dbus-1/services"
if [[ -e "$workspace_dir/.git" ]]; then
  # Real git checkout (dev builds): filter out ignored/untracked cruft
  # (e.g. a locally installed node_modules) via the index, same as
  # build-os.sh's own copy_indexed_tree. `-e`, not `-d`: in a linked git
  # worktree .git is a file, and the old `-d` test sent worktree builds down
  # the raw-copy branch below, which shipped node_modules as a link into the
  # developer's main checkout (found 2026-12-16: gateway "Cannot find package
  # 'zod'" on the 20261216 dev image).
  export_root="$(mktemp -d /tmp/appmage-session-source.XXXXXX)"
  trap 'rm -rf "$export_root"' EXIT
  git -C "$workspace_dir" ls-files -z subsystems/web-runtime/apps/user-session-server \
    | rsync -a --from0 --files-from=- "$workspace_dir/" "$export_root/"
  rsync -a --delete \
    "$export_root/subsystems/web-runtime/apps/user-session-server/" \
    "$root/usr/share/appmage/web-runtime/apps/user-session-server/"
else
  # Release builds already receive a git-index-only export tree, so it is
  # already free of ignored/untracked files -- copy it directly.
  rsync -a --delete --exclude node_modules \
    "$source_dir/" \
    "$root/usr/share/appmage/web-runtime/apps/user-session-server/"
fi
install -m 0755 "$source_dir/scripts/ensure-runtime-key.sh" "$root/usr/lib/appmage/ensure-runtime-key"
install -m 0755 "$source_dir/scripts/ensure-session-secret.sh" "$root/usr/lib/appmage/ensure-session-secret"
install -m 0644 "$source_dir/systemd/user-session-gateway.service" "$root/usr/lib/systemd/system/"
install -m 0644 "$source_dir/systemd/user-session-runtime-key.service" "$root/usr/lib/systemd/system/"
install -m 0644 "$source_dir/systemd/user-session-server@.service" "$root/usr/lib/systemd/system/"
install -d "$root/usr/share/appmage/web-runtime/apps/machine-agent"
install -m 0644 "$machine_agent_dir/main.js" "$root/usr/share/appmage/web-runtime/apps/machine-agent/"
install -m 0644 "$machine_agent_dir/appmage-machine-agent.service" "$root/usr/lib/systemd/system/"
install -d "$root/usr/lib/systemd/system/multi-user.target.wants"
ln -sfn ../appmage-machine-agent.service \
  "$root/usr/lib/systemd/system/multi-user.target.wants/appmage-machine-agent.service"
install -d "$root/usr/lib/systemd/system/user@.service.d" "$root/usr/lib/systemd/user"
install -m 0644 "$source_dir/systemd/50-appmage-session.conf" "$root/usr/lib/systemd/system/user@.service.d/"
# Per-user data locations (user-home-persistence.md section 1b): the unit that moves 0.2 data into
# the home and writes the session environment before user@<uid>, and the generator that gives that
# environment to every unit of the user manager.
install -m 0644 "$source_dir/systemd/appmage-home-data@.service" "$root/usr/lib/systemd/system/"
install -d "$root/usr/lib/systemd/user-environment-generators"
install -m 0755 "$source_dir/systemd/60-appmage-user-dirs.user-env-generator" "$root/usr/lib/systemd/user-environment-generators/60-appmage-user-dirs"
install -m 0755 "$source_dir/systemd/61-appmage-flatpak-exports.user-env-generator" "$root/usr/lib/systemd/user-environment-generators/61-appmage-flatpak-exports"
install -m 0644 "$source_dir/systemd/appmage-desktop-shell.service" "$root/usr/lib/systemd/user/"
# TASK-189 Phase 5: the Browser's own process, and the environment it shares with the desktop shell.
install -m 0644 "$source_dir/systemd/appmage-browser.service" "$root/usr/lib/systemd/user/"
for unit in appmage-desktop-shell.service appmage-browser.service; do
  install -d "$root/usr/lib/systemd/user/$unit.d"
  install -m 0644 "$source_dir/systemd/appmage-web-shell.conf" "$root/usr/lib/systemd/user/$unit.d/50-appmage-web-shell.conf"
done
install -m 0644 "$source_dir/systemd/appmage-session-agent.service" "$root/usr/lib/systemd/user/"
# TASK-641: the per-user file name index (binary: /usr/bin/appmage-file-index, from build-os.sh).
install -m 0644 "$source_dir/systemd/appmage-file-index.service" "$root/usr/lib/systemd/user/"
install -d "$root/usr/lib/systemd/user/graphical-session.target.wants"
ln -sfn ../appmage-file-index.service "$root/usr/lib/systemd/user/graphical-session.target.wants/appmage-file-index.service"
install -m 0644 "$source_dir/systemd/appmage-session-services.service" "$root/usr/lib/systemd/user/"
install -m 0644 "$source_dir/systemd/appmage-wakeword.service" "$root/usr/lib/systemd/user/"
install -m 0644 "$source_dir/systemd/appmage-voip.service" "$root/usr/lib/systemd/user/"
install -m 0644 "$source_dir/systemd/org.freedesktop.secrets.service" "$root/usr/share/dbus-1/services/"
install -m 0644 "$source_dir/systemd/user-session-gateway.sysusers.conf" "$root/usr/lib/sysusers.d/user-session-gateway.conf"
install -m 0644 "$source_dir/systemd/user-session-runtime.tmpfiles.conf" "$root/usr/lib/tmpfiles.d/appmage-runtime.conf"
install -d "$root/usr/share/appmage/web-runtime/apps/whatsapp-bridge"
whatsapp_bridge_dir="$workspace_dir/subsystems/web-runtime/apps/whatsapp-bridge"
if [[ -d "$whatsapp_bridge_dir" ]]; then
  rsync -a --delete --exclude node_modules "$whatsapp_bridge_dir/" "$root/usr/share/appmage/web-runtime/apps/whatsapp-bridge/"
  install -m 0644 "$whatsapp_bridge_dir/systemd/appmage-whatsapp@.service" "$root/usr/lib/systemd/user/"
fi
install -m 0644 "$source_dir/systemd/obsolete-user-units.tmpfiles.conf" \
  "$root/usr/lib/user-tmpfiles.d/appmage-obsolete-user-units.conf"
install -Dm0755 "$workspace_dir/.runtime/build/remote-capture-poc/libgstappmagepipewire.so" \
  "$root/usr/lib/gstreamer-1.0/libgstappmagepipewire.so"
install -Dm0755 "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-remote.so" \
  "$root/usr/lib/wayfire/libappmage-remote.so"
install -Dm0755 "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-capture.so" \
  "$root/usr/lib/wayfire/libappmage-capture.so"
install -Dm0755 "$workspace_dir/.runtime/build/remote-capture-poc/libappmage-a11y.so" \
  "$root/usr/lib/wayfire/libappmage-a11y.so"
install -Dm0755 "$workspace_dir/.runtime/build/voip/appmage_voip.so" \
  "$root/usr/lib/baresip/modules/appmage_voip.so"
