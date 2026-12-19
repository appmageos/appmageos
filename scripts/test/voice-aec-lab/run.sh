#!/bin/sh
# TASK-686: inside the lab container. Starts PipeWire + WirePlumber with the lab devices and the
# echo-cancel config under test (/lab/aec.conf), then measures.
set -e
export XDG_RUNTIME_DIR=/tmp/xdg; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
mkdir -p /etc/pipewire/pipewire.conf.d
cp /lab/10-lab-devices.conf /etc/pipewire/pipewire.conf.d/
cp /lab/aec.conf /etc/pipewire/pipewire.conf.d/60-echo-cancel.conf
pipewire >/tmp/pw.log 2>&1 &
sleep 1
wireplumber >/tmp/wp.log 2>&1 &
sleep 2
exec python3 -I /lab/measure.py "$@"
