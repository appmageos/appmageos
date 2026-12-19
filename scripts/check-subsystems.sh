#!/usr/bin/env bash
set -euo pipefail

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/lib/check-assertions.sh"

for package in waydroid lxc dnsmasq nftables ipset wl-clipboard; do
  grep -Eq "^[[:space:]]+$package$" "$ROOT_DIR/mkosi.conf"
done

# Android is on demand. The host must not supply Wine or a second launch path.
reject_grep_match -Eq '^[[:space:]]+(wine|wine-staging|winetricks)([[:space:]]|$)' "$ROOT_DIR/mkosi.conf"
grep -Fxq 'disable waydroid-container.service' "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system-preset/20-appmage-runtime.preset"
grep -Fxq 'L /etc/waydroid-extra/images - - - - /var/lib/waydroid/images/current' "$ROOT_DIR/mkosi.extra/usr/lib/tmpfiles.d/appmage-subsystems.conf"
for removed in applications/{Waydroid,waydroid.app.install,waydroid.market}.desktop dbus-1/system-services/id.waydro.Container.service; do
  grep -Fxq "    /usr/share/$removed" "$ROOT_DIR/mkosi.conf"
done
for helper in appmage-android-box android_box_images.py configure_waydroid_cfg.py appmage_dbus_server/{android_box,android_storage}.py; do
  test -f "$ROOT_DIR/mkosi.extra/usr/lib/appmage/$helper"
  grep -Fq "mkosi.extra/usr/lib/appmage/$helper:/usr/lib/appmage/$helper" "$ROOT_DIR/scripts/sync-all.sh"
done
for retired in "$ROOT_DIR"/subsystems/{android,windows} \
    "$ROOT_DIR"/subsystems/web-runtime/apps/settings/src/client/components/panels/{Android,Windows}Panel.js \
    "$ROOT_DIR"/mkosi.extra/usr/lib/appmage/appmage-{android,windows}-runtime \
    "$ROOT_DIR"/mkosi.extra/usr/lib/systemd/system/appmage-{android,windows}d.service; do
  [[ ! -e "$retired" && ! -L "$retired" ]] || { echo "Retired runtime path: $retired" >&2; exit 1; }
done

for retired in android windows; do
  result=0
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-subsystemctl" status "$retired" >/dev/null 2>&1 || result=$?
  [[ "$result" == 2 ]]
done

for descriptor in "$ROOT_DIR"/subsystems/*/payload.json; do
  [[ -f "$descriptor" ]] || continue
  name="$(basename "$(dirname "$descriptor")")"
  dir="$ROOT_DIR/subsystems/$name"
  manifest="$dir/sysext.extra/usr/share/appmage/extensions/$name/manifest.json"
  payload="$dir/payload.json"

  jq -e '
    .id | type == "string"
  ' "$manifest" >/dev/null
  jq -e '
    .apiVersion == 1 and
    .kind == "subsystem" and
    (.ui.settingsPages | length) > 0 and
    (.ui.appManagerProviders | length) > 0
  ' "$manifest" >/dev/null
  jq -e '.schemaVersion == 1 and .subsystem == $name' --arg name "$name" "$payload" >/dev/null

  mkosi -C "$dir" summary >/dev/null 2>&1
done

grep -qx 'ID=appmageos' "$ROOT_DIR/mkosi.extra/etc/os-release"
grep -qx 'SYSEXT_LEVEL=2026.06' "$ROOT_DIR/mkosi.extra/etc/os-release"
grep -qx 'enable systemd-homed.service' "$ROOT_DIR/mkosi.extra/etc/systemd/system-preset/10-greetd.preset"
grep -qx 'DefaultStorage=directory' "$ROOT_DIR/mkosi.extra/etc/systemd/homed.conf.d/20-appmageos.conf"
# The factory account is initialized in live mode, but must never be unlocked
# again on installed/portable systems. Its early marker guard is exercised by
# check-assertions.test.mjs, before any account/password commands can execute.
grep -qx 'enable appmage-default-user.service' "$ROOT_DIR/mkosi.extra/etc/systemd/system-preset/10-greetd.preset"
grep -Fxq 'if [[ -f /var/lib/appmage/provisioning/portable.json || -f /var/lib/appmage/provisioning/installed.json ]]; then' \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/ensure-default-homed-user"
grep -q 'IMAGE_ID.*appmageos-dev' "$ROOT_DIR/mkosi.postinst"
test -f "$ROOT_DIR/mkosi.extra/usr/lib/tmpfiles.d/appmage-subsystems.conf"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-rootctl"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-android-box"
test -f "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-dbus-server.service"
test -f "$ROOT_DIR/mkosi.extra/usr/share/dbus-1/system.d/org.appmage.Root1.conf"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-installerd.py"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-installerctl"
test -f "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-installerd.service"
test -f "$ROOT_DIR/mkosi.extra/usr/share/dbus-1/system.d/org.appmage.Installer1.conf"
test -f "$ROOT_DIR/mkosi.extra/usr/share/dbus-1/system.d/org.appmage.installer-homed.conf"
test -f "$ROOT_DIR/mkosi.extra/usr/share/dbus-1/system-services/org.appmage.Installer1.service"
test -f "$ROOT_DIR/mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy"
test -f "$ROOT_DIR/mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules"
grep -q '^z /etc/polkit-1/rules.d 0750 root polkitd -$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/tmpfiles.d/appmage-systemd-permissions.conf"
test -f "$ROOT_DIR/subsystems/web-runtime/apps/user-session-server/systemd/appmage-session-agent.service"
test -f "$ROOT_DIR/subsystems/web-runtime/session-agent/Cargo.toml"
if [[ -d "$ROOT_DIR/mkosi.extra/etc/sudoers.d" ]]; then
  reject_grep_match -Rqs 'appmage-rootctl' "$ROOT_DIR/mkosi.extra/etc/sudoers.d"
  reject_grep_match -Rqs 'appmage-userctl' "$ROOT_DIR/mkosi.extra/etc/sudoers.d"
fi

echo "Subsystem image definitions, manifests, compatibility metadata, and homed defaults are valid."
