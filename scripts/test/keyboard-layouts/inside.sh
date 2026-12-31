#!/usr/bin/env bash
# Run by headless.sh inside the builder: builds the plugin and the keyboard, then check.py.
set -euo pipefail
work="$(mktemp -d)"
export HOME="$work" PYTHONDONTWRITEBYTECODE=1 WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1
if ! { meson setup "$work/build" /workspace/subsystems/wayfire-remote && meson compile -C "$work/build" -j 2; } >"$work/build.log" 2>&1; then
  tail -60 "$work/build.log"; exit 1
fi
protocol=/workspace/subsystems/web-runtime/remote-input/protocols/virtual-keyboard-unstable-v1.xml
wayland-scanner client-header "$protocol" "$work/virtual-keyboard-unstable-v1-client-protocol.h"
wayland-scanner private-code "$protocol" "$work/protocol.c"
# shellcheck disable=SC2046
c++ -std=c++20 -O1 -shared -fPIC -Wall -DWLR_USE_UNSTABLE /workspace/scripts/test/keyboard-layouts/test-keyboards.cpp -o "$work/build/libtest-keyboards.so" $(pkg-config --cflags wayfire wlroots-0.20 xkbcommon)
# shellcheck disable=SC2046
cc -O1 -Wall -Wextra -Werror -I"$work" /workspace/scripts/test/keyboard-layouts/keyboard.c "$work/protocol.c" -o "$work/keyboard" $(pkg-config --cflags --libs wayland-client xkbcommon)
WAYFIRE_PLUGIN_PATH="$work/build" KEYBOARD="$work/keyboard" python3 -u /workspace/scripts/test/keyboard-layouts/check.py
