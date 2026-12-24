#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin_dir="$root_dir/subsystems/web-runtime/spice-viewer/bin"
mkdir -p "$bin_dir"

src_file="subsystems/web-runtime/spice-viewer/appmage-spice-viewer.c"
sysroot_dir="subsystems/web-runtime/spice-viewer/sysroot"

# Compile inside appmage-shell-builder container; scripts/native-build.sh is in it already.
in_builder=(docker run --rm --user "$(id -u):$(id -g)" -v "$root_dir:/workspace" -w /workspace appmage-shell-builder)
[[ -z "${APPMAGE_IN_BUILDER:-}" ]] || { in_builder=(); cd "$root_dir"; }
"${in_builder[@]}" gcc -O2 -Wall -Wextra -Wno-format-truncation \
    "$src_file" \
    -o "subsystems/web-runtime/spice-viewer/bin/appmage-spice-viewer" \
    -I"./$sysroot_dir/usr/include/spice-client-gtk-3.0" \
    -I"./$sysroot_dir/usr/include/spice-client-glib-2.0" \
    -I"./$sysroot_dir/usr/include/spice-1" \
    $("${in_builder[@]}" pkg-config --cflags --libs gtk+-3.0 gio-2.0 gio-unix-2.0) \
    -L"./$sysroot_dir/usr/lib" \
    -lspice-client-gtk-3.0 \
    -lspice-client-glib-2.0 \
    -Wl,--allow-shlib-undefined

chmod +x "$bin_dir/appmage-spice-viewer"
printf '%s\n' "$bin_dir/appmage-spice-viewer"
