#!/usr/bin/env bash
# A program that stops reading for a while keeps its connection to the compositor (client-queue.hpp).
# Headless Wayfire with our plugin; a bare client asks for 20,000 replies, reads nothing for two seconds,
# then reads them all. Run with `just test-slow-client`.
#   --plugin-ref <git-ref>   test the plugin as it was at that ref (to show that the check fails on an older plugin)
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"; plugin_ref=""
while [ $# -gt 0 ]; do case "$1" in --plugin-ref) plugin_ref="${2:?--plugin-ref needs a git ref}"; shift 2 ;; *) echo "unknown argument: $1" >&2; exit 2 ;; esac; done
base="${APPMAGE_TEST_TMP:-$root_dir/.runtime/tmp}"; mkdir -p "$base"; work="$(mktemp -d -p "$base" appmage-slow-client.XXXXXX)"; trap 'rm -rf "$work"' EXIT; mkdir "$work/src"
if [ -n "$plugin_ref" ]; then git -C "$root_dir" archive "$plugin_ref" subsystems/wayfire-remote | tar -x -C "$work/src" --strip-components=2; echo "testing the plugin source from $plugin_ref"
else cp -r "$root_dir/subsystems/wayfire-remote/." "$work/src"; rm -rf "$work/src/build"; fi
printf '[core]\nplugins = ipc appmage-remote\n[output:HEADLESS-1]\nmode = 1280x720@60000\n' > "$work/wf.ini"
cat > "$work/client.py" <<'PY'
import glob, os, socket, struct, sys, time
N = 20000   # 24 bytes of answers each: more than the socket holds plus 4 KB, less than 1 MB
end = time.time() + 20
while time.time() < end and not (glob.glob("/tmp/xdg/wayland-?") and glob.glob("/tmp/xdg/wayfire*.socket")): time.sleep(.05)
s = socket.socket(socket.AF_UNIX); s.connect(glob.glob("/tmp/xdg/wayland-?")[0]); s.settimeout(10)
try:
    # wl_display.sync(new_id): object 1, opcode 0, 12 bytes
    for start in range(0, N, 500): s.sendall(b"".join(struct.pack("<III", 1, 12 << 16, 2 + i) for i in range(start, start + 500)))
    time.sleep(2)
    data = b""; done = 0
    while done < N:
        part = s.recv(1 << 16)
        if not part: break
        data += part
        while len(data) >= 8:
            obj, word = struct.unpack("<II", data[:8]); size = word >> 16
            if len(data) < size: break
            done += obj != 1 and (word & 0xffff) == 0; data = data[size:]
except OSError as error:
    print("FAIL the compositor closed the connection of a slow program:", error); sys.exit(1)
print(("PASS" if done == N else "FAIL"), f"a program that read nothing for 2 s got {done} of {N} answers"); sys.exit(done != N)
PY
cat > "$work/run.sh" <<'RUN'
set -u
meson setup /work/build /work/src >/dev/null && meson compile -j 2 -C /work/build appmage-remote > /work/compile.log 2>&1 || { tail -30 /work/compile.log; exit 1; }
mkdir -p /tmp/xdg/plugins && chmod 700 /tmp/xdg; cp /work/build/libappmage-remote.so /tmp/xdg/plugins/
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_RENDERER=pixman WAYFIRE_PLUGIN_PATH=/tmp/xdg/plugins
wayfire -c /work/wf.ini > /tmp/xdg/wayfire.log 2>&1 & pid=$!
python3 /work/client.py; status=$?
grep -q "appmage-remote" /tmp/xdg/wayfire.log && grep -iE "error.*appmage-remote|failed.*appmage-remote" /tmp/xdg/wayfire.log && status=1
grep -E "too big for buffer|client communication" /tmp/xdg/wayfire.log
kill -0 $pid 2>/dev/null || { echo "FAIL the compositor ended"; tail -20 /tmp/xdg/wayfire.log; status=1; }
kill $pid 2>/dev/null; exit $status
RUN
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --cpus "${APPMAGE_TEST_CPUS:-2}" --user "$(id -u):$(id -g)" -v "$work:/work" appmage-shell-builder bash /work/run.sh
