# A phone as the touchpad: writes what the streaming worker writes to appmage-remote-inputd's
# socket and checks what a window gets, in a headless 1280x720 Wayfire. Run by inside.sh.
import glob, json, os, socket, struct, subprocess, sys, time

INPUTD = os.environ["INPUTD"]
SOCKET = "/run/appmage/remote-sessions/touchpad-test/input.sock"
failures = 0


def check(ok, what, detail=""):
    global failures
    print(("PASS " if ok else "FAIL ") + what + ("" if ok else f"  {detail}"))
    failures += 0 if ok else 1


class Probe:
    """The window; `events()` is what it got since the last call."""
    def __init__(self):
        self.process = subprocess.Popen([os.environ["PROBE"]], stdout=subprocess.PIPE)
        os.set_blocking(self.process.stdout.fileno(), False)
        self.rest = b""

    def events(self, wait=0.4):
        time.sleep(wait)
        self.rest += self.process.stdout.read() or b""
        *lines, self.rest = self.rest.split(b"\n")
        return [json.loads(line) for line in lines]


class Worker:
    """One connection of the streaming worker."""
    def __init__(self):
        for _ in range(50):
            try:
                self.socket = socket.socket(socket.AF_UNIX)
                self.socket.connect(SOCKET)
                return
            except OSError:
                time.sleep(0.1)
        raise SystemExit("appmage-remote-inputd did not open its socket")

    def send(self, **message):
        self.socket.sendall(json.dumps(message).encode() + b"\n")

    def leave(self):
        self.socket.close()


def frames(events):
    """Pointer events grouped by frame, without motion."""
    out, current = [], []
    for event in events:
        if event["e"] == "frame":
            if current: out.append(current)
            current = []
        elif event["e"] not in ("motion", "enter", "leave"):
            current.append(event)
    return out


V, H, WHEEL, FINGER = 0, 1, 0, 1
STOPPED = [[{"e": "source", "source": FINGER}, {"e": "stop", "axis": V}, {"e": "stop", "axis": H}]]


class Wayfire:
    """A client of Wayfire's own IPC socket."""
    def __init__(self):
        for _ in range(100):  # it answers once it has loaded its plugins
            try:
                self.socket = socket.socket(socket.AF_UNIX)
                self.socket.connect(glob.glob("/tmp/xdg/wayfire-*.socket")[0])
                self.call("list-methods")
                return
            except (OSError, IndexError):
                time.sleep(0.1)
        raise SystemExit("Wayfire did not answer")

    def read(self, size):
        data = b""
        while len(data) < size:
            part = self.socket.recv(size - len(data))
            if not part: raise OSError("Wayfire closed the connection")
            data += part
        return data

    def call(self, method, **data):
        payload = json.dumps({"method": method, "data": data}).encode()
        self.socket.sendall(struct.pack("=I", len(payload)) + payload)
        return json.loads(self.read(struct.unpack("=I", self.read(4))[0]))

    def workspace(self):
        return self.call("window-rules/list-outputs")[0]["workspace"]["x"]


def gesture(worker, kind, phase, **more):
    worker.send(type="gesture", gesture=kind, phase=phase, **more)


def overviews():
    try:
        return len(open("/tmp/xdg/overview").readlines())
    except OSError:
        return 0


def finger(worker, phase, dx=0, dy=0):
    worker.send(type="scroll", source="finger", phase=phase, dx=dx, dy=dy)


os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
wayfire = Wayfire()
# First: without any pointer device the seat takes the window's pointer away again.
daemon = subprocess.Popen([INPUTD, "touchpad-test"])
worker = Worker()
probe = Probe()
time.sleep(1)
subprocess.run([INPUTD, "--move-pointer", "0.2", "0.2"], check=True, stdout=subprocess.DEVNULL)
check(any(e["e"] == "enter" for e in probe.events(1)), "the pointer is over the window")

# Motion with fractions, as the worker sends it (1/256 pixel steps).
worker.send(type="pointer-motion-relative", dx=10.5, dy=-3.25)
start = [e for e in probe.events() if e["e"] == "motion"][-1]
for _ in range(64):
    worker.send(type="pointer-motion-relative", dx=1 / 256, dy=0)
end = [e for e in probe.events() if e["e"] == "motion"][-1]
check(abs(end["x"] - start["x"] - 0.25) < 0.01, "64 moves of 1/256 pixel add up to a quarter pixel", (start, end))

# Finger scroll.
finger(worker, "update", 0, 12.5)
got = frames(probe.events())
check(got == [[{"e": "source", "source": FINGER}, {"e": "axis", "axis": V, "value": 12.5}]], "finger scroll: source finger, the value as it is", got)
finger(worker, "update", -2.25, 3)
got = frames(probe.events())
check(got == [[{"e": "source", "source": FINGER}, {"e": "axis", "axis": V, "value": 3}, {"e": "axis", "axis": H, "value": -2.25}]], "both axes in one frame", got)
finger(worker, "update", 0, 0)
finger(worker, "update", 0.0001, 0)
got = frames(probe.events())
check(got == [], "an update without movement is no stop", got)
finger(worker, "end")
got = frames(probe.events())
check(got == STOPPED, "the end stops both axes", got)

