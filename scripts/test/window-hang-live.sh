#!/usr/bin/env bash
# Usage: scripts/test/window-hang-live.sh <instance> <uid>
# TASK-688 live check, run under a test reservation after the new shell binary is installed
# (just write /usr/bin/shell + restart appmage-desktop-shell.service only). Freezes a test page on
# purpose and checks the shell notices it:
#  1. Calculator: its page's main thread is blocked by a busy loop; turning to the window
#     (minimize, then focus, through DesktopWindowRpc.windowAction)
#     triggers the activation probe; within wait + release (~10 s) the "isn't responding" notice
#     shows and the server lists it as prompted. Wait hides the notice ("waiting") and it asks
#     again while still stuck; Reload (Assistant RPC)
#     brings it back.
#  2. The panel: blocked the same way; checkFrozenWindows asks it; it reloads by itself and
#     recovers without a notice.
# Screenshots: .runtime/screenshots/task688-*.png. Closes the test Calculator afterwards.
set -euo pipefail
[[ $# = 2 && "$1" =~ ^[A-Za-z0-9_-]+$ && "$2" =~ ^[0-9]+$ ]] || { sed -n '2,11p' "$0"; exit 2; }
inst="$1" uid="$2"
root=$(cd "$(dirname "$0")/../.." && pwd); cd "$root"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

# JSON arguments do not survive `just run` quoting: send each call as a script file.
rpc() {
  printf 'os-cfg rpc call %s %q --uid %s\n' "$1" "${2:-{\}}" "$uid" > "$work/rpc.sh"
  just write --instance "$inst" /tmp/task688-rpc.sh "$work/rpc.sh" >/dev/null && just run --instance "$inst" -- sh /tmp/task688-rpc.sh 2>&1 || true
}
shot() { # an explicit per-instance QGA socket only when it exists; otherwise the instance's own path
  local env=(); [[ -S "/tmp/qemu-ga-$inst.sock" ]] && env=(QGA_SOCKET_PATH="/tmp/qemu-ga-$inst.sock")
  env "${env[@]}" just screenshot "task688-$1" "$inst" >/dev/null 2>&1 || echo "  (screenshot $1 not taken)"
}

# A busy loop the page cannot leave for 70 s; os-cfg returns after its own timeout.
printf 'const t = Date.now(); while (Date.now() - t < 70000) {} return "done";\n' > "$work/freeze.js"
just write --instance "$inst" /tmp/task688-freeze.js "$work/freeze.js" >/dev/null
cat > "$work/freeze.sh" <<EOF
#!/bin/sh
# Freeze one surface in the background; never wait for it.
nohup timeout 90 os-cfg ui eval /tmp/task688-freeze.js --surface "\$1" --uid $uid >/tmp/task688-freeze-\$(echo \$1 | tr ':' '-').log 2>&1 &
EOF
just write --instance "$inst" /tmp/task688-freeze.sh "$work/freeze.sh" >/dev/null

phase_of() { # the latest state the server has for a window matching $1
  rpc DesktopWindowRpc.listFrozenWindows '{"recent":true}' \
    | python3 -c "import json,sys
t=sys.stdin.read()
try: d=json.loads(t[t.index('{'):])
except Exception: print('none'); sys.exit()
w=[x for x in d.get('windows',[]) if sys.argv[1] in (x.get('appId','')+' '+x.get('window','')).lower()]
print(w[-1]['state'] if w else 'none')" "$1"
}

wait_for() { # <match> <state...> <seconds>
  local match="$1" secs="${!#}" states=("${@:2:$#-2}") s
  for ((i = 0; i < secs; i++)); do
    s=$(phase_of "$match")
    for want in "${states[@]}"; do [[ "$s" = "$want" ]] && { echo "$s"; return 0; }; done
    sleep 1
  done
  echo "timeout(last=$s)"; return 1
}

pass=0 fail=0
check() { if [[ "$2" = ok ]]; then pass=$((pass+1)); echo "PASS $1"; else fail=$((fail+1)); echo "FAIL $1 ($2)"; fi; }

echo "== 1. app window (Calculator)"
rpc DesktopAppRegistryRpc.launchApp '{"app":"org.appmage.Calculator"}' >/dev/null
sleep 4
surface=$(just run --instance "$inst" -- os-cfg ui surfaces --uid "$uid" 2>/dev/null | grep -o '"surface": *"app:[^"]*calc[^"]*"' | head -1 | cut -d'"' -f4)
[[ -n "$surface" ]] || surface="app:calculator"
echo "  surface $surface"
just run --instance "$inst" -- sh /tmp/task688-freeze.sh "$surface"
sleep 3   # os-cfg starts and the page enters the loop
# Turning to the window (as a person would) is what triggers the activation probe.
# windowAction takes the app's name; performAction takes a compositor id (an earlier
# version of this script passed an app name to it, so nothing was ever focused).
out=$(rpc DesktopWindowRpc.windowAction '{"app":"org.appmage.Calculator","action":"minimize"}')
grep -q '"ok": *true\|"minimized": *true' <<< "$out" || echo "  minimize: $(tr -d '\n' <<< "$out" | cut -c1-160)"
sleep 1
out=$(rpc DesktopWindowRpc.windowAction '{"app":"org.appmage.Calculator","action":"focus"}')
grep -q '"ok": *true' <<< "$out" || echo "  focus: $(tr -d '\n' <<< "$out" | cut -c1-160)"
r=$(wait_for calculator prompted 25) && check "notice shown for a frozen app ($r)" ok || check "notice shown for a frozen app" "$r"
shot app-notice
rpc DesktopWindowRpc.recoverFrozenWindow '{"app":"org.appmage.Calculator","how":"wait"}' >/dev/null
sleep 2
shot app-after-wait
# The shell reports "waiting" (the notice is gone), then asks again while the page is still stuck.
r=$(wait_for calculator waiting 8) && check "Wait hides the notice ($r)" ok || check "Wait hides the notice" "$r"
r=$(wait_for calculator prompted 25) && check "after Wait it asks again while still stuck ($r)" ok || check "after Wait it asks again" "$r"
rpc DesktopWindowRpc.recoverFrozenWindow '{"app":"org.appmage.Calculator","how":"reload"}' >/dev/null
r=$(wait_for calculator recovered 30) && check "Reload brings it back ($r)" ok || check "Reload brings it back" "$r"
shot app-reloaded
rpc DesktopWindowRpc.windowAction '{"app":"org.appmage.Calculator","action":"close"}' >/dev/null || true

echo "== 2. shell surface (panel)"
panel=$(just run --instance "$inst" -- os-cfg ui surfaces --uid "$uid" 2>/dev/null | grep -o '"surface": *"shell:panel[^"]*"' | head -1 | cut -d'"' -f4)
[[ -n "$panel" ]] || panel="shell:panel"
just run --instance "$inst" -- sh /tmp/task688-freeze.sh "$panel"
# The panel is never focused; without a click nothing talks to it, so ask (as the Assistant would).
rpc DesktopWindowRpc.checkFrozenWindows '{"app":"panel"}' >/dev/null
r=$(wait_for panel reloaded recovered 40) && check "panel recovers by itself ($r)" ok || check "panel recovers by itself" "$r"
shot panel-recovered

just run --instance "$inst" -- rm -f /tmp/task688-freeze.js /tmp/task688-freeze.sh >/dev/null 2>&1 || true
echo "passed $pass, failed $fail"
[[ $fail = 0 ]]
