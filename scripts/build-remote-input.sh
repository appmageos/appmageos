#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output="${1:-$root/.runtime/build/appmage-remote-inputd}"
source="$root/subsystems/web-runtime/remote-input"
generated="$(mktemp -d -t appmage-remote-input.XXXXXX)"
trap 'rm -rf -- "$generated"' EXIT

mkdir -p "$(dirname "$output")"
for protocol in virtual-keyboard-unstable-v1 wlr-virtual-pointer-unstable-v1; do
  wayland-scanner client-header \
    "$source/protocols/$protocol.xml" "$generated/$protocol-client-protocol.h"
  wayland-scanner private-code \
    "$source/protocols/$protocol.xml" "$generated/$protocol-protocol.c"
done

cc -O2 -Wall -Wextra -Werror -I"$generated" \
  "$source/remote_input.c" "$generated"/*-protocol.c \
  -o "$output" $(pkg-config --cflags --libs wayland-client xkbcommon json-c libevdev)
