#!/usr/bin/env bash
set -euo pipefail
# Every check below is a bare grep/test/cmp assertion -- on failure that
# prints nothing at all under set -e, and the caller (build-os.sh) only
# sees a bare nonzero exit with no indication which assertion failed or
# why. Wasted real debugging time more than once tracking that down from
# scratch. This trap turns every future failure here into an actionable
# message pointing at the exact failing line/command, without having to
# wrap each of the ~50 assertions individually.
trap 'echo "check-boot-branding.sh: FAILED at line $LINENO: ${BASH_COMMAND}" >&2' ERR

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/lib/check-assertions.sh"
readonly ROOT_THEME="$ROOT_DIR/mkosi.extra/usr/share/plymouth/themes/appmage"
readonly INITRD_TREE="$ROOT_DIR/mkosi.initrd.include/mkosi.extra"
readonly INITRD_THEME="$INITRD_TREE/usr/share/plymouth/themes/appmage"

grep -qx 'Theme=appmage' "$ROOT_DIR/mkosi.extra/etc/plymouth/plymouthd.conf"
grep -qx 'Theme=appmage' "$INITRD_TREE/etc/plymouth/plymouthd.conf"
# KernelModulesInitrdInclude= must stay scoped to root-discovery-critical
# drivers only (storage/USB/filesystem/GPU classes) -- not every installed
# module. A too-broad initrd inflates the UKI, which systemd-stub then has
# to TPM-measure in full before boot (see mkosi.conf's comment, 2026-08-18).
# Do NOT prefix with "re:" in the config file -- mkosi's own config
# parser (parse_kernel_module_filter_regexp) already auto-prepends it at
# parse time; writing it manually double-prefixes and silently breaks
# matching entirely (a real regression tonight, caught only via live-boot
# verification after it looked identical to an unrelated earlier bug).
reject_grep_match -Eq '^KernelModulesInitrdInclude=re:' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*fs/erofs' "$ROOT_DIR/mkosi.conf"
# gpu/drm/virtio deliberately absent as of 2026-08-29 -- virtio-gpu now
# auto-detects post-switch-root like every other hypervisor's GPU driver
# instead of being special-cased pre-root. See mkosi.conf's own comment.
reject_grep_match -Eq '^KernelModulesInitrdInclude=.*gpu/drm/virtio' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*drivers/usb' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*drivers/scsi' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*drivers/ata' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*drivers/virtio' "$ROOT_DIR/mkosi.conf"
grep -Eq '^KernelModulesInitrdInclude=.*drivers/nvme' "$ROOT_DIR/mkosi.conf"
grep -Eq '^MODULES=\([^)]*erofs' "$ROOT_DIR/mkosi.extra/etc/mkinitcpio.conf"
grep -Eq '^KernelCommandLine=.*plymouth\.use-simpledrm=1' "$ROOT_DIR/mkosi.conf"
grep -q '^ExtraTrees=mkosi.initrd.include/mkosi.extra$' "$ROOT_DIR/mkosi.initrd.conf"

cmp -s "$ROOT_THEME/appmage.plymouth" "$INITRD_THEME/appmage.plymouth"
cmp -s "$ROOT_THEME/watermark.png" "$INITRD_THEME/watermark.png"
cmp -s "$ROOT_THEME/animation-0001.png" "$INITRD_THEME/animation-0001.png"
test "$(find "$ROOT_THEME" -maxdepth 1 -name 'animation-*.png' | wc -l)" -ge 30
test "$(find "$ROOT_THEME" -maxdepth 1 -name 'throbber-*.png' | wc -l)" -ge 24
diff -qr "$ROOT_THEME" "$INITRD_THEME" >/dev/null
grep -qx 'ModuleName=two-step' "$ROOT_THEME/appmage.plymouth"
grep -qx 'ImageDir=/usr/share/plymouth/themes/appmage' "$ROOT_THEME/appmage.plymouth"
test -s "$ROOT_THEME/watermark.png"
test -s "$ROOT_THEME/animation-0001.png"
test ! -e "$ROOT_THEME/appmage.script"
test ! -e "$INITRD_THEME/appmage.script"
# appmage-vm-graphics.conf (force-loaded virtio_gpu via systemd-modules-load)
# removed 2026-08-29 alongside the initrd change above -- virtio_gpu now
# relies on normal udev/modalias auto-load like vmwgfx/vboxvideo/hyperv_drm.
test ! -e "$ROOT_DIR/mkosi.extra/usr/lib/modules-load.d/appmage-vm-graphics.conf"
test ! -e "$ROOT_DIR/mkosi.extra/etc/systemd/system/greetd.service.d/plymouth-handoff.conf"
test ! -e "$ROOT_DIR/mkosi.extra/etc/systemd/system/plymouth-quit.service.d/retain-splash.conf"
reject_grep_match -q 'splash-time=0' "$ROOT_DIR/scripts/run-vm.sh"
# Boot splash handoff (2026-12-16, supersedes the 2026-08-19/08-29 design):
# the stock plymouth-quit(-wait) units end the splash at multi-user.target,
# blind to any compositor, and a preset `disable` never stopped them (the
# plymouth package links them statically into multi-user.target.wants).
# Session-side `plymouth quit --retain-splash` calls never worked either:
# plymouthd refuses non-root clients. Now: drop-ins condition the stock units
# off, greetd's PAM session deactivates Plymouth (root) before the compositor
# opens the display, and appmage-plymouth-handoff.service (root) quits it on
# the first painted login/desktop frame marker, with a deadline.
grep -qx 'disable plymouth-quit.service' "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system-preset/20-appmage-plymouth.preset"
grep -qx 'disable plymouth-quit-wait.service' "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system-preset/20-appmage-plymouth.preset"
for stock_unit in plymouth-quit plymouth-quit-wait; do
  grep -qx 'ConditionKernelCommandLine=appmage.plymouth-stock-quit' \
    "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/${stock_unit}.service.d/50-appmage-splash-handoff.conf"
