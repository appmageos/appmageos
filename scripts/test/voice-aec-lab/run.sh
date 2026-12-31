#!/bin/sh
# TASK-686: inside the lab container. Starts PipeWire + WirePlumber with the lab devices and the
# echo-cancel config (/lab/aec.conf) and WirePlumber files under test, then runs the test named
# by the first argument (measure or on_demand).
set -e
export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
mkdir -p /etc/pipewire/pipewire.conf.d
cp /lab/10-lab-devices.conf /etc/pipewire/pipewire.conf.d/
cp /lab/aec.conf /etc/pipewire/pipewire.conf.d/60-echo-cancel.conf
cp -r /lab/wireplumber/. /usr/share/wireplumber/
pipewire >/tmp/pw.log 2>&1 &
sleep 1
wireplumber >/tmp/wp.log 2>&1 &
sleep 1
# The wake word server asks what plays through pactl.
command -v pipewire-pulse >/dev/null && { pipewire-pulse >/tmp/pulse.log 2>&1 & }
sleep 1
test=$1; shift
exec python3 -I "/lab/$test.py" "$@"
