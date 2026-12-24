#!/bin/sh
# Runs ON the instance, as root (QGA or SSH; fed over stdin by scripts/just/instance-monitor.sh).
# Usage: sh -s -- status | enable <connector> | plug <connector> | unplug <connector>
set -eu
action=${1:?action}; connector=${2:-}
drm=${APPMAGE_DRM_DIR:-/sys/class/drm}

connectors() {
  for dir in "$drm"/card*-*; do
    [ -e "$dir/status" ] || continue
    printf '%s: %s, %s\n' "$(basename "$dir")" "$(cat "$dir/status")" "$(cat "$dir/enabled" 2>/dev/null || echo unknown)"
  done
}

if [ "$action" = enable ]; then
  for dir in "$drm"/card*-"$connector"; do
    [ -e "$dir/status" ] || { echo "monitor: no connector $connector" >&2; exit 1; }
    echo on > "$dir/status"
  done
  connectors
  echo "The compositor finds it when it starts: log out and in ('just instance login')."
  exit 0
fi

session=$(loginctl show-seat seat0 -p ActiveSession --value 2>/dev/null || true)
[ -n "$session" ] || { [ "$action" = status ] || { echo "monitor: no active session on seat0" >&2; exit 1; }; connectors; exit 0; }
uid=$(loginctl show-session "$session" -p User --value)
runtime=/run/user/$uid
display=""
for sock in "$runtime"/wayfire-wayland-*-.socket; do
  [ -S "$sock" ] || continue
  display=${sock#"$runtime"/wayfire-}; display=${display%-.socket}
  break
done
[ -n "$display" ] || { echo "monitor: no Wayfire session for uid $uid" >&2; exit 1; }
randr() { runuser -u "$(getent passwd "$uid" | cut -d: -f1)" -- env XDG_RUNTIME_DIR="$runtime" WAYLAND_DISPLAY="$display" wlr-randr "$@"; }

case "$action" in
  plug) randr --output "$connector" --on ;;
  unplug) randr --output "$connector" --off ;;
  status) connectors ;;
esac
randr | grep -E '^[^ ]|^  (Enabled|Position|Scale|Transform):|current' || true
