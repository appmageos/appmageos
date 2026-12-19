# TASK-880: drives a headless Wayfire that loaded appmage-remote over its IPC socket and checks
# workspace mirrors from output screenshots taken with the probe (ext-image-copy-capture). Run by
# scripts/test/mirror-plugin/headless.sh inside the shell builder.
#
# The scene: a 1280x720 output with a 2x1 workspace grid; a blue full-output background
# layer-shell surface (the desktop shell's wallpaper web view is one); on workspace 1 a red window
# (320x240 at 80,80) and a white window (480x320 at 560,320) that the mirrors are drawn over; on
# workspace 2 a green window (320x240 at 880,400 of that workspace) and a yellow shell surface (app id
# com.appmage.shell without the hosted-app title suffix, 320x240 at 80,80 of that workspace) that the
# overview does not list, so no windows-only picture may draw it either.
import glob, json, os, socket, struct, subprocess, sys, time, zlib

PROBE = os.environ.get("MIRROR_PROBE", "a11y-probe")
SHOTS = os.environ.get("MIRROR_SHOTS", "")
RED, GREEN, BLUE, WHITE, BLACK, YELLOW, MAGENTA = (255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 255), (0, 0, 0), (255, 255, 0), (255, 0, 255)
SHELL = "com.appmage.shell"


class Ipc:
    """One connection: mirrors belong to the client that made them and go when it disconnects."""

    def __init__(self, path):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.connect(path)

    def call(self, method, data):
        p = json.dumps({"method": method, "data": data}).encode()
        self.s.sendall(struct.pack("<I", len(p)) + p)
        n = struct.unpack("<I", self.recv(4))[0]
        return json.loads(self.recv(n))

    def recv(self, n):
        b = b""
        while len(b) < n:
            chunk = self.s.recv(n - len(b))
            if not chunk:
                raise RuntimeError("IPC closed")
            b += chunk
        return b


socks = []
for _ in range(50):
    socks = glob.glob("/tmp/xdg/wayfire-*.socket")
    if socks:
        break
    time.sleep(0.2)
if not socks:
    sys.exit("no Wayfire IPC socket")
ipc = Ipc(socks[0])
failures = []


def expect(label, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + label + ("" if ok or not detail else f" ({detail})"))
    if not ok:
        failures.append(label)


display = next((os.path.basename(p) for p in sorted(glob.glob("/tmp/xdg/wayland-*")) if not p.endswith(".lock")), None)
env = dict(os.environ, WAYLAND_DISPLAY=display or "wayland-1")
clients = [subprocess.Popen([PROBE, "layer", "0000ff"], env=env)]
clients += [subprocess.Popen([PROBE, "window", t, c, str(w), str(h)], env=env)
            for t, c, w, h in (("red", "ff0000", 320, 240), ("white", "ffffff", 480, 320), ("green", "00ff00", 320, 240), (SHELL, "ffff00", 320, 240))]


def view_ids():
    return {v["title"]: v["id"] for v in ipc.call("window-rules/list-views", {}) if v.get("title") in ("red", "white", "green", SHELL)}


views = {}
for _ in range(50):
    views = view_ids()
    if len(views) == 4:
        break
    time.sleep(0.2)
if len(views) != 4:
    for c in clients:
        c.kill()
    sys.exit(f"test windows did not map: {views}")
time.sleep(0.5)
# Geometry is relative to the current workspace: x 1280 and beyond is the second workspace.
for title, (x, y, w, h) in (("red", (80, 80, 320, 240)), ("white", (560, 320, 480, 320)), ("green", (1280 + 880, 400, 320, 240)), (SHELL, (1280 + 80, 80, 320, 240))):
    ipc.call("window-rules/configure-view", {"id": views[title], "geometry": {"x": x, "y": y, "width": w, "height": h}})
ipc.call("window-rules/focus-view", {"id": views["white"]})
time.sleep(0.3)


