#!/usr/bin/env bash
set -euo pipefail
source PKGBUILD
export CCACHE_DIR=/build/.ccache CCACHE_MAXSIZE=24G
export CMAKE_C_COMPILER_LAUNCHER=ccache CMAKE_CXX_COMPILER_LAUNCHER=ccache
gpg --keyserver hkps://keyserver.ubuntu.com --recv-keys "${validpgpkeys[@]}"
current_key() {
  gpg --with-colons --list-keys "$1" |
    awk -F: -v now="$(date +%s)" '$1=="pub" && $2 !~ /^[erdi]$/ && (!$7 || $7 > now) {ok=1} END {exit !ok}'
}
for key in "${validpgpkeys[@]}"; do
  if ! current_key "$key"; then
    echo "WARNING: expired or invalid release key $key, checking renewal" >&2
    curl -fsSL "https://keys.openpgp.org/vks/v1/by-fingerprint/$key" |
      gpg --import-options merge-only --import
    current_key "$key"
  fi
done
makepkg --verifysource
if [[ ${1:-} == --verify-only ]]; then exit 0; fi
args=(--force --noconfirm)

# One warm tree per WebKit version: a build folder can only continue with its own source.
tree=candidate-$pkgver
mkdir -p "$tree"
cp PKGBUILD "$tree/"
export SRCDEST=/build PKGDEST=/build
cd "$tree"
LC_ALL=C pacman -Q | LC_ALL=C sort > .packages-current
if [[ -f src/build/CMakeCache.txt && -d src/webkitgtk-$pkgver ]]; then
  python3 - <<'PCH_CHECK'
from pathlib import Path
import logging
import shlex

old = Path(".packages-built")
changed = not old.is_file() or old.read_bytes() != Path(".packages-current").read_bytes()
tree = Path("src/build")
headers = list(tree.rglob("cmake_pch*.pch"))
stale = set()
incomplete = False
for pch in headers:
    dep = Path(str(pch) + ".d")
    if not dep.is_file():
        dep = pch.with_suffix(".d")
    system = []
    if dep.is_file():
        contents = dep.read_text().replace(chr(92) + "\n", " ")
        inputs = shlex.split(contents.partition(":")[2].split("\n")[0])
        system = [Path(name) for name in inputs if name.startswith(("/usr/", "/opt/", "/lib/", "/include/"))]
    if not system:
        incomplete = True
    elif any(not item.is_file() or item.stat().st_mtime_ns > pch.stat().st_mtime_ns for item in system):
        stale.add(pch)
# Ninja normally consumes depfiles. Never trust an unknown package baseline.
if changed and incomplete:
    stale.update(headers)
logging.basicConfig(level=logging.INFO)
logging.info("Warm PCH invalidation: packages changed=%s incomplete=%s removed=%d/%d",
             changed, incomplete, len(stale), len(headers))
for pch in stale:
    pch.unlink()
PCH_CHECK
fi
# The patched files as the last build compiled them, for apply_socket_fix().
rm -rf .compiled && mkdir .compiled
if [[ -d src/webkitgtk-$pkgver ]]; then
  (cd src && find "webkitgtk-$pkgver/Source" -type f -newer "/build/webkitgtk-$pkgver.tar.xz" -exec cp -p --parents -t ../.compiled {} +)
fi
# Always unpack the verified source over the warm tree: a restored cache can
# hold an incomplete source directory. Unchanged files keep their archive
# mtimes, so ninja rebuilds only what the patches touch.
makepkg "${args[@]}"
for flag in C_FLAGS CXX_FLAGS SHARED_LINKER_FLAGS EXE_LINKER_FLAGS; do
  grep -E "^CMAKE_${flag}:STRING=.*-flto=thin" src/build/CMakeCache.txt
done
grep -Fq -- "-flto=thin" src/build/build.ninja
for option in ENABLE_WEB_RTC ENABLE_MEDIA_STREAM USE_GSTREAMER_WEBRTC ENABLE_JIT ENABLE_DFG_JIT ENABLE_FTL_JIT ENABLE_WEBASSEMBLY ENABLE_WEBASSEMBLY_BBQJIT ENABLE_WEBASSEMBLY_OMGJIT USE_SKIA; do
  grep -Eq "^${option}:[^=]+=ON$" src/build/CMakeCache.txt
done
grep -Eq "^USE_LIBRICE:[^=]+=ON$" src/build/CMakeCache.txt
cp src/build/CMakeCache.txt ..
cd ..
cp /opt/appmage-librice-0.4.3-3-x86_64.pkg.tar.zst .
cp /opt/libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst .
sha256sum libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst appmage-librice-0.4.3-3-x86_64.pkg.tar.zst webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst CMakeCache.txt PKGBUILD > SHA256SUMS
ccache --show-stats
mv "$tree/.packages-current" "$tree/.packages-built"
