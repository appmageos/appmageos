#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build_dir="$root_dir/.runtime/build/remote-capture-poc"
plugin_build="$build_dir/wayfire-plugin"
mkdir -p "$build_dir"

cc -O2 -Wall -Wextra -Werror \
  "$root_dir/tests/remote-capture/pipewire-capture-probe.c" \
  -o "$build_dir/pipewire-capture-probe" \
  $(pkg-config --cflags --libs libpipewire-0.3)

cc -O2 -fPIC -shared -Wall -Wextra -Werror \
  "$root_dir/subsystems/web-runtime/remote-capture/gst_appmage_pipewire_src.c" \
  -o "$build_dir/libgstappmagepipewire.so" \
  $(pkg-config --cflags --libs \
    gstreamer-1.0 gstreamer-base-1.0 gstreamer-video-1.0 libpipewire-0.3)

# meson's own --wipe reuses the existing build directory and tries to
# chmod/overwrite individual files in place -- if any of them are owned by
# a different user (confirmed live 2026-08-19: root-owned, from some other
# process touching this same .runtime-mounted path as root at some point),
# that fails with a raw PermissionError and takes down the whole build.
# Removing the directory ourselves first means meson always starts from a
# path it fully owns, regardless of what touched it last.
rm -rf "$plugin_build"
meson setup "$plugin_build" "$root_dir/subsystems/wayfire-remote"
meson compile -C "$plugin_build"
cp "$plugin_build/libappmage-remote.so" "$build_dir/libappmage-remote.so"
cp "$plugin_build/libappmage-capture.so" "$build_dir/libappmage-capture.so"
cp "$plugin_build/libappmage-a11y.so" "$build_dir/libappmage-a11y.so"

printf '%s\n' \
  "$build_dir/pipewire-capture-probe" \
  "$build_dir/libgstappmagepipewire.so" \
  "$build_dir/libappmage-remote.so" \
  "$build_dir/libappmage-capture.so" \
  "$build_dir/libappmage-a11y.so"
