#!/usr/bin/env bash
# Graphics Memory Protection, spec 3.3: when the compositor loses its graphics context, the session must end on
# purpose and say why in the log, instead of crashing in the frame that wlroots refused. Runs a headless Wayfire on this machine's render node with
# our plugin and makes the graphics library report a lost context. Run with `just test-renderer-lost`.
#   --plugin-ref <git-ref>   test the plugin as it was at that ref (to show that the check fails on an older plugin)
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; plugin_ref=""
while [ $# -gt 0 ]; do case "$1" in --plugin-ref) plugin_ref="${2:?--plugin-ref needs a git ref}"; shift 2 ;; *) echo "unknown argument: $1" >&2; exit 2 ;; esac; done
render="$(ls /dev/dri/renderD* 2>/dev/null | head -1 || true)"
[ -n "$render" ] && [ -r "$render" ] || { echo "test-renderer-lost: needs a render node; nothing was tested" >&2; exit 3; }
mkdir -p "$root_dir/.runtime/tmp"; work="$(mktemp -d -p "$root_dir/.runtime/tmp" appmage-lost-test.XXXXXX)"; trap 'rm -rf "$work"' EXIT; mkdir "$work/src"
if [ -n "$plugin_ref" ]; then git -C "$root_dir" archive "$plugin_ref" subsystems/wayfire-remote | tar -x -C "$work/src" --strip-components=2; echo "testing the plugin source from $plugin_ref"
else cp -r "$root_dir/subsystems/wayfire-remote/." "$work/src"; rm -rf "$work/src/build"; fi
printf '[core]\nplugins = ipc stipc ipc-rules vswitch appmage-remote\nbackground_color = \\#202020FF\nvwidth = 2\nvheight = 1\n[vswitch]\nduration = 300\n[output:HEADLESS-1]\nmode = 1280x720@60000\n' > "$work/wf.ini"
cat > "$work/run.sh" <<'RUN'
set -u
meson setup /work/build /work/src >/dev/null && meson compile -j 2 -C /work/build appmage-remote > /work/compile.log 2>&1 || { tail -30 /work/compile.log; exit 1; }
cc -O1 -shared -fPIC -o /work/fake-reset.so /workspace/scripts/test/renderer-lost/fake-reset.c -ldl || exit 1
mkdir -p /tmp/xdg/plugins && chmod 700 /tmp/xdg; cp /work/build/libappmage-remote.so /tmp/xdg/plugins/
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WAYFIRE_PLUGIN_PATH=/tmp/xdg/plugins FAKE_RESET_FILE=/tmp/xdg/lost
LD_PRELOAD=/work/fake-reset.so wayfire -c /work/wf.ini > /tmp/xdg/wayfire.log 2>&1 & pid=$!
python3 - "$pid" <<'P'
import glob, json, os, socket, struct, subprocess, sys, time
pid = int(sys.argv[1]); fails = 0
def check(ok, text):
    global fails; fails += not ok; print("PASS" if ok else "FAIL", text)
def ipc(method, data={}):
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(5); s.connect(glob.glob("/tmp/xdg/wayfire*.socket")[0]); b = json.dumps({"method": method, "data": data}).encode(); s.sendall(struct.pack("<I", len(b)) + b); f = s.makefile("rb"); return json.loads(f.read(struct.unpack("<I", f.read(4))[0]))
def running():
    try: return open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return False
log = lambda: open("/tmp/xdg/wayfire.log").read()
def switch(x):
    """something to draw: a workspace switch with its animation"""
    try: ipc("vswitch/set-workspace", {"x": x, "y": 0, "output-id": out})
    except (OSError, struct.error): pass
end = time.time() + 15
while time.time() < end and not glob.glob("/tmp/xdg/wayfire*.socket"): time.sleep(.1)
out = ipc("window-rules/list-outputs")[0]["id"]; switch(1); time.sleep(1); check(running() and "GPU reset" not in log(), "draws normally before the fault")
open("/tmp/xdg/lost", "w").close(); at = time.time(); switch(0)
while time.time() - at < 8 and running(): time.sleep(.02)
check("GPU reset" in log(), "wlroots noticed the lost context (its own path ran)")
check(not running(), f"the session ended ({time.time() - at:.1f} s after the fault)" if not running() else "the session ended: it still runs after 8 s, with a picture that can't change any more")
check("graphics context lost: ending the session" in log(), "the log names the reason")
sys.exit(1 if fails else 0)
P
status=$?
if [ $status = 0 ]; then wait $pid; code=$?; [ $code = 1 ] && ! grep -q "Segmentation fault" /tmp/xdg/wayfire.log && echo "PASS ended on purpose, not by a crash" || { echo "FAIL exit code $code"; status=1; }; fi
[ $status = 0 ] || grep -vE "^II|^DD" /tmp/xdg/wayfire.log | cut -c1-260 | head -40
kill $pid 2>/dev/null; exit $status
RUN
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --cpus 2 --user "$(id -u):$(id -g)" --device "$render" --group-add "$(stat -c %g "$render")" -e WLR_RENDERER=gles2 -e "WLR_RENDER_DRM_DEVICE=$render" -v "$root_dir:/workspace:ro" -v "$work:/work" appmage-shell-builder bash /work/run.sh