def png(name, w, h, rgb):
    raw = b"".join(b"\x00" + rgb[y * w * 3:(y + 1) * w * 3] for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    with open(os.path.join(SHOTS, name + ".png"), "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def shot(name, wait=0.6):
    time.sleep(wait)  # mirrors re-render on their own tick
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
    px = shot("0-plain")
    expect_px("plain screen: the background layer surface", px, [(640, 40), (40, 600)], BLUE)
    expect_px("plain screen: red window", px, [(240, 200)], RED)
    expect_px("plain screen: white window", px, [(800, 480)], WHITE)

    # The mirror rect lies inside the white window: 320x180 at (640,400), a quarter of the output.
    rect = {"x": 640, "y": 400, "width": 320, "height": 180}
    r = ipc.call("appmage/mirror-set", {"id": "t:ws0", "workspace": {"x": 0, "y": 0}, "rect": rect, "windowsOnly": True, "fps": 30})
    expect("a windows-only workspace mirror is accepted", r.get("result") == "ok", r)
    px = shot("1-ws1-windows-only")
    # red (80..400, 80..320) / 4 -> (660..740, 420..480)
    expect_px("windows only: this workspace's red window, at its place", px, [(700, 450)], RED)
    expect_px("windows only: no background layer surface, what is underneath shows", px, [(900, 540), (800, 560)], WHITE)

    r = ipc.call("appmage/mirror-set", {"id": "t:ws1", "workspace": {"x": 1, "y": 0}, "rect": rect, "windowsOnly": True, "fps": 30})
    ipc.call("appmage/mirror-remove", {"id": "t:ws0"})
    px = shot("2-ws2-windows-only")
    # green (880..1200, 400..640) / 4 -> (860..940, 500..560)
    expect_px("windows only, other workspace: its green window at its place", px, [(900, 530)], GREEN)
    expect_px("windows only, other workspace: no window of the current one", px, [(700, 450)], WHITE)
    # the yellow shell surface (80..400, 80..320) / 4 -> (660..740, 420..480): same place, must stay white
    expect_px("windows only: a shell surface the overview does not list is not drawn", px, [(680, 430), (730, 470)], WHITE)
    ipc.call("appmage/mirror-remove", {"id": "t:ws1"})

    r = ipc.call("appmage/mirror-set", {"id": "t:full", "workspace": {"x": 0, "y": 0}, "rect": rect, "fps": 30})
    px = shot("3-ws1-full")
    expect_px("a full workspace mirror still draws the background surface", px, [(900, 540)], BLUE)
    expect_px("a full workspace mirror still draws the window", px, [(700, 450)], RED)
    ipc.call("appmage/mirror-remove", {"id": "t:full"})

    targets = ipc.call("appmage/get-workspaces", {}).get("targets", [])
    expect("two workspace targets", len(targets) == 2, targets)
    area = targets[0].get("workarea") if targets else None
    expect("each target reports the compositor's work area", area == {"x": 0, "y": 0, "width": 1280, "height": 720}, area)
    modes = targets[0].get("mirrorModes") if targets else None
    expect("each target names the picture modes it offers", modes == ["windowsOnly", "desktop"], modes)
    second = [w.get("title") for w in (targets[1].get("windows", []) if len(targets) > 1 else [])]
    expect("the second workspace lists its window", second == ["green"], second)

    # Desktop pictures: the shell background shows only the current workspace's desktop, so another workspace's
    # desktop is the picture taken as it was left. Here the background turns magenta after leaving workspace 1.
    r = ipc.call("appmage/mirror-set", {"id": "t:d1", "workspace": {"x": 1, "y": 0}, "rect": rect, "desktop": True})
    expect("no desktop picture of a workspace never left", "error" in r, r)
    r = ipc.call("appmage/mirror-set", {"id": "t:both", "workspace": {"x": 0, "y": 0}, "rect": rect, "desktop": True, "windowsOnly": True})
    expect("desktop and windowsOnly exclude each other", "error" in r, r)
    r = ipc.call("appmage/mirror-set", {"id": "t:d0", "workspace": {"x": 0, "y": 0}, "rect": rect, "desktop": True, "fps": 30})
    px = shot("4-ws1-desktop-live")
    expect("the current desktop is live", r.get("result") == "ok", r)
    expect_px("a desktop picture has the background and no windows", px, [(700, 450), (900, 540)], BLUE)
    ipc.call("appmage/mirror-remove", {"id": "t:d0"})

    ipc.call("appmage/set-workspace", {"x": 1, "y": 0})
    time.sleep(0.4)
    clients[0].kill()
    clients[0] = subprocess.Popen([PROBE, "layer", "ff00ff"], env=env)
    time.sleep(1.0)
    px = shot("5-ws2-plain")
    expect_px("the background moved on (magenta) on workspace 2", px, [(40, 600)], MAGENTA)
    r = ipc.call("appmage/mirror-set", {"id": "t:d0", "workspace": {"x": 0, "y": 0}, "rect": rect, "desktop": True})
    px = shot("6-ws1-desktop-picture")
    expect("workspace 1's desktop picture is offered after leaving it", r.get("result") == "ok", r)
    expect_px("workspace 1's desktop as it was left (blue), not the live magenta one", px, [(700, 450), (900, 540)], BLUE)
    ipc.call("appmage/mirror-remove", {"id": "t:d0"})
    r = ipc.call("appmage/mirror-set", {"id": "t:d1", "workspace": {"x": 1, "y": 0}, "rect": rect, "desktop": True, "fps": 30})
    px = shot("7-ws2-desktop-live")
    expect_px("the current workspace's desktop is live (magenta)", px, [(700, 450), (900, 540)], MAGENTA)
    ipc.call("appmage/mirror-remove", {"id": "t:d1"})

    # The overview's current card: a desktop picture set after a window's mirror on the same spot stays under it.
    ipc.call("appmage/mirror-set", {"id": "t:win", "view": views["red"], "rect": rect, "fps": 30})
    ipc.call("appmage/mirror-set", {"id": "t:d1", "workspace": {"x": 1, "y": 0}, "rect": rect, "desktop": True, "fps": 30})
    px = shot("8-window-over-desktop")
    # red 320x240 fitted into 320x180 -> 240x180 centred: x 680..920
    expect_px("a window mirror stays above a desktop picture added after it", px, [(800, 490)], RED)
    expect_px("the desktop picture shows beside the window", px, [(655, 490)], MAGENTA)
    ipc.call("appmage/mirror-remove", {"id": "t:win"})
    ipc.call("appmage/mirror-remove", {"id": "t:d1"})

    # The overview switches the real workspace on every move without vswitch's slide (instant); other callers
    # keep the animation. Now on workspace 2; the red window (80..400, 80..320) is on workspace 1.
    r = ipc.call("appmage/set-workspace", {"x": 0, "y": 0, "instant": True})
    px = shot("9-instant-switch", wait=0.08)
    expect("an instant switch is accepted", "error" not in r, r)
    expect_px("an instant switch shows the new workspace at once, no slide", px, [(240, 200), (120, 300)], RED)
    ipc.call("appmage/set-workspace", {"x": 1, "y": 0})
    px = shot("10-animated-switch", wait=0.08)
    # green (880..1200, 400..640 of workspace 2) is not in place yet while the workspaces slide
    expect("without instant the switch still animates (vswitch is mid-slide)", not near(px(1000, 520), GREEN), px(1000, 520))
    time.sleep(0.6)
    targets = ipc.call("appmage/get-workspaces", {})
    expect("the state names the active output", targets.get("activeOutput") == "HEADLESS-1", targets.get("activeOutput"))

    # Placing the same workspace picture again only moves it (the overview places every picture on every move).
    first = ipc.call("appmage/mirror-set", {"id": "t:same", "workspace": {"x": 0, "y": 0}, "windowsOnly": True, "rect": rect})
    again = ipc.call("appmage/mirror-set", {"id": "t:same", "workspace": {"x": 0, "y": 0}, "windowsOnly": True, "rect": dict(rect, x=600)})
    other = ipc.call("appmage/mirror-set", {"id": "t:same", "workspace": {"x": 1, "y": 0}, "windowsOnly": True, "rect": rect})
    expect("the same workspace picture placed again is moved, not made anew", "sourceWidth" in first and "sourceWidth" not in again, [first, again])
    expect("another workspace on the same id is a new picture", "sourceWidth" in other, other)
    ipc.call("appmage/mirror-remove", {"id": "t:same"})

    # Window changes reach appmage/subscribe subscribers (the session's state cache follows them).
    sub = Ipc(socks[0])
    sub.call("appmage/subscribe", {})
    sub.s.settimeout(3)
    extra = subprocess.Popen([PROBE, "window", "late", "808080", "200", "150"], env=env)
    clients.append(extra)
    got = []
    try:
        while "appmage/windows-changed#" not in got:
            n = struct.unpack("<I", sub.recv(4))[0]
            got.append(json.loads(sub.recv(n)).get("event"))
    except (socket.timeout, RuntimeError):
        pass
    expect("a window opening is announced to subscribers", "appmage/windows-changed#" in got, got)
    got = []
    extra.kill()
    try:
        while "appmage/windows-changed#" not in got:
            n = struct.unpack("<I", sub.recv(4))[0]
            got.append(json.loads(sub.recv(n)).get("event"))
    except (socket.timeout, RuntimeError):
        pass
    expect("a window closing is announced to subscribers", "appmage/windows-changed#" in got, got)
finally:
    for c in clients:
        c.kill()

sys.exit(1 if failures else 0)
