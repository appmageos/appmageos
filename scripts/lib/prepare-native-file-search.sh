#!/usr/bin/env bash
# Development materialization of precisely the same pinned distribution tools.
# Never installs packages on the host/guest or updates the guest package DB.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
output="$root_dir/.runtime/native-file-search"
"$root_dir/scripts/ensure-shell-builder.sh"
mkdir -p "$output"
docker run --rm -i -v "$output:/out" appmage-shell-builder bash -se -o pipefail <<'NATIVE_SEARCH'
  mkdir -p /out/packages
  pacman -Sw --noconfirm --cachedir /out/packages fd ripgrep
  pacman -Sp --print-format "%n %v %f" fd ripgrep > /out/plan.txt
  for tool in fd ripgrep; do
    metadata=$(awk -v name="$tool" '$1 == name { print $2 " " $3 }' /out/plan.txt)
    test -n "$metadata"
    read -r version archive <<< "$metadata"
    binary="$tool"
    if [[ "$tool" == ripgrep ]]; then binary=rg; fi
    bsdtar -xOf "/out/packages/$archive" "usr/bin/$binary" > "/out/$binary"
    chmod 755 "/out/$binary"
    printf "%s %s %s\n" "$tool" "$version" "$archive"
  done
  # fd's pinned distribution build uses jemalloc. Keep this missing allocator
  # private to the search subprocess, never replace a guest system library.
  allocator=$(awk '$1 == "jemalloc" { print $3 }' /out/plan.txt)
  test -n "$allocator"
  bsdtar -xOf "/out/packages/$allocator" usr/lib/libjemalloc.so.2 > /out/libjemalloc.so.2
  chmod 644 /out/libjemalloc.so.2
  sha256sum /out/fd /out/rg /out/libjemalloc.so.2
NATIVE_SEARCH
