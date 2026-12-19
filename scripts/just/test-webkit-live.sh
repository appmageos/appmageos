#!/usr/bin/env bash
set -euo pipefail
instance=$1 uid=$2 variant=$3
[[ $uid =~ ^[1-9][0-9]*$ && $variant =~ ^[a-z0-9-]+$ ]]
kit=${WEBKIT_BENCH_KIT:-}
engine=${WEBKIT_BENCH_ENGINE:-candidate}
[[ $engine == candidate || ( -n $kit && ( $engine == stock || $engine == chrome ) ) ]] || exit 2
# The hardware instances reserved for WebKit measurements: APPMAGE_WEBKIT_TEST_INSTANCES (space-separated),
# else the git-ignored .runtime/webkit-test-instances.txt (one per line). The first one holds the comparison kits.
webkit_instances=(${APPMAGE_WEBKIT_TEST_INSTANCES:-$(sed 's/#.*//' .runtime/webkit-test-instances.txt 2>/dev/null || true)})
target=${webkit_instances[0]:-}
[[ $target =~ ^[a-z0-9-]+$ ]] || exit 2
if [[ -n $kit ]]; then
  [[ $instance == "$target" && $uid == 1000 && $kit =~ ^/var/${target}-webkit\.[a-zA-Z0-9]{8}$ ]] || exit 2
  [[ $variant =~ ^bench-(speedometer|jetstream|motionmark)$ ]] || exit 2
fi
coord=()
if [[ $variant == ice-edge ]]; then
  [[ " ${webkit_instances[*]} " == *" $instance "* && $uid == 1000 ]]
  common=$(git rev-parse --path-format=absolute --git-common-dir)
  coord=(-f "${common%/.git}/Justfile")
fi
just "${coord[@]}" handoff instance "$instance" | jq -e --arg o "${WEBKIT_TEST_OWNER:-codex}" '.owner==$o and .status=="reserved" and .operation=="test" and .requestId=="WEBKIT-WEBRTC"' >/dev/null
if [[ -n $kit ]]; then
  folder=$kit/$engine/usr/lib
  extra=""
  if [[ $engine == chrome ]]; then
    chrome=${WEBKIT_BENCH_CHROME:?provide the frozen parity binary}
    [[ $chrome =~ ^/tmp/${target}-parity\.[a-zA-Z0-9]{8}/official/opt/google/chrome/chrome$ ]] || exit 2
    options="-E WEBKIT_BENCH_CHROME=$chrome"
    extra="$(cd scripts/test && sha256sum webkit-parity.py)
