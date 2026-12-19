#!/usr/bin/env bash
# Builds a dev-VM QEMU: the host's own Ubuntu QEMU (same source version as the
# installed qemu-system-x86, so it uses the host's libraries and /usr/share/qemu
# data), plus the patches in tools/custom-builds/qemu/patches/, x86_64 target only, inside an
# ubuntu:<host release> container. No sudo; the system QEMU is not touched.
#
# Output: .runtime/qemu-dev/bin/qemu-system-x86_64 (scripts/run-vm.sh prefers it).
# Idempotent: skips the build when the host version and patch set are unchanged.
#
# Why: QEMU shows a guest hardware cursor upside down with virtio-gpu-gl (QEMU
# issue #2315); the fix is only on qemu-devel so far. See
# project/docs/architecture/specs/capture-backend.md (Cursor).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT="$ROOT/.runtime/qemu-dev"
PATCHES="$ROOT/tools/custom-builds/qemu/patches"

QEMU_VERSION=$(dpkg-query -W -f='${Version}' qemu-system-x86 2>/dev/null || true)
[ -n "$QEMU_VERSION" ] || { echo "qemu-system-x86 is not installed on this host" >&2; exit 1; }
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = ubuntu ] || { echo "build-dev-qemu: only Ubuntu hosts are supported (found ${ID:-unknown})" >&2; exit 1; }

want="$QEMU_VERSION $(cat "$PATCHES"/*.patch | sha256sum | cut -c1-16)"
if [ -x "$OUT/bin/qemu-system-x86_64" ] && [ "$(cat "$OUT/.stamp" 2>/dev/null)" = "$want" ]; then
  echo "dev QEMU is current ($want)"
  exit 0
fi

mkdir -p "$OUT"
echo "Building QEMU $QEMU_VERSION with $(ls "$PATCHES"/*.patch | wc -l) patch(es) in ubuntu:$VERSION_ID ..."
docker run --rm \
  -v "$PATCHES:/patches:ro" -v "$OUT:/out" \
  -e QEMU_VERSION="$QEMU_VERSION" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "ubuntu:$VERSION_ID" bash -euo pipefail -c '
    export DEBIAN_FRONTEND=noninteractive
    sed -i "s/^Types: deb$/Types: deb deb-src/" /etc/apt/sources.list.d/ubuntu.sources
    apt-get update -qq
    apt-get build-dep -y -qq qemu >/dev/null
    apt-get install -y -qq dpkg-dev >/dev/null
    cd /tmp && apt-get source -qq "qemu=$QEMU_VERSION" >/dev/null
    cd /tmp/qemu-*/
    for p in /patches/*.patch; do echo "applying $(basename "$p")"; patch -p1 --forward < "$p"; done
    ./configure --prefix=/usr --target-list=x86_64-softmmu --enable-kvm --enable-spice \
      --enable-opengl --enable-virglrenderer --enable-gtk --enable-pa --enable-slirp \
      --enable-virtfs --enable-libusb --disable-docs --disable-werror --disable-modules --disable-install-blobs --firmwarepath=/usr/share/qemu:/usr/share/seabios:/usr/lib/ipxe/qemu --disable-xen --disable-rbd --disable-glusterfs --disable-libiscsi --disable-libnfs --disable-libpmem --disable-libdaxctl --disable-brlapi --disable-u2f --disable-smartcard \
      > /tmp/configure.log 2>&1 || { tail -40 /tmp/configure.log; exit 1; }
    make -j"$(nproc)" qemu-system-x86_64 > /tmp/make.log 2>&1 || { tail -60 /tmp/make.log; exit 1; }
    install -D -m0755 build/qemu-system-x86_64 /out/bin/qemu-system-x86_64
    chown -R "$HOST_UID:$HOST_GID" /out
  '
missing=$(ldd "$OUT/bin/qemu-system-x86_64" | grep "not found" || true)
[ -z "$missing" ] || { echo "missing host libraries:"; echo "$missing"; exit 1; }
"$OUT/bin/qemu-system-x86_64" --version | head -1
echo "$want" > "$OUT/.stamp"
echo "dev QEMU ready: $OUT/bin/qemu-system-x86_64"
