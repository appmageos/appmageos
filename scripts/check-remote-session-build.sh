#!/usr/bin/env bash
set -euo pipefail
# See check-boot-branding.sh for why this trap exists: bare assertions
# under set -e print nothing on failure, which has cost real debugging
# time more than once tracking down which check actually failed.
trap 'echo "check-remote-session-build.sh: FAILED at line $LINENO: ${BASH_COMMAND}" >&2' ERR

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/lib/check-assertions.sh"
readonly PRESET="$ROOT_DIR/mkosi.extra/usr/lib/systemd/system-preset/20-appmage-runtime.preset"

for unit in appmage-dbus-server.service appmage-installerd.service appmage-machine-agent.service; do
  grep -qx "enable $unit" "$PRESET"
done

for file in \
  mkosi.extra/usr/bin/appmage-remote-sessiond \
  mkosi.extra/usr/lib/appmage/appmage-remote-sessionctl \
  mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py \
  mkosi.extra/usr/lib/systemd/system/appmage-remote-session@.service \
  mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service \
  mkosi.extra/usr/lib/systemd/system/appmage-remote-input@.service \
  mkosi.extra/etc/pam.d/appmage-remote \
  mkosi.extra/usr/share/polkit-1/rules.d/30-appmage-remote-session.rules \
  subsystems/web-runtime/apps/machine-agent/appmage-machine-agent.service \
  subsystems/web-runtime/apps/machine-agent/main.js \
  subsystems/web-runtime/remote-sessiond/main.js \
  subsystems/web-runtime/remote-sessiond/media_worker.py \
  subsystems/web-runtime/remote-input/remote_input.c \
  subsystems/web-runtime/remote-capture/gst_appmage_pipewire_src.c \
  subsystems/wayfire-remote/src/appmage-remote.cpp \
  scripts/build-remote-capture-poc.sh; do
  test -f "$ROOT_DIR/$file"
done

for executable in \
  mkosi.extra/usr/bin/appmage-remote-sessiond \
  mkosi.extra/usr/lib/appmage/appmage-remote-sessionctl \
  mkosi.extra/usr/lib/appmage/appmage-remote-login-session.py; do
  test -x "$ROOT_DIR/$executable"
done

grep -q 'python-websockets' "$ROOT_DIR/mkosi.conf"
grep -q 'gst-plugin-pipewire' "$ROOT_DIR/mkosi.conf"
grep -q 'gst-plugins-bad' "$ROOT_DIR/mkosi.conf"
grep -q 'xdg-desktop-portal-wlr' "$ROOT_DIR/mkosi.conf"
grep -q 'raise ConnectionError("signaling connection closed unexpectedly")' \
  "$ROOT_DIR/subsystems/web-runtime/remote-sessiond/media_worker.py"
grep -q 'pipewiresrc name=videosrc' \
  "$ROOT_DIR/subsystems/web-runtime/remote-sessiond/media_worker.py"
reject_grep_match -Eq 'wf-recorder|capture\.fifo|capture_process|captureBackend' \
  "$ROOT_DIR/subsystems/web-runtime/remote-sessiond/media_worker.py"
grep -q 'libgstappmagepipewire.so' "$ROOT_DIR/scripts/install-user-session-server.sh"
grep -q 'libappmage-remote.so' "$ROOT_DIR/scripts/install-user-session-server.sh"
grep -q 'appmage-remote' "$ROOT_DIR/mkosi.extra/etc/skel/.config/wayfire.ini"
grep -q 'appmage-remote' "$ROOT_DIR/mkosi.extra/etc/greetd/wayfire-login.ini"
grep -q 'exec setpriv --reuid="$uid" --regid="$gid" --init-groups env' \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-remote-sessionctl"
grep -q 'signal(SIGPIPE, SIG_IGN)' \
  "$ROOT_DIR/subsystems/web-runtime/remote-input/remote_input.c"
grep -q '^RestartMode=direct$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-remote-input@.service"
grep -q '^Restart=always$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service"
# A session lives until it is closed: no start limit, growing restart delays up to 30 s (1f1d45e2).
grep -q '^StartLimitIntervalSec=0$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service"
grep -q '^RestartMaxDelaySec=30s$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service"
# A worker that hangs while closing is killed well before the portal gives up on the close (20 s).
grep -q '^TimeoutStopSec=5$' \
  "$ROOT_DIR/mkosi.extra/usr/lib/systemd/system/appmage-remote-media@.service"
! sed -n '/def create/,/def close/p' \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_sessions.py" \
  | grep -q 'restart_user_portals'
sed -n '/def reconnect/,/def resize/p' \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_sessions.py" \
  | grep -q 'appmage-remote-media@{sid}.service'
sed -n '/async reconnectSession/,/async handleSignal/p' \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/server/services/RemoteSessionService.js" \
  | grep -q 'await this.root.reconnect(Object.keys(request).length > 1 ? request : sessionId)'
grep -q '"reconnect-remote-session"' \
  "$ROOT_DIR/subsystems/web-runtime/apps/machine-agent/main.js"
grep -q "case 'reconnect-remote-session'" \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/server/services/AgentConnectionService.js"
sed -n '/def resize/,/def list/p' \
  "$ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage_dbus_server/remote_sessions.py" \
  | grep -q 'd.get("mode") != "virtual"'
! find "$ROOT_DIR/subsystems/web-runtime/remote-sessiond" -type f \
  \( -name '*.pyc' -o -path '*/__pycache__/*' \) -print -quit | grep -q .

echo "Remote session build assets, dependencies, and service presets are complete."