092687bd554ab5982cee5f63fb2c3b447463591401fa182a7e31b4a130013c99  $chrome"
  else
    options="-p BindReadOnlyPaths=$folder/libwebkitgtk-6.0.so.4.19.6:/usr/lib/libwebkitgtk-6.0.so.4.19.6 -p BindReadOnlyPaths=$folder/libjavascriptcoregtk-6.0.so.1.8.10:/usr/lib/libjavascriptcoregtk-6.0.so.1.8.10 -p BindReadOnlyPaths=$folder/webkitgtk-6.0:/usr/lib/webkitgtk-6.0"
    if [[ $engine == candidate ]]; then
      options+=" -p BindReadOnlyPaths=$folder/libsoup-3.0.so.0.8.1:/usr/lib/libsoup-3.0.so.0.8.1 -E APPMAGE_SOUP_H2_REUSE=1 -E APPMAGE_H2_LOW_PRIORITY=4"
    fi
  fi
  name=${variant#bench-}
  if [[ $engine != candidate ]]; then variant=$engine-$variant; fi
  read -r suite digest < <(python3 -c 'import runpy,sys; s=runpy.run_path("scripts/test/webkit-bench.py")["SUITES"][sys.argv[1]]; print(s[0],s[2])' "$name")
  runner=$(sha256sum scripts/test/webkit-bench.py | cut -d' ' -f1)
  just run --instance "$instance" -- "set -eu
    cd '$kit'
    test \"\$(pwd -P)\" = '$kit'
    test \"\$(stat -c %u:%a .)\" = 0:711
    test \"\$(loginctl show-session \"\$(loginctl show-seat seat0 -p ActiveSession --value)\" -p User --value)\" = 1000
    display=\$(ls /run/user/1000 | grep -E '^wayland-[0-9]+$')
    test \"\$(echo \"\$display\" | wc -l)\" = 1
    test ! -e '$variant.json'
    for mode in stock candidate smoke; do
      if systemctl is-active --quiet appmage-webkit-soak-\$mode.service; then exit 1; fi
    done
    echo '$extra
$runner  webkit-bench.py
$digest  $suite.tar.gz' | sha256sum -c -
    exec systemd-run --unit=$instance-webkit-benchmark --uid=1000 -p RuntimeMaxSec=1900s -p UMask=0077 \
      -p StandardOutput=truncate:$kit/$variant.json -p StandardError=truncate:$kit/$variant.log \
      $options -E WEBKIT_BENCH_ENGINE=$engine \
      -E XDG_RUNTIME_DIR=/run/user/1000 -E WAYLAND_DISPLAY=\"\$display\" \
      -E DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
      /usr/bin/python3 -I '$kit/webkit-bench.py' '$name' '$kit/$suite.tar.gz'"
  exit
fi
work=$(mktemp -d)
guest=$(just run --instance "$instance" -- mktemp -d)
[[ $guest =~ ^/tmp/tmp\.[A-Za-z0-9]+$ ]]
cleanup() {
  just run --instance "$instance" -- rm -f -- "$guest"/{probe.webm,webkit-rtc.js,owned-app-fixture.mjs,webkit-live.mjs,webkit-mock-capture.py,webkit-loopback.py,webkit-ice-idle.py,webkit-edge.py,appmage-edge,webkit-reload.py,webkit-bench.py,suite.tar.gz}
  just run --instance "$instance" -- rmdir "$guest"
  rm -f -- "$work/probe.webm" "$work/appmage-edge"
  rmdir "$work"
}
trap cleanup EXIT
if [[ $variant =~ ^(media|loopback|ice-idle|ice-edge|ice-video|gc|dns|reload|reload-baseline|bench-speedometer|bench-motionmark|bench-jetstream)$ ]]; then
  fixture=webkit-mock-capture.py
  args=()
  [[ $variant == media ]] || fixture=webkit-loopback.py
  [[ $variant != ice-idle && $variant != ice-edge && $variant != ice-video ]] || fixture=webkit-ice-idle.py
  if [[ $variant == reload* ]]; then
    fixture=webkit-reload.py
    [[ $variant != reload-baseline ]] || args+=(--baseline)
  fi
  if [[ $variant == bench-* ]]; then
    fixture=webkit-bench.py
    case $variant in
      bench-speedometer) suite=Speedometer ;;
      bench-motionmark) suite=MotionMark ;;
      bench-jetstream) suite=JetStream ;;
    esac
    just write --instance "$instance" "$guest/suite.tar.gz" "${WEBKIT_BENCH_DIR:?}/$suite.tar.gz"
    just run --instance "$instance" -- chmod 644 "$guest/suite.tar.gz"
    args+=("${variant#bench-}" "$guest/suite.tar.gz")
  fi
  collect=0
  [[ $variant != gc ]] || collect=1
  user=$(just run --instance "$instance" -- id -nu "$uid")
  runtime=/run/user/$uid
  display=$(just run --instance "$instance" -- ls "$runtime" | grep -E '^wayland-[0-9]+$')
  [[ $display =~ ^wayland-[0-9]+$ ]]
  for file in webkit-rtc.js "$fixture"; do
    just write --instance "$instance" "$guest/$file" "scripts/test/$file"
    just run --instance "$instance" -- chmod 644 "$guest/$file"
  done
  if [[ $variant == ice-edge ]]; then
    edge=subsystems/mesh/target/edge/debug/appmage-edge
    strip -o "$work/appmage-edge" "$edge"
    just write --instance "$instance" "$guest/appmage-edge" "$work/appmage-edge"
    just write --instance "$instance" "$guest/webkit-edge.py" scripts/test/webkit-edge.py
    just run --instance "$instance" -- chmod 755 "$guest/appmage-edge"
    just run --instance "$instance" -- chmod 644 "$guest/webkit-edge.py"
    digest=$(sha256sum "$work/appmage-edge" | cut -d' ' -f1)
    just run --instance "$instance" -- "echo '$digest  $guest/appmage-edge' | sha256sum -c -"
  fi
  just run --instance "$instance" -- chmod 711 "$guest"
  just run --instance "$instance" -- runuser -u "$user" -- env WEBKIT_EDGE_LOG="${WEBKIT_EDGE_LOG:-warn}" WEBKIT_TEST_VARIANT="$variant" WEBKIT_TEST_GC="$collect" XDG_RUNTIME_DIR="$runtime" WAYLAND_DISPLAY="$display" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" python3 "$guest/$fixture" "${args[@]}"
  exit
fi
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=1920x1080:rate=30 -t 10 -c:v libvpx -deadline realtime -cpu-used 8 -threads 4 -b:v 3M -an "$work/probe.webm"
for file in "$work/probe.webm" scripts/test/webkit-rtc.js scripts/test/{owned-app-fixture,webkit-live}.mjs; do
  just write --instance "$instance" "$guest/${file##*/}" "$file"
done
just run --instance "$instance" -- bun "$guest/webkit-live.mjs" "$uid" "$variant"
