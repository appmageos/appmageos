#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 ]] || exit 2
instance=$1 uid=$2 kit=$3 start=$4 end=$5 url=$6
# The hardware instances reserved for WebKit measurements: APPMAGE_WEBKIT_TEST_INSTANCES (space-separated),
# else the git-ignored .runtime/webkit-test-instances.txt (one per line). The first one holds the comparison kits.
webkit_instances=(${APPMAGE_WEBKIT_TEST_INSTANCES:-$(sed 's/#.*//' .runtime/webkit-test-instances.txt 2>/dev/null || true)})
target=${webkit_instances[0]:-}
[[ $target =~ ^[a-z0-9-]+$ ]] || exit 2
[[ $instance == "$target" && $uid == 1000 && $kit =~ ^/tmp/${target}-phases\.[a-zA-Z0-9]{8}$ ]] || exit 2
[[ $start =~ ^(paint-|paired-)?[0-9]{1,2}$ || $start == trace ]] || exit 2
[[ $end =~ ^[0-9]{1,2}$ ]] || exit 2
if [[ $start == paired-* ]]; then
    [[ $url =~ ^/tmp/${target}-parity\.[a-zA-Z0-9]{8}/official/opt/google/chrome/chrome$ ]] || exit 2
else
    [[ $url =~ ^https://[a-z0-9.-]+/$ ]] || exit 2
fi
just handoff instance "$instance" | jq -e '.owner=="codex" and .operation=="test" and .status=="reserved" and .requestId=="WEBKIT-WEBRTC"' >/dev/null
guest() { just run --instance "$instance" -- "$@"; }
files="webkit-phases.py webkit-navigation.js webkit-phase-runner.py webkit-timeline.py webkit-paint.py"
if [[ $start == paired-* ]]; then files+=" webkit-parity.py"; fi
hashes=$(cd scripts/test && sha256sum $files)
guest "set -eu; cd '$kit'
test \"\$(pwd -P)\" = '$kit'
test \"\$(stat -c %u:%a .)\" = 0:711
test \"\$(findmnt -no TARGET -T .)\" = /tmp
session=\$(loginctl show-seat seat0 -p ActiveSession --value)
test \"\$(loginctl show-session \"\$session\" -p User --value)\" = '$uid'
display=\$(ls /run/user/$uid | grep -E '^wayland-[0-9]+$')
test \"\$(echo \"\$display\" | wc -l)\" = 1
for file in $files; do
    test \"\$(stat -c %u:%a \"\$file\")\" = 0:644
done
echo '$hashes' | sha256sum -c -
umask 077
if [[ '$start' == paired-* ]]; then
    for mode in stock candidate smoke; do
        if systemctl is-active --quiet appmage-webkit-soak-\$mode.service; then exit 1; fi
    done
    echo '092687bd554ab5982cee5f63fb2c3b447463591401fa182a7e31b4a130013c99  $url' | sha256sum -c -
    exec systemd-run --collect --unit=$instance-webkit-comparison \\
      -p RuntimeMaxSec=2500s -p UMask=0077 --working-directory='$kit' \\
      -p StandardOutput=append:$kit/controller.log -p StandardError=inherit \\
      -E WEBKIT_BENCH_CHROME='$url' \\
      /usr/bin/python3 -I '$kit/webkit-paint.py' '$start' '$end' '$uid' \"\$display\" \"\$session\"
fi
if [[ '$start' == paint-* ]]; then
    exec systemd-run --collect --wait --unit=$instance-webkit-comparison \\
      -p RuntimeMaxSec=1500s -p UMask=0077 --working-directory='$kit' \\
      -p StandardOutput=append:$kit/controller.log -p StandardError=inherit \\
      /usr/bin/python3 -I '$kit/webkit-paint.py' '${start#paint-}' '$end' '$uid' \"\$display\" \"\$session\"
fi
if test '$start' = trace; then
    test '$end' -le 4
    target=\$(python3 -I -c 'import runpy,sys; m=runpy.run_path(\"webkit-phases.py\"); sys.stdout.write(m[\"target_url\"](m[\"SITES\"][int(sys.argv[1])],sys.argv[2]))' '$end' '$url')
    exec systemd-run --collect --wait --quiet --unit=$instance-webkit-trace --uid='$uid' \\
      -p RuntimeMaxSec=45s -p UMask=0077 -E XDG_RUNTIME_DIR=/run/user/$uid \\
      -E WAYLAND_DISPLAY=\"\$display\" -E GDK_BACKEND=wayland \\
      -E DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus \\
      -p StandardError=null -p StandardOutput=truncate:$kit/trace-$end.json \\
      /usr/bin/python3 -I '$kit/webkit-timeline.py' \"\$target\"
fi
exec systemd-run --collect --wait --unit=$instance-webkit-comparison \\
  -p RuntimeMaxSec=1100s -p UMask=0077 --working-directory='$kit' \\
  -p StandardOutput=append:$kit/controller.log -p StandardError=inherit \\
  /usr/bin/python3 -I '$kit/webkit-phase-runner.py' '$start' '$end' '$url' '$uid' \"\$display\" \"\$session\""
