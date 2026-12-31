"""Presses keys in a headless Wayfire and compares what happens with what Settings promised. See run.sh."""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time

OUT = sys.argv[1]
ACTIONS = f"{OUT}/actions"
INI = f"{OUT}/home/wayfire.ini"
MODS = {"ctrl": "KEY_LEFTCTRL", "alt": "KEY_LEFTALT", "shift": "KEY_LEFTSHIFT", "super": "KEY_LEFTMETA"}
RUNTIME = "/tmp/runtime"
SETTINGS = "Settings - AppMageOS - org.appmage.Settings"
# Keys of Japanese and Brazilian keyboards: a US layout has no character for them, so a page gets no event there.
NOT_ON_US = ["RO", "YEN"]
failures = []


def check(name, got, want):
    ok = got == want
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f": got {got!r}, wanted {want!r}"), flush=True)
    if not ok:
        failures.append(name)


def wait(what, probe, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = probe()
        if value:
            return value
        time.sleep(0.05)
    sys.exit(f"FAIL timed out: {what}\n" + open(f"{OUT}/wayfire.log", errors="replace").read()[-3000:])


class Session:
    """One login: Wayfire with the person's file."""

    def __init__(self, ini, outputs=1):
        shutil.rmtree(RUNTIME, ignore_errors=True)
        os.makedirs(RUNTIME, 0o700)
        os.makedirs(os.path.dirname(INI), exist_ok=True)
        self.use(ini)
        self.env = {**os.environ, "XDG_RUNTIME_DIR": RUNTIME, "HOME": f"{OUT}/home", "WLR_BACKENDS": "headless", "WLR_LIBINPUT_NO_DEVICES": "1", "WLR_HEADLESS_OUTPUTS": str(outputs),
                    "WLR_RENDERER": os.environ.get("WLR_RENDERER", "pixman"), "LIBGL_ALWAYS_SOFTWARE": "1", "_WAYFIRE_SOCKET": f"{RUNTIME}/wayfire.sock"}
        self.process = subprocess.Popen(["wayfire", "-c", INI], env=self.env, stdout=open(f"{OUT}/wayfire.log", "a"), stderr=subprocess.STDOUT)
        self.socket = wait("Wayfire's socket", self.connect)
        self.display = wait("the Wayland display", lambda: next((n for n in os.listdir(RUNTIME) if n.startswith("wayland-") and "." not in n), None))
        self.env.update(WAYLAND_DISPLAY=self.display, GDK_BACKEND="wayland", GSK_RENDERER="cairo", WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="1",
                        WEBKIT_DISABLE_COMPOSITING_MODE="1", WEBKIT_DISABLE_DMABUF_RENDERER="1", GTK_A11Y="none")
        time.sleep(1)

    def connect(self):
        try:
            connection = socket.socket(socket.AF_UNIX)
            connection.connect(f"{RUNTIME}/wayfire.sock")
            return connection
        except OSError:
            return None

    @staticmethod
    def use(ini):
        """Replace the file the way the session server does: a new file renamed over the old one."""
        shutil.copy(f"{OUT}/{ini}", INI + ".new")
        os.replace(INI + ".new", INI)

    def call(self, method, **data):
        body = json.dumps({"method": method, "data": data}).encode()
        self.socket.sendall(struct.pack("<I", len(body)) + body)
        size = struct.unpack("<I", self.read(4))[0]
        answer = json.loads(self.read(size))
        if isinstance(answer, dict) and "error" in answer:
            sys.exit(f"FAIL {method} {data}: {answer['error']}")
        return answer

    def read(self, size):
        data = b""
        while len(data) < size:
            data += self.socket.recv(size - len(data))
        return data

    def press(self, key, *mods):
        for name in mods:
            self.call("stipc/feed_key", key=MODS[name], state=True)
        self.call("stipc/feed_key", key=f"KEY_{key}", state=True)
        self.call("stipc/feed_key", key=f"KEY_{key}", state=False)
        for name in reversed(mods):
            self.call("stipc/feed_key", key=MODS[name], state=False)

    def actions(self, *presses):
        """What these key presses made the desktop do, in order."""
        open(ACTIONS, "w").close()
        done = []
        for key, *mods in presses:
            self.press(key, *mods)
            time.sleep(0.15)
            now = open(ACTIONS).read().split()
            done.append("+".join(now[len([x for d in done if d for x in d.split("+")]):]) or None)
        return done

    def window(self, title, record):
        log = f"{OUT}/keys.log"
        process = subprocess.Popen(["/tmp/recorder", title, f"{OUT}/page.html", str(int(record))], env=self.env, stdout=open(log, "w"), stderr=open(f"{OUT}/recorder.log", "a"))
        wait("the page", lambda: "ready" in open(log).read(), 40)
        wait("the window's keyboard focus", lambda: any(v.get("title") == title and v.get("activated") for v in self.call("window-rules/list-views")))
        time.sleep(1)
        return process, log

    def end(self):
        self.socket.close()
        self.process.terminate()
        self.process.wait(20)


def recorded(log):
    return [entry for entry in map(json.loads, open(log).read().splitlines()) if "shortcut" in entry or "unknown" in entry]


keys = json.load(open(f"{OUT}/keys.json"))

session = Session("keys.ini")
silent = [key for key, did in zip(keys, session.actions(*[(key, "ctrl", "alt", "shift", "super") for key in keys])) if did != key]
check(f"Wayfire acts on each of the {len(keys)} keys Settings can record", silent, [])
session.end()

session = Session("shipped.ini")
check("before the change", session.actions(("E", "super"), ("J", "super"), ("L", "super")), ["files", None, "lock"])
session.use("changed.ini")
time.sleep(1.5)
AFTER = [("E", "super"), ("J", "super"), ("L", "super"), ("SLASH", "super"), ("LEFTBRACE", "ctrl", "alt"), ("S", "super")]
DOES = [None, "files", None, "lock", "shortcuts", "quick_settings"]
check("a changed shortcut works at once, its old keys do nothing, the others stay", session.actions(*AFTER), DOES)

process, log = session.window("Notes", False)
place = lambda: [v["geometry"] for v in session.call("window-rules/list-views") if v["title"] == "Notes"][0]
before = place()
check("a changed window shortcut: snap left, and its old keys do nothing", session.actions(("H", "super"), ("LEFT", "super")), ["window_snap_left", None])
time.sleep(1)
check("the grid plugin does not act on the snap keys as well", place(), before)
session.press("X", "super")
check("a changed window shortcut: close", process.wait(10), 0)

process, log = session.window(SETTINGS, True)
us = [key for key in keys if key not in NOT_ON_US]
did = session.actions(*[(key, "super") for key in us])
time.sleep(1)
# In order: a key that arrives under another key's name would bind that other key.
wrong = [(key, entry) for key, entry in zip(us, recorded(log)) if entry.get("shortcut") != f"<super> KEY_{key}"]
check("the recorder names every key as Wayfire does", (len(recorded(log)), wrong[:4]), (len(us), []))
entries = [json.loads(entry) for entry in open(log).read().splitlines()]
check("a page knows the Super key itself, and no other key says that Super is held",
      ([entry["superKey"] for entry in entries if entry.get("waiting")] == [True] * len(us), any(entry.get("metaKey") for entry in entries)), (True, False))
check("nothing acts while Settings records", [d for d in did if d], [])
process.terminate()
process.wait(10)
check("the shortcuts are back when the recorder is gone", session.actions(("J", "super")), ["files"])
process, log = session.window("Notes", True)
check("no other window can switch the shortcuts off", session.actions(("J", "super")), ["files"])
process.terminate()
process.wait(10)
session.end()

session = Session("changed.ini")
check("a changed shortcut works after a new login", session.actions(*AFTER), DOES)
session.end()

session = Session("russian.ini")
check("shortcuts work in a Russian layout", session.actions(*AFTER), DOES)
process, log = session.window(SETTINGS, True)
session.press("E", "super")
wait("the key", lambda: recorded(log))
entry = recorded(log)[0]
check("a Russian layout records the same shortcut", (entry["key"], entry["shortcut"]), ("у", "<super> KEY_E"))
process.terminate()
session.end()

session = Session("japanese.ini")
process, log = session.window(SETTINGS, True)
for key in NOT_ON_US:
    session.press(key, "super")
time.sleep(1)
check("the keys only other keyboards have", [entry.get("shortcut") for entry in recorded(log)], [f"<super> KEY_{key}" for key in NOT_ON_US])
process.terminate()
session.end()

# Another setting of the same file: wlr-randr makes a mirrored monitor itself again, and it mirrors only once Wayfire
# reads the same text again, from a file put in the old one's place (changeWayfireIni with `always`).
RANDR = shutil.which("wlr-randr") or f"{OUT}/wlr-randr"
if os.access(RANDR, os.X_OK):
    session = Session("mirrored.ini", outputs=2)

    def monitors():
        return sorted(output["name"] for output in session.call("window-rules/list-outputs"))

    seen = [monitors()]
    subprocess.run([RANDR, "--output", "HEADLESS-1", "--on", "--output", "HEADLESS-2", "--on", "--pos", "1280,0"], env=session.env, check=True)
    time.sleep(1.5)
    seen.append(monitors())
    session.use("mirrored.ini")
    time.sleep(1.5)
    seen.append(monitors())
    check("an unchanged file put in place again mirrors a monitor again", seen, [["HEADLESS-1"], ["HEADLESS-1", "HEADLESS-2"], ["HEADLESS-1"]])
    session.end()
else:
    print("SKIPPED mirrored monitors: no wlr-randr (WLR_RANDR=<its path> run.sh)")

print(f"{len(failures)} failed" if failures else "all passed")
sys.exit(1 if failures else 0)
