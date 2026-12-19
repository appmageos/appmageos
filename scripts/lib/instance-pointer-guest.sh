#!/bin/sh
# Runs ON the instance, as root (QGA or SSH; fed over stdin by scripts/just/instance-pointer.sh
# and by the showcase look step). Moves the pointer of the active graphical session on seat0 to
# X Y, fractions of the screen (1 1 = bottom-right corner), through the same virtual-pointer path
# remote viewers use, so it works on VMs and real hardware alike.
# Usage: sh -s -- X Y [UID]     (UID: that user's session instead of seat0's active one)
set -eu
x=${1:?x}; y=${2:?y}; uid=${3:-}
if [ -z "$uid" ]; then
  session=$(loginctl show-seat seat0 -p ActiveSession --value 2>/dev/null || true)
  [ -n "$session" ] || { echo "pointer: no active session on seat0" >&2; exit 1; }
  uid=$(loginctl show-session "$session" -p User --value)
fi
runtime=/run/user/$uid
# Wayfire's own display is the one with its IPC socket next to it (wayfire-<display>-.socket).
display=""
for sock in "$runtime"/wayfire-wayland-*-.socket; do
  [ -S "$sock" ] || continue
  display=${sock#"$runtime"/wayfire-}; display=${display%-.socket}
  break
done
[ -n "$display" ] || { echo "pointer: no Wayfire session for uid $uid" >&2; exit 1; }
user=$(getent passwd "$uid" | cut -d: -f1)
exec runuser -u "$user" -- env XDG_RUNTIME_DIR="$runtime" WAYLAND_DISPLAY="$display" \
  /usr/lib/appmage/appmage-remote-inputd --move-pointer "$x" "$y"
