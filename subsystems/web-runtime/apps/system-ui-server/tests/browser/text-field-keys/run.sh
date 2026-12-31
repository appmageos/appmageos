#!/usr/bin/env bash
# Text editing keys in WebKit with real key presses and mouse clicks: the Browser's address bar, a text box in Office,
# a text box beside app hotkeys, the lock screen's password and a menu's search. One line per field; exit code 1 on a failure.
# Needs no root and no container image of its own: WebKit and the libraries it needs go to a folder that is kept.
# Usage: run.sh [--root <another checkout>]    (shows what older code did)
# WEBKIT_TEST_CACHE sets the folder; the default is .runtime/test-webkit in this checkout. Debian or Ubuntu, x86_64.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../../../../.." && pwd)"
cache="${WEBKIT_TEST_CACHE:-$repo/.runtime/test-webkit}"
export PLAYWRIGHT_BROWSERS_PATH="$cache/browsers" PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1
mkdir -p "$cache"; cd "$cache"
if [ ! -e ready ]; then
  npm init -y >/dev/null; npm i --silent playwright-core@1.59.1 >/dev/null
  node node_modules/playwright-core/cli.js install webkit >/dev/null 2>&1
  mkdir -p apt/lists/partial apt/cache/archives/partial debs root
  apt=(apt-get -o "Dir::State::lists=$cache/apt/lists" -o "Dir::Cache=$cache/apt/cache" -o Debug::NoLocking=1)
  "${apt[@]}" -qq update || true # an unsigned source of somebody else's; a missing library shows below
  release="$(. /etc/os-release && echo "$ID$VERSION_ID")-x64"
  want="$(node -e 'const { deps } = require(process.argv[1]); console.log([...deps[process.argv[2]].webkit, ...deps[process.argv[2]].tools].join(" "))' "$cache/node_modules/playwright-core/lib/server/registry/nativeDeps.js" "$release")"
  # shellcheck disable=SC2086
  "${apt[@]}" -y --print-uris --no-install-recommends install $want 2>/dev/null | grep "^'" | cut -d"'" -f2 > uris
  (cd debs && xargs -r -P4 -n8 curl -sfL --remote-name-all < ../uris)
  for deb in debs/*.deb; do dpkg -x "$deb" root; done
  rm -rf debs apt; touch ready
fi
# WebKit's own launcher sets the library path to its folder, so the libraries are linked into it.
own="$(echo "$PLAYWRIGHT_BROWSERS_PATH"/webkit-*/minibrowser-wpe)/sys/lib"; mkdir -p "$own"
for file in "$cache"/root/usr/lib/x86_64-linux-gnu/{,pulseaudio/}*.so* "$cache"/root/lib/x86_64-linux-gnu/*.so*; do
  [ ! -e "$file" ] || [ -e "$own/${file##*/}" ] || ln -s "$file" "$own/"
done
export XDG_DATA_DIRS="$cache/root/usr/share:/usr/local/share:/usr/share"
export LIBGL_ALWAYS_SOFTWARE=1
# What this computer has installed was not downloaded; its own is used then.
[ ! -d "$cache/root/usr/share/glvnd/egl_vendor.d" ] || export __EGL_VENDOR_LIBRARY_DIRS="$cache/root/usr/share/glvnd/egl_vendor.d"
[ ! -d "$cache/root/usr/lib/x86_64-linux-gnu/dri" ] || export LIBGL_DRIVERS_PATH="$cache/root/usr/lib/x86_64-linux-gnu/dri"
# One font family: without a real one the text has no height and a click cannot hit it.
cat > "$cache/fonts.conf" <<XML
<?xml version="1.0"?><fontconfig><dir>$cache/root/usr/share/fonts/truetype/liberation</dir><dir>/usr/share/fonts/truetype/liberation</dir><cachedir>$cache/fontcache</cachedir>
<match><edit name="family" mode="prepend" binding="strong"><string>Liberation Mono</string></edit></match></fontconfig>
XML
export FONTCONFIG_FILE="$cache/fonts.conf"
# WEBKIT_CHECK: another check to run in the same WebKit (../edit-menu, ../text-direction).
PLAYWRIGHT_CORE="$cache/node_modules/playwright-core/index.mjs" exec node "${WEBKIT_CHECK:-$here/check.mjs}" "$@"
