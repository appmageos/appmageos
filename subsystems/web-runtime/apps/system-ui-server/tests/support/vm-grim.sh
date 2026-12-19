#!/bin/bash
# Dev-VM helper: capture the guest Wayland screen to /tmp/shot.png (whichever session socket exists).
for u in 953 1000; do d=/run/user/$u; [ -S $d/wayland-1 ] && XDG_RUNTIME_DIR=$d WAYLAND_DISPLAY=wayland-1 grim /tmp/shot.png && echo shot-$u && break; done
