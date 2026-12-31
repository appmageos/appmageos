# Run by headless.sh inside its container. See there.
import atexit, glob, json, os, socket, struct, subprocess, sys, time

RUN = "/tmp/xdg"
os.makedirs(RUN + "/home", exist_ok=True)
os.chmod(RUN, 0o700)
os.environ.update(XDG_RUNTIME_DIR=RUN, HOME=RUN + "/home", WAYFIRE_PLUGIN_PATH="/plugins")
PLUGIN = "" if os.environ.get("WITHOUT_PLUGIN") else " appmage-remote"
failures, finished, running = 0, False, []


def check(ok, what):
    global failures
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    failures += 0 if ok else 1


@atexit.register
def end():
    for process in reversed(running):
        process.kill()
    if failures or not finished or os.environ.get("VERBOSE"):
        for log in sorted(glob.glob(RUN + "/*.log")):
            print(f"--- {log}\n" + "".join(open(log).readlines()[-(400 if os.environ.get("VERBOSE") else 40):]))


def start(name, *command, **env):
    process = subprocess.Popen(command, stdout=open(f"{RUN}/{name}.log", "a"), stderr=subprocess.STDOUT, env={**os.environ, **env})
    running.append(process)
    return process


def stop(process):
    process.terminate()
    try:
        process.wait(8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    running.remove(process)


def until(test, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if test():
                return True
        except (KeyError, IndexError, StopIteration):
            pass
        time.sleep(0.1)
    return False


class Wayfire:
    def __init__(self, name, ini, **env):
        before = set(glob.glob(RUN + "/wayland-?"))
        self.ini = f"{RUN}/{name}.ini"
        open(self.ini, "w").write(ini)
        self.process = start(name, "wayfire", *(["-d"] if os.environ.get("VERBOSE") else []), "-c", self.ini, **env)
        until(lambda: set(glob.glob(RUN + "/wayland-?")) - before)
        self.display = os.path.basename((set(glob.glob(RUN + "/wayland-?")) - before).pop())
        self.socket = f"{RUN}/wayfire-{self.display}-.socket"
        until(lambda: os.path.exists(self.socket))

    def call(self, method, **data):
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(10)
        s.connect(self.socket)
        p = json.dumps({"method": method, "data": data}).encode()
        s.sendall(struct.pack("<I", len(p)) + p)
        n = struct.unpack("<I", s.recv(4))[0]
        b = b""
        while len(b) < n:
            b += s.recv(n - len(b))
        s.close()
        return json.loads(b)

    def windows(self):
        return {v["title"]: v for v in self.call("window-rules/list-views") if v.get("mapped") and v.get("role") == "toplevel"}

    def outputs(self):
        return {o["name"]: o for o in self.call("window-rules/list-outputs")}

    def run(self, name, *command):
        return start(name, *command, WAYLAND_DISPLAY=self.display)

    def shot(self, box):
        path = RUN + "/shot.ppm"
        subprocess.run(["grim", "-t", "ppm", "-g", "{x},{y} {width}x{height}".format(**{k: int(v) for k, v in box.items()}), path], check=True, env={**os.environ, "WAYLAND_DISPLAY": self.display})
        _, size, _, pixels = open(path, "rb").read().split(b"\n", 3)
        width, height = map(int, size.split())
        return width, height, lambda x, y: tuple(pixels[(y * width + x) * 3:(y * width + x) * 3 + 3])

    def stop(self):
        stop(self.process)
        for old in glob.glob(f"{RUN}/{self.display}*") + [self.socket]:
            if os.path.exists(old):
                os.unlink(old)


def bars(wayfire, title, *props, width=640, height=360):
    return wayfire.run("bars", "gst-launch-1.0", "-q", "videotestsrc", "pattern=smpte-rp-219", "!", f"video/x-raw,width={width},height={height},framerate=10/1",
                       "!", "waylandsink", "sync=false", *props)


# 1. Mirroring. The compositor under test runs in windows of another one, so what each of its monitors gets can be read.
# A compositor in a window can only have variable refresh on, and no refresh rate of its own.
# (the mirrored monitor's size, its rotation, the mirroring monitor's size)
for source, transform, screen in (((1280, 720), "normal", (1280, 720)), ((1280, 800), "normal", (1280, 720)), ((1280, 720), "normal", (1024, 768)),
                                  ((1720, 720), "normal", (1280, 720)), ((1280, 720), "90", (1280, 720)), ((1280, 720), "270", (1024, 768)),
                                  ((1280, 720), "180", (1280, 720))):
    what = f"{source[0]}x{source[1]} turned '{transform}' mirrored on {screen[0]}x{screen[1]}"
    outer = Wayfire("outer", "[core]\nplugins = ipc ipc-rules\nxwayland = false\nbackground_color = 0 0 1 1\n[output:HEADLESS-1]\nmode = 4000x2000@60000\n",
                    WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="1")
    ini = lambda second: (f"[core]\nplugins = ipc ipc-rules{PLUGIN}\nxwayland = false\nbackground_color = 0 0 0 1\n"
                          f"[output:WL-1]\nmode = {source[0]}x{source[1]}\ntransform = {transform}\nvrr = true\n[output:WL-2]\nmode = {second}\nvrr = true\n")
    inner = Wayfire("inner", ini(f"{screen[0]}x{screen[1]}"), WLR_BACKENDS="wayland", WLR_WL_OUTPUTS="2", WAYLAND_DISPLAY=outer.display)
    until(lambda: len(outer.windows()) == 2)
    shown = {title.split(" ")[-1]: view for title, view in outer.windows().items()}
    check(len(shown) == 2, f"{what}: both monitors are windows")
    for number, (view, size) in enumerate(zip((shown["WL-1"], shown["WL-2"]), (source, screen))):
        outer.call("window-rules/configure-view", id=view["id"], geometry={"x": number * 1900, "y": 0, "width": size[0], "height": size[1]})
    open(inner.ini, "w").write(ini("mirror WL-1"))
    until(lambda: list(inner.outputs()) == ["WL-1"])
    picture = bars(inner, "bars", "fullscreen=true")
    until(lambda: any(v["fullscreen"] for v in inner.windows().values()))
    time.sleep(2)
    box = lambda name: next(v["geometry"] for title, v in outer.windows().items() if title.endswith(name))
    upright = subprocess.run(["grim", "-t", "ppm", RUN + "/upright.ppm"], env={**os.environ, "WAYLAND_DISPLAY": inner.display}).returncode == 0
    _, size, _, pixels = open(RUN + "/upright.ppm", "rb").read().split(b"\n", 3)
    pw, ph = map(int, size.split())
    width, height, at = outer.shot(box("WL-2"))
    fit = min(width / pw, height / ph)
    left, top = (width - pw * fit) / 2, (height - ph * fit) / 2
    wrong, bars_seen = [], 0
    for i in range(1, 24):
        for j in range(1, 24):
            x, y = int(width * i / 24), int(height * j / 24)
            px, py = (x - left) / fit, (y - top) / fit
            if min(px, py, pw - px, ph - py) < -3:
                want, bars_seen = (0, 0, 0), bars_seen + 1
            elif min(px, py, pw - px, ph - py) < 3:
                continue  # an edge
            else:
                want = tuple(pixels[(int(py) * pw + int(px)) * 3:(int(py) * pw + int(px)) * 3 + 3])
            if any(abs(a - b) > 24 for a, b in zip(at(x, y), want)):
                wrong.append((x, y))
    check(upright and (width, height) == screen, f"{what}: read at its size ({width}x{height})")
    check(len(wrong) < 8, f"{what}: the picture keeps its shape, upright, with {bars_seen} spots of black around it ({len(wrong)} of 529 spots wrong)")
    check(inner.process.poll() is None, f"{what}: still running")
    stop(picture)
    inner.stop()
    outer.stop()

# 2. Windows go back to their monitor.
desk = Wayfire("desk", f"[core]\nplugins = ipc ipc-rules vswitch wm-actions{PLUGIN}\nxwayland = false\nvwidth = 2\nvheight = 1\n[output:HEADLESS-1]\nmode = 1920x1080@60000\n",
               WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="1")
INI = open(desk.ini).read()
desk.call("wayfire/create-headless-output", width=1280, height=720)
until(lambda: len(desk.outputs()) == 2)
second = next(name for name in desk.outputs() if name != "HEADLESS-1")


def switched(on):
    """The second monitor goes and comes back, by its connector."""
    open(desk.ini, "w").write(INI + (f"[output:{second}]\nmode = 1280x720@60000\n" if on else f"[output:{second}]\nmode = off\n"))
    check(until(lambda: (second in desk.outputs()) == on), f"{second} is {'on' if on else 'off'}")
    time.sleep(0.7)


def place(view):
    geometry = view["geometry"]
    return view["output-name"], round(geometry["x"]), round(geometry["y"]), geometry["width"], geometry["height"]


def view(id):
    return next(v for v in desk.call("window-rules/list-views") if v["id"] == id)


switched(True)
ids = []
for n in range(4):
    known = {v["id"] for v in desk.call("window-rules/list-views")}
    bars(desk, "w", width=300 + 20 * n, height=200)
    until(lambda: any(v.get("mapped") and v["id"] not in known for v in desk.call("window-rules/list-views")))
    ids.append(next(v["id"] for v in desk.call("window-rules/list-views") if v["id"] not in known and v.get("mapped")))
stays, first, last, moved = ids
number = desk.outputs()[second]["id"]
desk.call("window-rules/configure-view", id=stays, output_id=desk.outputs()["HEADLESS-1"]["id"], geometry={"x": 700, "y": 500, "width": 300, "height": 200})
for id, x, y in ((first, 40, 60), (last, 1680, 480), (moved, 300, 300)):
    desk.call("window-rules/configure-view", id=id, output_id=number, geometry={"x": x, "y": y, "width": 320, "height": 200})
time.sleep(0.5)
before = {id: place(view(id)) for id in ids}
check(all(before[id][0] == second for id in (first, last, moved)), f"three windows are on {second}, one of them on its second virtual desktop ({before})")
switched(False)
check(all(view(id)["output-name"] == "HEADLESS-1" for id in ids), "unplugged: every window is within reach on the other monitor")
switched(True)
check(until(lambda: all(place(view(id)) == before[id] for id in ids), 5), f"plugged in again: every window is at its place ({ {id: place(view(id)) for id in ids} })")
switched(False)
home = desk.outputs()["HEADLESS-1"]["id"]
desk.call("wayfire/create-headless-output", width=800, height=600)
until(lambda: len(desk.outputs()) == 2)
third = next(name for name in desk.outputs() if name not in ("HEADLESS-1", second))
desk.call("window-rules/configure-view", id=moved, output_id=desk.outputs()[third]["id"], geometry={"x": 10, "y": 10, "width": 320, "height": 200})
time.sleep(0.3)
switched(True)
check(until(lambda: all(place(view(id)) == before[id] for id in (first, last)), 5), "back again after a third monitor was plugged in")
check(view(moved)["output-name"] == third, "a window the person moved to another monitor meanwhile stays there")
desk.call("wayfire/destroy-headless-output", output=third)
until(lambda: third not in desk.outputs())
time.sleep(0.5)
switched(False)
desk.call("window-rules/close-view", id=first)
time.sleep(0.5)
switched(True)
check(until(lambda: place(view(last)) == before[last], 5), "a window closed meanwhile does no harm")
desk.call("wm-actions/set-fullscreen", view_id=last, state=True)
desk.call("window-rules/configure-view", id=stays, output_id=desk.outputs()[second]["id"], geometry={"x": 100, "y": 100, "width": 300, "height": 200})
time.sleep(0.7)
before = {id: place(view(id)) for id in (last, stays)}
switched(False)
switched(True)
check(until(lambda: view(last)["fullscreen"] and all(place(view(id)) == before[id] for id in before), 5), f"a full-screen window comes back as one ({before[last]}, now {place(view(last))})")
check(desk.process.poll() is None, "the compositor is still running")
desk.stop()

# A request with a fraction, null or a text for a number is answered with an error; it used to end the compositor, and the session.
if PLUGIN:
    odd = Wayfire("odd", f"[core]\nplugins = ipc ipc-rules{PLUGIN}\n", WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="1", WLR_LIBINPUT_NO_DEVICES="1")
    for method, good in (("set-view-geometry", {"id": 1, "x": 1, "y": 1, "width": 400, "height": 300, "margin": 8}), ("set-workspace", {"x": 0, "y": 0}),
                         ("configure-workspaces", {"width": 2, "height": 2}), ("focus-view", {"id": 1}), ("move-to-output", {"id": 1, "direction": "next"}),
                         ("place-next", {"appId": "a", "x": 1, "y": 1, "width": 400, "height": 300, "margin": 8, "ttlMs": 500})):
        for key in [k for k, v in good.items() if isinstance(v, int)]:
            for value in (0.5, None, "7"):
                try:
                    said = odd.call(f"appmage/{method}", **{**good, key: value}).get("error", "")
                except (OSError, struct.error):
                    said = "no answer"
                if odd.process.poll() is not None or key not in said:
                    check(False, f"{method} with {key} = {value!r} is refused ({said or 'taken'})")
                    odd = Wayfire("odd", open(odd.ini).read(), WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="1", WLR_LIBINPUT_NO_DEVICES="1") if odd.process.poll() is not None else odd
    check(odd.call("appmage/place-next", appId="a", relative=True, x=0.25, y=0, width=0.5, height=1.0).get("pending"), "shares of the screen are taken")
    check("ttlMs" in odd.call("appmage/place-next", appId="a", relative=True, x=0.25, y=0, width=0.5, height=1, ttlMs=0.5).get("error", ""), "but not for the time")
    check(odd.call("appmage/set-workspace", x=0, y=0).get("result") != "error" and odd.process.poll() is None, "whole numbers work as before")
    odd.stop()

# A remote viewer connects to a computer nobody has touched for a while: its screens sleep and have no picture.
nap = Wayfire("nap", f"[core]\nplugins = ipc ipc-rules idle{PLUGIN}\n[idle]\ndpms_timeout = 2\nscreensaver_timeout = -1\n",
              WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="2", WLR_LIBINPUT_NO_DEVICES="1")


def lit():
    out = subprocess.run(["wlr-randr", "--json"], capture_output=True, text=True, env={**os.environ, "WAYLAND_DISPLAY": nap.display})
    return [o["enabled"] for o in json.loads(out.stdout)]


check(until(lambda: lit() == [True, True]), "both screens are on")
check(until(lambda: lit() == [False, False], 15), f"both sleep after a while ({lit()})")
check(nap.call("appmage/wake-screens").get("result") == "ok", "the compositor takes the request to wake them")
check(until(lambda: lit() == [True, True], 1.5), f"both are on again ({lit()})")
check(until(lambda: lit() == [False, False], 15), "and sleep again when nobody comes")
nap.stop()
finished = True
sys.exit(1 if failures else 0)
