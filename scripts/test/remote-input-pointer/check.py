# Drives appmage-remote-inputd --move-pointer against a headless 1280x720 Wayfire and reads the
# pointer back with ipc-rules' window-rules/get_cursor_position. Run by headless.sh.
import glob, json, os, socket, struct, subprocess, sys

INPUTD = os.environ["INPUTD"]
failures = 0

def check(ok, what):
    global failures
    print(("PASS " if ok else "FAIL ") + what)
    failures += 0 if ok else 1

def cursor():
    path = glob.glob("/tmp/xdg/wayfire-*.socket")[0]
    s = socket.socket(socket.AF_UNIX)
    s.connect(path)
    p = json.dumps({"method": "window-rules/get_cursor_position", "data": {}}).encode()
    s.sendall(struct.pack("<I", len(p)) + p)
    n = struct.unpack("<I", s.recv(4))[0]
    b = b""
    while len(b) < n:
        b += s.recv(n - len(b))
    s.close()
    r = json.loads(b)
    if "pos" not in r:
        raise SystemExit(f"get-cursor-position answered {r}")
    return r["pos"]["x"], r["pos"]["y"]

def move(*args):
    return subprocess.run([INPUTD, "--move-pointer", *args], capture_output=True, text=True, timeout=10)

for x, y, want in (("0.5", "0.25", (640, 180)), ("1", "1", (1279, 719)), ("0", "0", (0, 0)), ("1", "1", (1279, 719))):
    r = move(x, y)
    check(r.returncode == 0 and json.loads(r.stdout)["pointer"] == {"x": float(x), "y": float(y)}, f"move {x},{y} exits 0 and reports it ({r.stderr.strip()})")
    px, py = cursor()
    check(abs(px - want[0]) <= 1 and abs(py - want[1]) <= 1, f"pointer at {want} after {x},{y} (read {px:.1f},{py:.1f})")

for bad in (("1.5", "0"), ("-0.1", "0"), ("nan", "0"), ("0.5x", "0"), ("", "0")):
    r = move(*bad)
    check(r.returncode == 2, f"refuses {bad!r} with exit 2")
check(cursor()[0] >= 1278, "a refused move leaves the pointer where it was")
r = subprocess.run([INPUTD, "--move-pointer", "1"], capture_output=True, text=True, timeout=10)
check(r.returncode == 2, "missing coordinate is a usage error")
sys.exit(1 if failures else 0)
