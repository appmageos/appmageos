#!/usr/bin/env bash
# Synthetic speech only, on a development instance with the local voice runtime installed.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# != 2 || $1 != --instance || ! $2 =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]]; then
  echo 'Usage: just local-speech-probe --instance <name>' >&2
  exit 2
fi
instance=$2
guest() { just run --instance "$instance" -- "$1"; }
dir=$(guest 'mktemp -d /run/appmage-speech-probe.XXXXXXXX' | tr -d '\r' | tail -n 1)
[[ $dir =~ ^/run/appmage-speech-probe\.[a-zA-Z0-9]{8}$ ]] || exit 1
cleanup() {
  guest "rm -f -- $dir/probe.mjs $dir/run.sh $dir/check.pcm $dir/10-lab-devices.conf; rmdir -- $dir" >/dev/null
}
trap cleanup EXIT
for file in scripts/test/local-speech-probe/{probe.mjs,run.sh} \
            scripts/test/voice-aec-lab/10-lab-devices.conf \
            subsystems/web-runtime/local-speech-server/src/check.pcm; do
  just write --instance "$instance" "$dir/${file##*/}" "$file" >/dev/null
done
# No access to hardware, session sockets, home directories or the network. /tmp holds
# the test graph, transient diagnostics and results until systemd tears the unit down.
guest "chmod 755 $dir && chmod 644 $dir/* && systemd-run --quiet --wait --pipe --collect \
  -p DynamicUser=yes -p PrivateDevices=yes -p PrivateNetwork=yes -p ProtectHome=yes \
  -p ProtectSystem=strict -p TemporaryFileSystem=/tmp:mode=1777 -p InaccessiblePaths=/run/user \
  -p RuntimeMaxSec=55 -p LimitCORE=0 -p CPUQuota=200% -p WorkingDirectory=$dir \
  --setenv=APPSPEECH_ISOLATED=1 /usr/bin/bash run.sh"
