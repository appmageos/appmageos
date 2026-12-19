#!/usr/bin/env bash
# Diagnostic-only, not shipped as a permanent feature. Samples
# system resource state every second for up to 15 minutes and self-stops --
# no sysstat/iostat dependency, uses /proc directly so it works on the
# minimal image as-is. Deployed live for the storage write-policy investigation, not part
# of the normal image build.
set -uo pipefail

OUT="$HOME/appmage-io-monitor-$(date +%s).log"
DURATION=900
INTERVAL=1
ROOT_DEV="$(findmnt -n -o SOURCE / 2>/dev/null | sed -E 's/[0-9]+$//' | xargs basename 2>/dev/null || echo unknown)"
VAR_DEV="$(findmnt -n -o SOURCE /var 2>/dev/null | sed -E 's/[0-9]+$//' | xargs basename 2>/dev/null || echo unknown)"

echo "appmage-io-monitor: logging to $OUT, root device=$ROOT_DEV var device=$VAR_DEV, running for ${DURATION}s" >&2

prev_line=""
end=$(( $(date +%s) + DURATION ))
while [[ "$(date +%s)" -lt "$end" ]]; do
  {
    echo "=== $(date -Iseconds) ==="
    echo "-- loadavg --"
    cat /proc/loadavg 2>/dev/null

    echo "-- PSI (pressure stall info, if kernel supports it) --"
    for p in cpu io memory; do
      [[ -r "/proc/pressure/$p" ]] && { echo "$p:"; cat "/proc/pressure/$p"; }
    done

    echo "-- diskstats raw for $ROOT_DEV and $VAR_DEV (reads/writes/ms busy) --"
    grep -wE "$ROOT_DEV|$VAR_DEV" /proc/diskstats 2>/dev/null

    echo "-- ANY thread currently in uninterruptible/disk sleep (D state), with its wchan --"
    ps -eLo pid,tid,stat,wchan:32,comm 2>/dev/null | awk '$3 ~ /D/' | head -30

    echo "-- btrfs/kworker threads specifically, with wchan (for context even if not D) --"
    ps -eLo pid,tid,comm,wchan:32 2>/dev/null | grep -iE 'btrfs|kworker' | head -20

    echo "-- exclusive_operation flag (set during e.g. balance/resize/device-add) --"
    for f in /sys/fs/btrfs/*/exclusive_operation; do
      [[ -r "$f" ]] && echo "$f: $(cat "$f")"
    done 2>/dev/null

    echo "-- top 8 by CPU --"
    ps -eo pid,comm,%cpu,%mem,stat --sort=-%cpu 2>/dev/null | head -9

    echo "-- top 8 by resident memory --"
    ps -eo pid,comm,%cpu,%mem,rss --sort=-rss 2>/dev/null | head -9

    echo "-- top 10 processes system-wide by cumulative write_bytes (diff consecutive samples to attribute the actual stall) --"
    for pid in /proc/[0-9]*; do
      p="${pid#/proc/}"
      [[ -r "$pid/io" && -r "$pid/comm" ]] || continue
      wb="$(awk '/^write_bytes:/{print $2}' "$pid/io" 2>/dev/null)"
      [[ -n "$wb" ]] && printf '%s %s %s\n' "$wb" "$p" "$(tr -d '\n' < "$pid/comm" 2>/dev/null)"
    done 2>/dev/null | sort -rn | head -10

    echo "-- appmage-desktop-shell / wayfire / user-session-server / firefox I/O (if present) --"
    for name in shell wayfire bun firefox; do
      for pid in $(pgrep -x "$name" 2>/dev/null); do
        [[ -r "/proc/$pid/io" ]] && { echo "pid=$pid comm=$name:"; cat "/proc/$pid/io" 2>/dev/null; }
      done
    done

    echo "-- free --"
    free -m 2>/dev/null

    echo
  } >> "$OUT" 2>&1
  sleep "$INTERVAL"
done

{
  echo "=== kernel log, btrfs/block/usb/sd lines from this boot ==="
  journalctl -k -b -o short-monotonic --no-pager 2>/dev/null | grep -iE 'btrfs|block|usb|sd[a-z]|nvme|mmcblk'
} >> "$OUT" 2>&1

echo "appmage-io-monitor: done after ${DURATION}s, wrote $OUT" >&2
