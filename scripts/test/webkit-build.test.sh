#!/usr/bin/env bash
set -euo pipefail
plan=$(just build-webkit --estimate)
[[ $(grep -c "for attempt in 1 2 3" mkosi.custom-packages/webkitgtk-6.0/Dockerfile) == 2 ]]
grep -Fq "0002-webkit-rice-runloops.patch" mkosi.custom-packages/webkitgtk-6.0/recipe.sh
[[ $(grep -c -- "--disable-download-timeout" mkosi.custom-packages/webkitgtk-6.0/Dockerfile) == 3 ]]
[[ $plan == *2.54.5-1.4* && $plan == *ENABLE_WEB_RTC=ON* && $plan == *USE_GSTREAMER_WEBRTC=ON* && $plan == *ENABLE_MEDIA_STREAM=ON* ]]
# Every patch must be staged for the build and copied into the container; the build applies it from /opt.
staged=$(mktemp -d)
bash scripts/just/build-webkit.sh --stage-inputs "$staged"
for patch in mkosi.custom-packages/webkitgtk-6.0/patches/*.patch; do
  name=${patch##*/}
  cmp "$patch" "$staged/$name"
  grep -Eq "^COPY .* ?$name .*/opt/$" mkosi.custom-packages/webkitgtk-6.0/Dockerfile
done
if just build-webkit --unsupported >/dev/null 2>&1; then exit 1; fi
if [[ -n ${1:-} ]]; then
  tmp=$(mktemp -d)
  bash scripts/just/build-webkit.sh --prepare "$1" "$tmp/PKGBUILD"
  bash -n "$tmp/PKGBUILD"
  grep -Fq "0003-webkit-reload-expired.patch" "$tmp/PKGBUILD"
  grep -Fq "0006-webkit-turn-transport.patch" "$tmp/PKGBUILD"
  grep -Fq "0007-webkit-turn-pairs.patch" "$tmp/PKGBUILD"
  grep -Fq "0008-webkit-turn-policy.patch" "$tmp/PKGBUILD"
  grep -Fq "0009-webkit-turn-close.patch" "$tmp/PKGBUILD"
  grep -Fq "0010-webkit-turn-recv-component.patch" "$tmp/PKGBUILD"
  grep -Fq "0011-webkit-fullscreen-button.patch" "$tmp/PKGBUILD"
  grep -Fq "0012-webkit-styled-select.patch" "$tmp/PKGBUILD"
  grep -Fq "0014-webkit-localstorage-checkpoints.patch" "$tmp/PKGBUILD"
  grep -Fq "0015-webkit-msaa-canvas-only.patch" "$tmp/PKGBUILD"
  grep -Fq "0016-webkit-tile-height.patch" "$tmp/PKGBUILD"
  grep -Fq "0017-webkit-msaa-probe-purge.patch" "$tmp/PKGBUILD"
  grep -Fq "0018-webkit-hidden-page-memory.patch" "$tmp/PKGBUILD"
  grep -Fq "0019-webkit-portal-timeout.patch" "$tmp/PKGBUILD"
  grep -Fq "0020-webkit-mediastream-player.patch" "$tmp/PKGBUILD"
  grep -Fq "0021-webkit-portal-instance.patch" "$tmp/PKGBUILD"
  grep -Fq "0022-webkit-portal-error.patch" "$tmp/PKGBUILD"
  for flag in CFLAGS CXXFLAGS LDFLAGS; do
    grep -F "export $flag=" "$tmp/PKGBUILD" | grep -Fq -- "-flto=thin"
  done
  grep -q 'pkgrel=1.4$' "$tmp/PKGBUILD"
  grep -q 'ENABLE_WEB_RTC=ON' "$tmp/PKGBUILD"
  grep -q "USE_LIBRICE=ON" "$tmp/PKGBUILD"
  grep -Fq "appmage-librice=0.4.3-3" "$tmp/PKGBUILD"
  # The pinned package snapshot has no plain librice: the dependency must be ours alone.
  if grep -Eq "^ +librice$" "$tmp/PKGBUILD"; then exit 1; fi
  grep -Fq "0001-webkit-rice-sockets.patch" "$tmp/PKGBUILD"
  if bash scripts/just/build-webkit.sh --prepare /dev/null "$tmp/bad"; then exit 1; fi
fi
[[ $plan == *'16 vCPU'* && $plan == *'USD 2.60'* ]]
! grep -Fq 'options=(!lto)' mkosi.custom-packages/webkitgtk-6.0/recipe.sh || exit 1
node scripts/with-test-home.mjs python3 scripts/test/webkit-campaign.test.py
