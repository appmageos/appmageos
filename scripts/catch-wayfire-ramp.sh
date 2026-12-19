#!/bin/bash
# Run this ON the real hardware (as your normal desktop user, in a terminal
# left open in the background). It watches Wayfire's instantaneous CPU every
# 2s and the moment it crosses 50%, dumps a timestamped snapshot: the last
# 200 lines of shell-desktop.log, the full window list from wayfire's IPC
# (list-targets), and open window titles -- everything needed to see what
# was happening right when the ramp started, without guessing.
#
# Usage: ./catch-wayfire-ramp.sh
# Leave it running. When it fires, it writes /tmp/wayfire-ramp-catch-<ts>/
# and prints the path. Ctrl-C to stop.

set -u
THRESHOLD=50   # %CPU on one core that counts as "ramping"
INTERVAL=2

WPID=$(pgrep -x wayfire | head -1)
if [[ -z "$WPID" ]]; then
  echo "wayfire not running yet, waiting..."
  while [[ -z "$WPID" ]]; do
    sleep 2
    WPID=$(pgrep -x wayfire | head -1)
  done
fi
echo "Watching wayfire pid=$WPID, threshold=${THRESHOLD}%, every ${INTERVAL}s"

fired=0
while true; do
  # wayfire pid can change across session restarts -- re-check each loop
  if ! kill -0 "$WPID" 2>/dev/null; then
    WPID=$(pgrep -x wayfire | head -1)
    [[ -z "$WPID" ]] && { sleep 2; continue; }
    echo "wayfire pid changed -> $WPID"
    fired=0
  fi

  read -r u1 s1 < <(awk '{print $14, $15}' "/proc/$WPID/stat" 2>/dev/null)
  [[ -z "${u1:-}" ]] && { sleep "$INTERVAL"; continue; }
  sleep 1
  read -r u2 s2 < <(awk '{print $14, $15}' "/proc/$WPID/stat" 2>/dev/null)
  [[ -z "${u2:-}" ]] && { sleep "$((INTERVAL-1))"; continue; }
  pct=$(( (u2 + s2) - (u1 + s1) ))

  ts=$(date '+%Y-%m-%d %H:%M:%S')
  echo "$ts  wayfire instant CPU: ${pct}%"

  if (( pct >= THRESHOLD )); then
    if (( fired == 0 )); then
      fired=1
      outdir="/tmp/wayfire-ramp-catch-$(date +%s)"
      mkdir -p "$outdir"
      echo ">>> THRESHOLD CROSSED at $ts -- capturing to $outdir"

      # last chunk of the shell/compositor log
      cp ~/shell-desktop.log "$outdir/shell-desktop.log" 2>/dev/null
      tail -300 ~/shell-desktop.log > "$outdir/shell-desktop-tail300.log" 2>/dev/null

      # xcb error rate right now vs a moment ago (are they still accumulating?)
      c1=$(grep -c "xcb error" ~/shell-desktop.log 2>/dev/null || echo 0)
      sleep 3
      c2=$(grep -c "xcb error" ~/shell-desktop.log 2>/dev/null || echo 0)
      echo "xcb_error_count_before=$c1 after_3s=$c2 delta=$((c2-c1))" > "$outdir/xcb-error-rate.txt"

      # what windows/apps are open right now, via wayfire's own IPC if reachable
      curl -s --unix-socket /run/appmage/sessions/$(id -u)/runtime.sock \
        http://localhost/api/toplevels > "$outdir/open-windows.json" 2>/dev/null

      # full process tree + per-proc CPU at the moment of detection
      ps -eLo pid,ppid,pcpu,etimes,comm --sort=-pcpu > "$outdir/ps-snapshot.txt"

      # journal for the last 2 minutes, in case something logged an event
      journalctl --user --since "-2min" --no-pager -o cat > "$outdir/journal-last2min.log" 2>/dev/null

      echo ">>> Capture complete: $outdir"
      echo ">>> Send this directory back for analysis."
    fi
  else
    fired=0
  fi

  sleep "$((INTERVAL-1))"
done
