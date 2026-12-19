#!/usr/bin/env bash
# Boot-budget guardrail (TASK-200 Stage 0, spec Section 5.1): parses the
# structured `boot-timing:` (server) / `boot-timing (client):` (shell)
# journal lines already emitted by ServiceRegistry/OSDesktopInitService and
# fails loudly if the eager-start phase or first-paint exceed budget. This
# is the check that would have caught RemoteSessionService/OmniSearchService/
# WakeActivationService/AudioFocusService landing in the eager path before
# it shipped as a live "boot takes 15s" report.
#
# Usage:
#   ./check-boot-budget.sh                 # read the most recent boot cycle already in the journal
#   ./check-boot-budget.sh --restart       # force a fresh session-agent restart first, then measure
#   ./check-boot-budget.sh --since '2min ago'
set -euo pipefail
cd "$(dirname "$0")/.."

EAGER_BUDGET_MS="${EAGER_BUDGET_MS:-300}"
FIRST_PAINT_BUDGET_MS="${FIRST_PAINT_BUDGET_MS:-800}"
SINCE="-2min"
RESTART=0

for arg in "$@"; do
  case "$arg" in
    --restart) RESTART=1 ;;
    --since) shift_next=1 ;;
    *) if [[ "${shift_next:-0}" == "1" ]]; then SINCE="$arg"; shift_next=0; fi ;;
  esac
done

if [[ "$RESTART" == "1" ]]; then
  echo "==> Restarting appmage-session-agent for the active user (forces a fresh boot cycle)..."
  just run --instance default -- "machinectl shell --uid=1000 .host /usr/bin/systemctl --user restart appmage-session-agent.service" >/dev/null 2>&1 || true
  sleep 8
  SINCE="-30sec"
fi

echo "==> Reading boot-timing journal (since '${SINCE}')..."
raw="$(just run --instance default -- "journalctl _UID=1000 --since='${SINCE}' -o cat --no-pager" 2>/dev/null || true)"

if [[ -z "$raw" ]]; then
  echo "No journal output -- is the Dev VM reachable?" >&2
  exit 2
fi

python3 - "$EAGER_BUDGET_MS" "$FIRST_PAINT_BUDGET_MS" <<'PYEOF'
import json, re, sys

eager_budget = int(sys.argv[1])
paint_budget = int(sys.argv[2])
raw = sys.stdin.read()

eager_ms = None
paint_ms = {}  # surface -> ms

for line in raw.splitlines():
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line).get("message", "")
    except Exception:
        msg = line

    m = re.search(r"boot-timing: eager-start phase complete in (\d+)ms wall", msg)
    if m:
        eager_ms = int(m.group(1))  # last one wins -- most recent boot cycle in the window

    m = re.search(r"boot-timing \(client\): (\S+) first-paint \+(\d+)ms", msg)
    if m:
        paint_ms[m.group(1)] = int(m.group(2))

ok = True

if eager_ms is None:
    print("WARN: no 'eager-start phase complete' line found in this window -- widen --since or pass --restart")
else:
    status = "OK" if eager_ms <= eager_budget else "OVER BUDGET"
    print(f"eager-start phase: {eager_ms}ms (budget {eager_budget}ms) -- {status}")
    if eager_ms > eager_budget:
        ok = False

if not paint_ms:
    print("WARN: no client first-paint marks found in this window -- widen --since or pass --restart")
else:
    for surface, ms in sorted(paint_ms.items()):
        status = "OK" if ms <= paint_budget else "OVER BUDGET"
        print(f"{surface} first-paint: {ms}ms (budget {paint_budget}ms) -- {status}")
        if ms > paint_budget:
            ok = False

sys.exit(0 if ok else 1)
PYEOF