# A wheel after a finger, and the reverse, in their own frames with their own source.
worker.send(type="wheel", deltaX=0, deltaY=120)
finger(worker, "update", 0, 5)
worker.send(type="wheel", deltaX=0, deltaY=-120)
got = [(f[0].get("source"), f[1]["value"]) for f in frames(probe.events())]
check(got == [(WHEEL, 12), (FINGER, 5), (WHEEL, -12)], "a wheel stays a wheel", got)

for bad in ({"source": "wheel", "phase": "update", "dx": 1, "dy": 1}, {"source": "finger", "phase": "x", "dx": 1, "dy": 1}, {"source": "finger", "phase": "update", "dx": "a", "dy": None}):
    worker.send(type="scroll", **bad)
got = frames(probe.events())
check(got == [], "an invalid scroll does nothing", got)
finger(worker, "update", 0, 1e300)
got = frames(probe.events())
check(len(got) == 1 and got[0][1]["value"] == 1000, "a huge value is bounded", got)

worker.leave()
got = frames(probe.events())
check(got == STOPPED, "a worker that goes away ends its scroll", got)
worker = Worker()

# Gestures: the window under the pointer gets them ...
check("appmage/touchpad-gesture" in wayfire.call("list-methods")["methods"], "the plugin says that it takes gestures")
gesture(worker, "pinch", "begin", fingers=2)
gesture(worker, "pinch", "update", dx=1.5, dy=0, scale=1.25)
gesture(worker, "pinch", "end")
got = [e for f in frames(probe.events() + [{"e": "frame"}]) for e in f]
check(got == [{"e": "pinch-begin", "fingers": 2}, {"e": "pinch-update", "dx": 1.5, "dy": 0, "scale": 1.25}, {"e": "pinch-end", "cancelled": 0}], "a pinch reaches the window", got)
gesture(worker, "swipe", "begin", fingers=4)
gesture(worker, "swipe", "update", dx=0, dy=8)
gesture(worker, "swipe", "update", dx="x", dy=8)
gesture(worker, "swipe", "cancel")
got = [e for f in frames(probe.events() + [{"e": "frame"}]) for e in f]
check(got == [{"e": "swipe-begin", "fingers": 4}, {"e": "swipe-update", "dx": 0, "dy": 8}, {"e": "swipe-end", "cancelled": 1}], "a swipe reaches the window, without the invalid update", got)
gesture(worker, "swipe", "begin", fingers=9)
gesture(worker, "swipe", "update", dx=0, dy=8)
gesture(worker, "swipe", "end")
got = frames(probe.events() + [{"e": "frame"}])
check(got == [], "an invalid gesture does nothing", got)

# ... and cannot end or steal one that another client has begun.
gesture(worker, "pinch", "begin", fingers=2)
time.sleep(0.2)
check("error" in wayfire.call("appmage/touchpad-gesture", gesture="pinch", phase="end"), "only the client that began a gesture ends it")
probe.events()
worker.leave()
got = [e for f in frames(probe.events() + [{"e": "frame"}]) for e in f]
check(got == [{"e": "pinch-end", "cancelled": 1}], "a worker that goes away cancels its gesture", got)
worker = Worker()

# ... and Wayfire's own bindings.
def swipe(fingers, dx, dy, last="end"):
    gesture(worker, "swipe", "begin", fingers=fingers)
    for _ in range(20):
        gesture(worker, "swipe", "update", dx=dx / 20, dy=dy / 20)
        time.sleep(0.01)
    gesture(worker, "swipe", last)
    time.sleep(1)


check(wayfire.workspace() == 0, "on the first workspace")
swipe(3, -600, 0)
check(wayfire.workspace() == 1, "three fingers to the left: the next workspace", wayfire.workspace())
swipe(3, 600, 0)
check(wayfire.workspace() == 0, "three fingers to the right: back", wayfire.workspace())

swipe(3, 0, -300)
check(overviews() == 1, "three fingers up: the overview binding", overviews())
swipe(4, 0, -300)
check(overviews() == 2, "four fingers up: the overview binding", overviews())
swipe(3, 0, -300, last="cancel")
swipe(3, 0, 300)
swipe(4, -300, 0)
check(overviews() == 2, "cancelled, down and sideways swipes are not that binding", overviews())

check(daemon.poll() is None, "appmage-remote-inputd still running")
daemon.terminate()
probe.process.kill()
sys.exit(1 if failures else 0)
