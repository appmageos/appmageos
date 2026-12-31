#!/usr/bin/env bash
# The part of headless.sh that runs in the shell builder.
#   $1  the source tree (read only)   $2  a scratch directory
set -u
tree="$1" work="$2"
export XDG_RUNTIME_DIR="$work/run" WAYFIRE_PLUGIN_PATH="$work/plugins"
mkdir -p "$work/plugins" "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
cp -r "$tree/subsystems/wayfire-remote" "$work/source" && rm -rf "$work/source/build"
meson setup "$work/build" "$work/source" >/dev/null && meson compile -C "$work/build" appmage-capture > "$work/build.log" 2>&1 \
  || { tail -30 "$work/build.log"; exit 1; }
cp "$work/build/libappmage-capture.so" "$work/plugins/"
g++ -std=c++17 -shared -fPIC -DWLR_USE_UNSTABLE -o "$work/plugins/libcapture-with-pointer.so" \
  "$tree/scripts/test/pointer-after-capture/capture-with-pointer.cpp" $(pkg-config --cflags wayfire) || exit 1
printf '[core]\nplugins = ipc appmage-capture capture-with-pointer\n\n[output:HEADLESS-1]\nmode = 1280x720@60000\n' > "$work/wf.ini"
WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_RENDERER=pixman wayfire -c "$work/wf.ini" > "$work/wayfire.log" 2>&1 &
pid=$!
for _ in $(seq 100); do grep -q "^pointer after" "$work/wayfire.log" && break; sleep 0.1; done
alive=no; kill -0 "$pid" 2>/dev/null && alive=yes
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; ended=$?
said="$(grep '^pointer ' "$work/wayfire.log")"
wanted=$'pointer before: hardware\npointer during: picture\npointer after: hardware'
if [ "$said" = "$wanted" ] && [ "$alive" = yes ] && [ "$ended" -lt 128 -o "$ended" = 143 ]; then
  echo "PASS the pointer is out of the picture after a capture that showed it"
else
  echo "FAIL (running: $alive, ended: $ended)"; echo "$said"; tail -20 "$work/wayfire.log"; exit 1
fi
