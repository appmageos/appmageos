#!/usr/bin/env bash
# The part of headless.sh that runs in the shell builder: builds appmage-remote-inputd, our
# Wayfire plugin and a window that prints its pointer events, starts a headless Wayfire and runs check.py.
#   $1  the source tree (read only)   $2  a scratch directory
set -u
tree="$1" work="$2"
"$tree/scripts/build-remote-input.sh" "$work/appmage-remote-inputd" >/dev/null || exit 1
mkdir -p "$work/probe" && cd "$work/probe" || exit 1
for xml in /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml \
  /usr/share/wayland-protocols/unstable/pointer-gestures/pointer-gestures-unstable-v1.xml; do
  name="$(basename "$xml" .xml)"
  wayland-scanner client-header "$xml" "$name-client-protocol.h"
  wayland-scanner private-code "$xml" "$name-protocol.c"
done
cc -O2 -Wall -I. -o "$work/touch-probe" "$tree/scripts/test/touchpad/touch-probe.c" ./*-protocol.c \
  $(pkg-config --cflags --libs wayland-client) || exit 1
cp -r "$tree/subsystems/wayfire-remote" "$work/plugin-src" && rm -rf "$work/plugin-src/build"
meson setup "$work/plugin" "$work/plugin-src" >/dev/null && meson compile -C "$work/plugin" appmage-remote >/dev/null || exit 1
mkdir -p /tmp/xdg/plugins && cp "$work/plugin/libappmage-remote.so" /tmp/xdg/plugins/
export WAYFIRE_PLUGIN_PATH=/tmp/xdg/plugins
cat > "$work/wf.ini" <<'INI'
[core]
plugins = ipc ipc-rules vswitch vswipe command appmage-remote
vwidth = 3
vheight = 1

[vswipe]
fingers = 3
enable_horizontal = true
enable_vertical = false

[command]
binding_overview = swipe up 3 | swipe up 4
command_overview = echo up >> /tmp/xdg/overview

[output:HEADLESS-1]
mode = 1280x720@60000
INI
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_RENDERER=pixman
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
wayfire -c "$work/wf.ini" > "$XDG_RUNTIME_DIR/wayfire.log" 2>&1 &
pid=$!
for _ in $(seq 50); do ls "$XDG_RUNTIME_DIR"/wayland-* >/dev/null 2>&1 && break; sleep 0.1; done
WAYLAND_DISPLAY="$(basename "$(ls "$XDG_RUNTIME_DIR"/wayland-* | grep -v lock | head -1)")"
export WAYLAND_DISPLAY INPUTD="$work/appmage-remote-inputd" PROBE="$work/touch-probe"
python3 "$tree/scripts/test/touchpad/check.py"
status=$?
if kill -0 "$pid" 2>/dev/null; then echo "PASS compositor still running"; else echo "FAIL compositor died"; tail -20 "$XDG_RUNTIME_DIR/wayfire.log"; status=1; fi
kill "$pid" 2>/dev/null || true
exit $status
