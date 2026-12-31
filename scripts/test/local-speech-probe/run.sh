#!/usr/bin/env bash
# Only under systemd's private network, devices, home and /tmp, or the equivalent offline lab.
set -euo pipefail
test "${APPSPEECH_ISOLATED:-}" = 1
test ! -e /dev/snd
export HOME=/tmp XDG_RUNTIME_DIR=/tmp/voice XDG_CONFIG_HOME=/tmp/.config
export PULSE_SERVER=unix:/tmp/voice/pulse/native
unset DBUS_SESSION_BUS_ADDRESS PIPEWIRE_REMOTE PIPEWIRE_RUNTIME_DIR
umask 077
mkdir -m700 /tmp/voice
mkdir -p /tmp/.config/pipewire/pipewire.conf.d
while IFS= read -r line; do printf '%s\n' "$line"; done < 10-lab-devices.conf > /tmp/.config/pipewire/pipewire.conf.d/10-lab-devices.conf
pipewire >/tmp/pipewire.log 2>&1 &
sleep 1
wireplumber >/tmp/wireplumber.log 2>&1 &
pipewire-pulse >/tmp/pulse.log 2>&1 &
sleep 2
status=0
timeout 40s /usr/bin/bun --no-install probe.mjs >/dev/null 2>&1 || status=$?
if [[ -s /tmp/probe-result ]]; then
  while IFS= read -r line; do printf '%s\n' "$line"; done </tmp/probe-result
else
  echo 'Local speech probe could not finish' >&2
  exit 1
fi
exit "$status"
