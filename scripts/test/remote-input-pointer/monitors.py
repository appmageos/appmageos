# The input broker of a remote session with several monitors: a click lands where it was made in the picture
# of the monitor being viewed, for each arrangement, scale and rotation, and never on another monitor when that
# one is unplugged. Run by headless.sh.
import glob, json, os, socket, struct, subprocess, sys, threading, time

INPUTD = os.environ["INPUTD"]
RUN = os.environ["XDG_RUNTIME_DIR"]
SESSION = "/run/appmage/remote-sessions/test"
failures = 0

# name: ([(mode, position, scale, transform)], [(viewed output, its x, y, width, height in the layout)])
ARRANGEMENTS = {
    "side by side, two sizes": ([("1920x1080", "0,0", 1, "normal"), ("1366x768", "1920,0", 1, "normal")],
                                [(1, 0, 0, 1920, 1080), (2, 1920, 0, 1366, 768)]),
    "second left of the main": ([("1366x768", "0,0", 1, "normal"), ("1920x1080", "-1920,0", 1, "normal")],
                                [(1, 0, 0, 1366, 768), (2, -1920, 0, 1920, 1080)]),
    "second above the main": ([("1366x768", "0,0", 1, "normal"), ("2560x1440", "-300,-1440", 1, "normal")],
                              [(1, 0, 0, 1366, 768), (2, -300, -1440, 2560, 1440)]),
    "two scales": ([("1920x1080", "0,0", 1.25, "normal"), ("3840x2160", "1536,0", 2, "normal")],
                   [(1, 0, 0, 1536, 864), (2, 1536, 0, 1920, 1080)]),
    "second upright": ([("1920x1080", "0,0", 1, "normal"), ("1920x1080", "1920,0", 1, "90")],
                       [(1, 0, 0, 1920, 1080), (2, 1920, 0, 1080, 1920)]),
    "main rotated, scaled": ([("2560x1440", "0,0", 1.5, "270"), ("5120x1440", "960,200", 1, "normal")],
                             [(1, 0, 0, 960, 1706.67), (2, 960, 200, 5120, 1440)]),
    "three": ([("1366x768", "0,0", 1, "normal"), ("1920x1080", "1366,0", 1, "180"), ("3440x1440", "0,1080", 1, "normal")],
              [(1, 0, 0, 1366, 768), (2, 1366, 0, 1920, 1080), (3, 0, 1080, 3440, 1440)]),
    "mirrored panels": ([("1920x1080", "0,0", 1, "flipped"), ("1920x1080", "1920,0", 1, "90_flipped"),
                         ("1920x1080", "3000,0", 1, "180_flipped"), ("1920x1080", "4920,0", 1, "270_flipped")],
                        [(1, 0, 0, 1920, 1080), (2, 1920, 0, 1080, 1920), (3, 3000, 0, 1920, 1080), (4, 4920, 0, 1080, 1920)]),
}


def check(ok, what):
    global failures
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    failures += 0 if ok else 1


def ipc(method, data=None):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(10)
    s.connect(glob.glob(RUN + "/wayfire-*.socket")[0])
    p = json.dumps({"method": method, "data": data or {}}).encode()
    s.sendall(struct.pack("<I", len(p)) + p)
    n = struct.unpack("<I", s.recv(4))[0]
    b = b""
    while len(b) < n:
        b += s.recv(n - len(b))
    s.close()
    return json.loads(b)


