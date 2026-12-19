#!/usr/bin/env bash
set -euo pipefail

workspace_dir="${APPMAGE_SOURCE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
output_dir="$workspace_dir/.runtime/build/voip"
mkdir -p "$output_dir"

docker run --rm --user root \
  -e "APPMAGE_HOST_UID=$(id -u)" -e "APPMAGE_HOST_GID=$(id -g)" \
  -v "$workspace_dir:/workspace" \
  -v "$output_dir:/output" \
  -w /workspace \
  appmage-shell-builder \
  sh -lc 'mkdir -p /tmp/pacman-no-hooks && (pacman -Sy --noconfirm --needed --hookdir /tmp/pacman-no-hooks baresip || pkg-config --exists libbaresip libre) && cc -std=c11 -O2 -fPIC -Wall -Wextra -Werror $(pkg-config --cflags libbaresip libre) -shared subsystems/web-runtime/voip-module/appmage_voip.c -o /output/appmage_voip.so $(pkg-config --libs libbaresip libre) && chown "$APPMAGE_HOST_UID:$APPMAGE_HOST_GID" /output/appmage_voip.so'
