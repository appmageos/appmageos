#!/usr/bin/env bash
# Prints phase-by-phase timing for both boot paths this OS can take
# (TASK-081/TASK-080):
#   - Live:      Plymouth -> live desktop -> installer auto-launch
#   - Installed: Plymouth -> login prompt -> desktop
# using the journald-backed markers written by appmage-boot-mark (the
# common API every boot-path script/service writes through -- see
# usr/lib/appmage/appmage-boot-mark). Only one chain will be populated
# per boot, depending on which path actually ran -- the other prints
# <missing> throughout, which is expected.
#
# Unlike the old /tmp-file version, markers persist across reboot
# (Storage=persistent) -- pass a boot offset (0 = current boot, -1 =
# previous boot, etc, same meaning as `journalctl -b`) to inspect a boot
# that already happened, not just "run this before the next reboot wipes
# it." Usage: ./boot-timing-report.sh [boot-offset]
set -euo pipefail

cd "$(dirname "$0")/.."

BOOT_OFFSET="${1:-0}"

# QGA (VM dev-loop) if reachable, else SSH (real hardware -- there is no
# QGA on real hardware at all, so the old QGA-only version of this script
# could never run there in the first place).
run_remote() {
  local cmd="$1"
  if just run --instance default -- "true" >/dev/null 2>&1; then
    just run --instance default -- "$cmd" 2>/dev/null
  else
    just run --instance default -- "$cmd" 2>/dev/null
  fi
}

echo "==> Collecting boot-timing markers from journald (boot offset ${BOOT_OFFSET})..."
raw_json="$(run_remote "journalctl -t appmage-boot-timing -b ${BOOT_OFFSET} -o json --output-fields=MESSAGE,__REALTIME_TIMESTAMP" || true)"

if [[ -z "$raw_json" ]]; then
  echo "No appmage-boot-timing journal entries found for boot offset ${BOOT_OFFSET}." >&2
  echo "(journald Storage=persistent is expected to be configured -- see etc/systemd/journald.conf.d/20-appmage-persistent.conf)" >&2
  exit 1
fi

# Splash handoff markers (appmage-plymouth-handoff): plymouth-deactivated
# (greetd PAM, before the compositor), plymouth-quit-first-paint or
# plymouth-quit-deadline (the deadline fallback fired).
live_chain_names=(live-session-start plymouth-deactivated live-compositor-socket shell-desktop-process-start shell-desktop-run-start shell-desktop-first-frame desktop-shell-connected desktop-first-paint plymouth-quit-first-paint shell-desktop-revealed installer-auto-launch)
login_chain_names=(plymouth-deactivated greeter-compositor-start greeter-compositor-socket greeter-first-paint-login-page-ready plymouth-quit-first-paint login-session-start shell-desktop-process-start shell-desktop-first-frame desktop-first-paint shell-desktop-revealed)

PY_SCRIPT="$(mktemp /tmp/appmage-boot-timing-report.XXXXXX.py)"
trap 'rm -f "$PY_SCRIPT"' EXIT
cat > "$PY_SCRIPT" <<'PYEOF'
import json
import sys

args = sys.argv[1:]
sep = args.index("--")
live_names = args[:sep]
login_names = args[sep + 1:]

# __REALTIME_TIMESTAMP is microseconds since epoch as a string; earliest
# occurrence per marker name wins, matching a marker only ever meaning
# "first time this phase was reached."
timestamps = {}
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        entry = json.loads(line)
    except ValueError:
        continue
    name = entry.get("MESSAGE")
    raw_ts = entry.get("__REALTIME_TIMESTAMP")
    if not name or raw_ts is None:
        continue
    ts = int(raw_ts) / 1_000_000
    if name not in timestamps or ts < timestamps[name]:
        timestamps[name] = ts

def print_chain(title, names):
    print()
    print(f"== {title} ==")
    print(f"{'Marker':32s} {'Epoch timestamp'}")
    print(f"{'------':32s} {'---------------'}")
    values = []
    for name in names:
        val = timestamps.get(name)
        values.append(val)
        print(f"{name:32s} {val if val is not None else '<missing>'}")

    print()
    print(f"{'Phase':45s} {'Delta (s)':>10s}")
    print(f"{'-----':45s} {'---------':>10s}")
    prev_name, prev_val = names[0], values[0]
    for name, val in list(zip(names, values))[1:]:
        label = f"{prev_name} -> {name}"
        if prev_val is not None and val is not None:
            print(f"{label:45s} {val - prev_val:10.3f}")
        else:
            print(f"{label:45s} {'<missing>':>10s}")
        prev_name, prev_val = name, val

    first_val = values[0]
    last_val = next((v for v in reversed(values) if v is not None), None)
    if first_val is not None and last_val is not None:
        print()
        print(f"Total ({names[0]} -> last marker reached): {last_val - first_val:.3f}s")

print_chain("Live boot path", live_names)
print_chain("Installed/login boot path", login_names)
PYEOF

python3 "$PY_SCRIPT" "${live_chain_names[@]}" -- "${login_chain_names[@]}" <<<"$raw_json"
