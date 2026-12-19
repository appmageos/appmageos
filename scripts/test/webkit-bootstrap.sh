#!/usr/bin/env bash
# Exercise the actual guest unpack stream in a disposable container. The host
# passes the resulting context to Docker without mounting its control socket.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
engine=(docker)
build_flags=()
run_flags=()
if [[ -n ${WEBKIT_PODMAN_ROOT:-} ]]; then
  [[ -d $WEBKIT_PODMAN_ROOT && -O $WEBKIT_PODMAN_ROOT ]]
  engine=(podman --root "$WEBKIT_PODMAN_ROOT/store" --runroot "$WEBKIT_PODMAN_ROOT/run" --storage-driver=overlay)
  build_flags=(--layers --network=slirp4netns)
  run_flags=(--network=slirp4netns)
  export TMPDIR=$WEBKIT_PODMAN_ROOT
elif [[ ${WEBKIT_LOCAL_THROTTLE:-0} == 1 ]]; then
  # Local scheduling only, including when called by the Spot controller.
  build_flags=(--resource cpu-quota=35000)
  run_flags=(--cpu-quota=35000)
fi
image=$(awk 'NR==1{print $2}' mkosi.custom-packages/webkitgtk-6.0/Dockerfile)
python3 - <<'PY' | "${engine[@]}" run --rm --network none -i "$image" bash -se >"$work/context.tar"
import hashlib
from pathlib import Path
import runpy
import sys
recipe, expected = runpy.run_path('scripts/just/webkit-campaign.py')['recipe']()
guest = Path('scripts/just/webkit-guest.sh').read_text()
setup = guest[guest.index('mkdir -p /var/tmp/recipe'):guest.index('# Same digest')]
sys.stdout.write(f"set -euo pipefail\numask 077\nrecipe={recipe}\n{setup}\n")
sys.stdout.write(f"echo '{hashlib.sha256(expected).hexdigest()}  PKGBUILD' | sha256sum -c - >&2\n")
sys.stdout.write("tar -cf - 00[0-9][0-9]-*.patch librice.PKGBUILD libsoup3.PKGBUILD PKGBUILD Dockerfile webkit-container.sh\n")
PY
mkdir "$work/context"
tar -xf "$work/context.tar" -C "$work/context"
# The controller uses umask 077. Restore the same public recipe modes as the guest.
chmod 0644 "$work/context"/{00[0-9][0-9]-*.patch,Dockerfile,PKGBUILD,librice.PKGBUILD,libsoup3.PKGBUILD,webkit-container.sh}
"${engine[@]}" build "${build_flags[@]}" --target dependencies --iidfile "$work/id" "$work/context"
# Mirror the persistent mount's owner and permissions, validate source signature
# and both upstream checksums, then exit before makepkg compiles anything.
"${engine[@]}" run "${run_flags[@]}" --rm -i --user root "$(cat "$work/id")" bash -se <<'CHECK'
set -euo pipefail
umask 077
chmod 755 /mnt
install -d -m 0755 /mnt/webkit
mkdir -p /mnt/webkit/build
cp /build/PKGBUILD /mnt/webkit/build/
chown 1000:1000 /mnt/webkit/build /mnt/webkit/build/PKGBUILD
cd /mnt/webkit/build
runuser -u builder -- bash /usr/local/bin/webkit-container.sh --verify-only
runuser -u builder -- bash -se <<'CONFIGURE'
set -eo pipefail
makepkg --nobuild --noconfirm
for kind in udp tcp; do
  grep -F "void rice_${kind}_socket_unref(" /usr/include/rice/rice-io.h
  nm -D /usr/lib/librice-io.so | grep -E " T rice_${kind}_socket_unref$"
done
source /etc/makepkg.conf
grep -Fxq "  cmake --build build" PKGBUILD
source <(sed "/^  cmake --build build$/d" PKGBUILD)
cd src
apply_socket_fix
for api in rice_turn_config_get_client_transport rice_turn_config_get_addr rice_address_get_family; do
  grep -F "$api(" /usr/include/rice/rice-proto.h
  nm -D /usr/lib/librice-proto.so | grep -E " T $api$"
done
build
test -s build/build.ninja
for flag in C_FLAGS CXX_FLAGS SHARED_LINKER_FLAGS EXE_LINKER_FLAGS; do
  grep -E "^CMAKE_${flag}:STRING=.*-flto=thin" build/CMakeCache.txt
done
grep -Fq -- "-flto=thin" build/build.ninja
for option in ENABLE_WEB_RTC ENABLE_MEDIA_STREAM USE_GSTREAMER_WEBRTC ENABLE_JIT ENABLE_DFG_JIT ENABLE_FTL_JIT ENABLE_WEBASSEMBLY ENABLE_WEBASSEMBLY_BBQJIT ENABLE_WEBASSEMBLY_OMGJIT USE_SKIA; do
  grep -E "^${option}:[^=]+=ON$" build/CMakeCache.txt
done
grep -E "^USE_LIBRICE:[^=]+=ON$" build/CMakeCache.txt
grep -Fx "Rice_PROTO_LIBRARY:FILEPATH=/usr/lib/librice-proto.so" build/CMakeCache.txt
grep -Fx "Rice_IO_LIBRARY:FILEPATH=/usr/lib/librice-io.so" build/CMakeCache.txt
CONFIGURE
CHECK
