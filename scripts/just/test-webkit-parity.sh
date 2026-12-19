#!/usr/bin/env bash
set -euo pipefail

# No restart, installation or package download. Re-use the frozen comparison
# kit and refuse any change to the runner between matched measurements.
[[ $# == 5 ]] || exit 2
instance=$1 uid=$2 kit=$3 start=$4 end=$5
# The hardware instances reserved for WebKit measurements: APPMAGE_WEBKIT_TEST_INSTANCES (space-separated),
# else the git-ignored .runtime/webkit-test-instances.txt (one per line). The first one holds the comparison kits.
webkit_instances=(${APPMAGE_WEBKIT_TEST_INSTANCES:-$(sed 's/#.*//' .runtime/webkit-test-instances.txt 2>/dev/null || true)})
target=${webkit_instances[0]:-}
[[ $target =~ ^[a-z0-9-]+$ ]] || exit 2
[[ $instance == "$target" && $uid =~ ^[1-9][0-9]*$ && $kit =~ ^/tmp/${target}-parity\.[a-zA-Z0-9]{8}$ ]] || exit 2
if [[ $start == cleanup || $start == gpu ]]; then
    [[ $end == 0 ]] || exit 2
else
    [[ $start =~ ^(0|[1-9][0-9]{0,2})$ && $end =~ ^[1-9][0-9]{0,2}$ ]] || exit 2
    (( start < end && end <= 400 && end - start <= 20 && start / 40 == (end - 1) / 40 )) || exit 2
fi
detached=${WEBKIT_PARITY_DETACHED:-0}
[[ $detached == 0 || ($detached == 1 && $start != gpu) ]] || exit 2
just handoff instance "$instance" | jq -e '.owner=="codex" and .operation=="test" and .status=="reserved" and .requestId=="WEBKIT-WEBRTC"' >/dev/null
guest() { just run --instance "$instance" -- "$@"; }
session=$(guest loginctl show-seat seat0 -p ActiveSession --value)
[[ $session =~ ^[a-zA-Z0-9]+$ && $(guest loginctl show-session "$session" -p User --value) == "$uid" ]]
display=$(guest ls "/run/user/$uid" | grep -E '^wayland-[0-9]+$')
[[ $display =~ ^wayland-[0-9]+$ ]]
files="webkit-parity-live.mjs webkit-parity.mjs owned-app-fixture.mjs"
if [[ $start != cleanup ]]; then files+=" webkit-parity.py"; fi
hashes=$(cd scripts/test && sha256sum $files)
guest "set -eu; cd '$kit'
test \"\$(pwd -P)\" = '$kit'
test \"\$(stat -c %u:%a .)\" = 0:711
test \"\$(findmnt -no TARGET -T .)\" = /tmp
for file in $files; do
    test \"\$(stat -c %u:%a \"\$file\")\" = 0:644
done
echo '$hashes' | sha256sum -c -
if test '$detached' = 1; then
    if test '$start' != cleanup; then test \"\$(wc -l <chrome.jsonl)\" = '$start'; fi
    test \"\$(systemctl show $instance-webkit-parity.service -p ActiveState --value)\" = inactive
    exec systemd-run --unit=$instance-webkit-parity --working-directory='$kit' \\
      -p RuntimeMaxSec=3600s -p UMask=0077 -p StandardOutput=append:$kit/batch-$start.log \\
      -p StandardError=inherit /usr/bin/bun webkit-parity-live.mjs '$uid' '$session' '$display' '$start' '$end' chrome
fi
exec bun webkit-parity-live.mjs '$uid' '$session' '$display' '$start' '$end' chrome"