done
grep -qx 'Wants=appmage-plymouth-handoff.service' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/greetd.service.d/appmage-plymouth-handoff.conf"
grep -qx 'ExecStart=/usr/lib/appmage/appmage-plymouth-handoff watch' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-plymouth-handoff.service"
grep -Eq '^session +optional +pam_exec\.so +quiet type=open_session /usr/lib/appmage/appmage-plymouth-handoff deactivate$' \
  "$ROOT_DIR/mkosi.extra/etc/pam.d/greetd"
test -x "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-plymouth-handoff"
# No unprivileged session entry point talks to plymouthd: it would be refused.
reject_grep_match -Eq 'plymouth +(quit|deactivate)' "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-live-session"
reject_grep_match -Eq 'plymouth +(quit|deactivate)' "$ROOT_DIR/mkosi.extra/usr/lib/appmage/start-login-shell"
reject_grep_match -Eq 'plymouth +(quit|deactivate)' "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-start-session"
reject_grep_match -Fq 'Command::new("plymouth")' "$ROOT_DIR/subsystems/web-runtime/shell/src/login.rs"
grep -Fq '"login-page-ready"' "$ROOT_DIR/subsystems/web-runtime/shell/src/login.rs"
grep -Fq 'greeter-first-paint-' "$ROOT_DIR/subsystems/web-runtime/shell/src/login.rs"
grep -Fq 'bootMark("desktop-first-paint")' \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/server/services/OSDesktopInitService.js"
reject_grep_match -Fq 'printf '"'"'\033[48;2;13;13;18m\033[H\033[2J\033[3J\033[?25l'"'"' > /dev/tty7' \
  "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-live-session"
grep -Fxq 'setterm -term linux -background black -foreground black -clear all > /dev/tty7 2>/dev/null || true' \
  "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-start-session"
test "$(grep -Fc '/dev/tty7' "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-start-session")" -eq 1

# Keep every session on GTK's current accelerated OpenGL renderer name.
grep -Fq 'GSK_RENDERER=gl' "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-live-session"
grep -Fq 'GSK_RENDERER=gl' "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-start-session"
grep -Fq 'GSK_RENDERER=gl' "$ROOT_DIR/mkosi.extra/usr/lib/appmage/start-login-shell"
reject_grep_match -Rqs 'GSK_RENDERER=ngl' \
  "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-live-session" \
  "$ROOT_DIR/mkosi.extra/usr/local/bin/appmage-start-session" \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/start-login-shell"

test ! -e "$ROOT_DIR/mkosi.extra/usr/share/pixmaps/archlinux-logo.png"
test ! -e "$ROOT_DIR/mkosi.extra/usr/share/plymouth/themes/spinner/watermark.png"
test ! -e "$INITRD_TREE/usr/share/pixmaps/archlinux-logo.png"
test ! -e "$INITRD_TREE/usr/share/plymouth/themes/spinner/watermark.png"

# logo.png has exactly one canonical source (repo root) and one required deployment
# copy (mkosi.extra, baked into the built OS image at /usr/share/appmage/logo.png).
# Every other consumer (installer, login screen, desktop loader, gateway server) reads
# that single deployed path at runtime — see GatewayServer.js's /public/logo.png
# handler — so no other copy should exist; a stray one is how the Plymouth watermark
# went stale in the first place.
cmp -s "$ROOT_DIR/logo.png" "$ROOT_DIR/mkosi.extra/usr/share/appmage/logo.png"
test ! -e "$ROOT_DIR/mkosi.extra/usr/share/plymouth/themes/appmage/logo.png"
test ! -e "$INITRD_TREE/usr/share/plymouth/themes/appmage/logo.png"
test ! -e "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/client/assets/logo.png"

echo "Plymouth AppMage theme sources and UKI initrd overlay are consistent."