def until(test, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        if test():
            return True
        time.sleep(0.05)
    return False


def cursor():
    pos = ipc("window-rules/get_cursor_position")["pos"]
    return pos["x"], pos["y"]


class Session:
    def __init__(self, outputs):
        for old in glob.glob(RUN + "/way*") + glob.glob(SESSION + "/input.sock"):
            os.unlink(old)
        os.environ["WLR_HEADLESS_OUTPUTS"] = str(len(outputs))
        with open(RUN + "/wf.ini", "w") as f:
            f.write("[core]\nplugins = ipc ipc-rules\n")
            for i, (mode, position, scale, transform) in enumerate(outputs, 1):
                f.write(f"\n[output:HEADLESS-{i}]\nmode = {mode}@60000\nposition = {position}\nscale = {scale}\ntransform = {transform}\n")
        self.log = open(RUN + "/wayfire.log", "w")
        self.wayfire = subprocess.Popen(["wayfire", "-c", RUN + "/wf.ini"], stdout=self.log, stderr=subprocess.STDOUT)
        until(lambda: glob.glob(RUN + "/wayfire-*.socket"))
        os.environ["WAYLAND_DISPLAY"] = next(os.path.basename(p) for p in glob.glob(RUN + "/wayland-*") if not p.endswith(".lock"))
        os.makedirs(SESSION, exist_ok=True)
        self.broker = subprocess.Popen([INPUTD, "test"])
        until(lambda: os.path.exists(SESSION + "/input.sock"))
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.connect(SESSION + "/input.sock")

    def send(self, **message):
        self.socket.sendall((json.dumps(message) + "\n").encode())

    def point(self, x, y):
        self.send(type="pointer-motion-absolute", normalizedX=x, normalizedY=y)

    def close(self):
        self.socket.close()
        for process in (self.broker, self.wayfire):
            process.terminate()
            process.wait(10)


def near(want, within=1.5):
    return lambda: all(abs(a - b) <= within for a, b in zip(cursor(), want))


for name, (outputs, viewed) in ARRANGEMENTS.items():
    session = Session(outputs)
    for number, x, y, width, height in viewed:
        session.send(type="pointer-output", name=f"HEADLESS-{number}")
        for fx, fy in ((0.5, 0.5), (0, 0), (0.25, 0.75), (1, 1)):
            session.point(fx, fy)
            want = (x + fx * width - (fx == 1), y + fy * height - (fy == 1))
            check(until(near(want), 2), f"{name}, viewing HEADLESS-{number}: {fx},{fy} of the picture is {want} (read {cursor()})")
        session.point(0.5, 0.5)
        session.send(type="pointer-motion-relative", dx=60, dy=-30)
        want = (x + width / 2 + 60, y + height / 2 - 30)
        check(until(near(want), 2), f"{name}, viewing HEADLESS-{number}: a step to the right and up goes there (read {cursor()})")
    # A phone's touchpad moves the pointer by steps; it stays in the picture that is shown.
    number, x, y, width, height = viewed[0]
    session.send(type="pointer-output", name=f"HEADLESS-{number}")
    for dx, dy in ((4000, 0), (0, 4000), (-4000, 0), (-4000, 0), (0, -4000), (0, -4000)):
        session.send(type="pointer-motion-relative", dx=dx, dy=dy)
    check(until(near((x, y)), 2), f"{name}: steps stop at the edge of the viewed monitor (read {cursor()})")
    session.close()

# Unplugging the viewed monitor, then another one.
session = Session([("1920x1080", "0,0", 1, "normal")])
watch = subprocess.Popen([INPUTD, "--watch-monitors"], stdout=subprocess.PIPE, text=True)


lines = []
threading.Thread(target=lambda: [lines.append(json.loads(line)) for line in watch.stdout], daemon=True).start()


def told():
    return {m["name"]: (m["width"], m["height"], m["transform"]) for m in lines[-1]} if lines else {}


check(until(lambda: told() == {"HEADLESS-1": (1920, 1080, 0)}, 5), "the monitors are told at once")
second = ipc("wayfire/create-headless-output", {"width": 1280, "height": 720})["output"]["name"]
check(until(lambda: second in told()), f"{second} plugged in is told")
session.send(type="pointer-output", name=second)
session.point(0.5, 0.5)
check(until(near((1920 + 640, 360)), 2), f"a monitor plugged in later can be controlled (read {cursor()})")
third = ipc("wayfire/create-headless-output", {"width": 1280, "height": 720})["output"]["name"]
ipc("wayfire/destroy-headless-output", {"output": third})
session.point(0.25, 0.5)
check(until(near((1920 + 320, 360)), 2), f"unplugging another monitor changes nothing (read {cursor()})")
ipc("wayfire/destroy-headless-output", {"output": second})
time.sleep(0.5)
check(until(lambda: second not in told()), f"{second} unplugged is told")
before = cursor()
session.point(0.1, 0.1)
session.send(type="pointer-motion-relative", dx=50, dy=50)
time.sleep(0.5)
check(cursor() == before, f"nothing moves until the next monitor is named (read {cursor()}, was {before})")
session.send(type="pointer-output", name="HEADLESS-1")
session.point(0.1, 0.1)
check(until(near((192, 108)), 2), f"then the pointer is on the monitor shown now (read {cursor()})")
check(session.broker.poll() is None and session.wayfire.poll() is None, "the broker and the compositor are still running")
watch.terminate()
session.close()
sys.exit(1 if failures else 0)
