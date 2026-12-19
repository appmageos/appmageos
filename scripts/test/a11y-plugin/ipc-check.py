# TASK-660: drives a headless Wayfire that loaded appmage-a11y over its IPC socket and checks
# every answer, then what the magnifier actually shows, from output screenshots taken with
# a11y-probe (ext-image-copy-capture). Run by scripts/test/a11y-plugin/headless.sh inside the
# shell builder; needs the ipc, stipc (pointer) and ipc-rules (windows, focus) plugins.
#
# The scene: a 1280x720 output, background #202020, window "red" (320x240 at 80,80) and window
# "blue" (320x240 at 880,400).
import glob, json, os, socket, struct, subprocess, sys, time, zlib

PROBE = os.environ.get("A11Y_PROBE", "a11y-probe")
SHOTS = os.environ.get("A11Y_SHOTS", "")
RED, BLUE, BG, AMBER = (255, 0, 0), (0, 0, 255), (0x20, 0x20, 0x20), (255, 199, 0)

def call(path, method, data):
    s = socket.socket(socket.AF_UNIX)
    s.connect(path)
    p = json.dumps({"method": method, "data": data}).encode()
    s.sendall(struct.pack("<I", len(p)) + p)
    n = struct.unpack("<I", s.recv(4))[0]
    b = b""
    while len(b) < n:
        b += s.recv(n - len(b))
    s.close()
    return json.loads(b)

socks = []
for _ in range(50):
    socks = glob.glob("/tmp/xdg/wayfire-*.socket")
    if socks:
        break
    time.sleep(0.2)
if not socks:
    sys.exit("no Wayfire IPC socket")
path = socks[0]
failures = []
def expect(label, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + label + ("" if ok or not detail else f" ({detail})"))
    if not ok:
        failures.append(label)

# ---- IPC ----
state = call(path, "appmage-a11y/get-state", {})
expect("starts at zoom 1 with no filter", state.get("zoom") == 1 and state.get("filter") == "none")
expect("lists the colour filters", {"invert", "grayscale", "deuteranopia", "protanopia", "tritanopia"} <= set(state.get("filters", [])))
expect("starts following the pointer, full screen", state.get("follow") == "pointer" and state.get("mode") == "full", state)
state = call(path, "appmage-a11y/set", {"zoom": 3, "filter": "deuteranopia"})
expect("takes zoom and filter", state.get("zoom") == 3 and state.get("filter") == "deuteranopia")
time.sleep(1)  # a few frames through both post hooks
expect("refuses an unknown filter", "error" in call(path, "appmage-a11y/set", {"filter": "nope"}))
expect("refuses a zoom that is not a number", "error" in call(path, "appmage-a11y/set", {"zoom": "x"}))
expect("refuses an unknown follow", "error" in call(path, "appmage-a11y/set", {"follow": "eyes"}))
expect("refuses an unknown mode", "error" in call(path, "appmage-a11y/set", {"mode": "fish-eye"}))
expect("refuses a lensSize that is not a number", "error" in call(path, "appmage-a11y/set", {"lensSize": "big"}))
expect("refuses a center without x and y", "error" in call(path, "appmage-a11y/set", {"center": {"x": 3}}))
expect("a refused request changes nothing", call(path, "appmage-a11y/set", {"mode": "lens", "follow": "eyes"}).get("error") is not None
       and call(path, "appmage-a11y/get-state", {}).get("mode") == "full")
expect("clamps zoom to 20", call(path, "appmage-a11y/set", {"zoom": 99}).get("zoom") == 20)
expect("clamps lensSize", call(path, "appmage-a11y/set", {"lensSize": 5}).get("lensSize") == 100)
state = call(path, "appmage-a11y/set", {"zoom": 1, "filter": "none", "lensSize": 400})
time.sleep(1)
expect("turns both off", state.get("zoom") == 1 and state.get("filter") == "none")

# ---- the scene ----
display = next((os.path.basename(p) for p in sorted(glob.glob("/tmp/xdg/wayland-*")) if not p.endswith(".lock")), None)
env = dict(os.environ, WAYLAND_DISPLAY=display or "wayland-1")
clients = [subprocess.Popen([PROBE, "window", t, c, "320", "240"], env=env) for t, c in (("red", "ff0000"), ("blue", "0000ff"))]

def view_ids():
    views = {}
    for v in call(path, "window-rules/list-views", {}):
        if v.get("title") in ("red", "blue"):
            views[v["title"]] = v["id"]
    return views

views = {}
for _ in range(50):
    views = view_ids()
    if len(views) == 2:
        break
    time.sleep(0.2)
if len(views) != 2:
    for c in clients:
        c.kill()
    sys.exit(f"test windows did not map: {views}")
time.sleep(0.5)  # let both map (and the blue one take focus) before moving them
for title, (x, y) in (("red", (80, 80)), ("blue", (880, 400))):
    call(path, "window-rules/configure-view", {"id": views[title], "geometry": {"x": x, "y": y, "width": 320, "height": 240}})

def pointer(x, y):
    r = call(path, "stipc/move_cursor", {"x": x, "y": y})
    if r.get("result") != "ok":
        sys.exit(f"stipc/move_cursor failed: {r}")

def focus(title):
    call(path, "window-rules/focus-view", {"id": views[title]})

def png(name, w, h, rgb):
    raw = b"".join(b"\x00" + rgb[y * w * 3:(y + 1) * w * 3] for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    with open(os.path.join(SHOTS, name + ".png"), "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))

def shot(name):
    time.sleep(0.6)  # the zoom animation is 200 ms
    out = f"/tmp/xdg/{name}.ppm"
    subprocess.run([PROBE, "shot", out], env=env, check=True, timeout=10)
    data = open(out, "rb").read()
    header = data.split(b"\n", 3)
    w, h = map(int, header[1].split())
    rgb = header[3]
    if SHOTS:
        png(name, w, h, rgb)
    def px(x, y):
        i = (y * w + x) * 3
        return tuple(rgb[i:i + 3])
    return px

def near(a, b, tol=40):
    return all(abs(x - y) <= tol for x, y in zip(a, b))

def expect_px(label, px, points, colour):
    bad = [(p, px(*p)) for p in points if not near(px(*p), colour)]
    expect(label, not bad, f"expected {colour}, got {bad[:3]}")

try:
    # Unzoomed: the scene is where it was put.
    pointer(640, 650)
    px = shot("0-plain")
    expect_px("plain screen: red window", px, [(240, 200)], RED)
    expect_px("plain screen: blue window", px, [(1040, 520)], BLUE)
    expect_px("plain screen: background", px, [(640, 300)], BG)

    # Full screen magnifier around the pointer (as before).
    pointer(390, 200)
    call(path, "appmage-a11y/set", {"zoom": 4, "mode": "full", "follow": "pointer"})
    px = shot("1-full-pointer")
    expect_px("full zoom: the pointer's spot stays under it, red magnified around it", px, [(370, 200), (300, 120)], RED)
    expect_px("full zoom: the blue window is out of view", px, [(1040, 520), (1200, 650)], BG)

    # Lens: the screen stays as it is, a bordered square around the pointer is magnified.
    state = call(path, "appmage-a11y/set", {"zoom": 4, "mode": "lens", "lensSize": 200})
    expect("takes mode lens and lensSize", state.get("mode") == "lens" and state.get("lensSize") == 200, state)
    px = shot("2-lens")
    expect_px("lens: the rest of the screen is unchanged (blue window)", px, [(1040, 520), (900, 420)], BLUE)
    expect_px("lens: the rest of the screen is unchanged (background)", px, [(640, 300), (40, 600)], BG)
    expect_px("lens: magnified red reaches past the window's real edge", px, [(420, 200), (410, 150)], RED)
    expect_px("lens: background beyond the magnified edge", px, [(470, 200)], BG)
    expect_px("lens: amber border around the square", px, [(288, 200), (492, 200), (390, 98), (390, 302)], AMBER)
    expect_px("lens: unchanged just outside the border", px, [(520, 200)], BG)

    # Focus: the focused window is centred; the pointer moving takes over again.
    focus("blue")  # before following focus: which window mapped last is a race
    call(path, "appmage-a11y/set", {"mode": "full", "follow": "focus"})
    pointer(640, 650)  # over the background, not on either window
    focus("red")
    px = shot("3-focus-red")
    expect_px("focus: the newly focused red window fills the magnified view", px, [(640, 360), (40, 40), (1240, 680), (40, 680)], RED)
    focus("blue")
    px = shot("4-focus-blue")
    expect_px("focus: switching focus centres the blue window", px, [(640, 360), (40, 40), (1240, 680)], BLUE)
    pointer(1040, 520)  # onto the blue window
    px = shot("5-pointer-moved")
    expect_px("focus: once the pointer moves the magnifier follows it again", px, [(1030, 510)], BLUE)
    expect("the centred point is dropped once the pointer moves", call(path, "appmage-a11y/get-state", {}).get("center") is None)

    # A centred point (the text caret) over IPC, until the pointer moves.
    state = call(path, "appmage-a11y/set", {"center": {"x": 240, "y": 200}})
    expect("takes a centred point in focus mode", state.get("center") == {"x": 240, "y": 200}, state)
    px = shot("6-caret")
    expect_px("caret: the point sent is centred", px, [(640, 360), (40, 40), (1240, 680)], RED)
    pointer(1050, 530)
    px = shot("7-caret-pointer-moved")
    expect_px("caret: the pointer moving takes over again", px, [(1040, 520)], BLUE)

    # Clicking a window to focus it does not move the view: blue has focus, focus red with the
    # pointer over it, as a click would.
    pointer(240, 200)
    focus("red")  # the pointer is over red: as if it was clicked
    expect("a focus change under the pointer is not centred", call(path, "appmage-a11y/get-state", {}).get("center") is None)

    # In pointer mode a centred point is ignored.
    call(path, "appmage-a11y/set", {"follow": "pointer"})
    state = call(path, "appmage-a11y/set", {"center": {"x": 1040, "y": 520}})
    expect("pointer mode ignores a centred point", state.get("center") is None, state)
    call(path, "appmage-a11y/set", {"zoom": 1, "mode": "full", "follow": "pointer"})
finally:
    for c in clients:
        c.kill()

sys.exit(1 if failures else 0)
