# Run by headless.sh inside its container. See there.
import atexit, glob, json, os, signal, socket, struct, subprocess, sys, time

RUN = "/tmp/xdg"
os.makedirs(RUN + "/home", exist_ok=True)
os.chmod(RUN, 0o700)
# Freed memory is overwritten, so a stored window that no longer exists is noticed at once.
os.environ.update(XDG_RUNTIME_DIR=RUN, HOME=RUN + "/home", WAYFIRE_PLUGIN_PATH="/plugins", GSK_RENDERER="cairo", GDK_BACKEND="wayland")
HERE = os.path.dirname(os.path.abspath(__file__))
failures, finished, running = 0, False, []


def check(ok, what):
    global failures
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    failures += 0 if ok else 1
    return ok


@atexit.register
def end():
    for process in running:
        if process.poll() is None:
            process.kill()
    if failures or not finished:
        for log in sorted(glob.glob(RUN + "/*.log")):
            print(f"--- {log}\n" + "".join(open(log).readlines()[-25:]))


def start(name, *command, **env):
    process = subprocess.Popen(command, stdout=open(f"{RUN}/{name}.log", "a"), stderr=subprocess.STDOUT, env={**os.environ, **env})
    running.append(process)
    return process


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


class Session:
    def __init__(self):
        for old in glob.glob(RUN + "/wayland-*") + glob.glob(RUN + "/wayfire-*"):
            os.unlink(old)
        open(RUN + "/slots.ini", "w").write("[core]\nplugins = ipc ipc-rules stipc appmage-remote\nxwayland = false\n[output:HEADLESS-1]\nmode = 1280x800@60000\n")
        self.process = start("wayfire", "wayfire", "-c", RUN + "/slots.ini", WLR_BACKENDS="headless", WLR_HEADLESS_OUTPUTS="1", WLR_LIBINPUT_NO_DEVICES="1", MALLOC_PERTURB_="165")
        until(lambda: glob.glob(RUN + "/wayland-?") and glob.glob(RUN + "/wayfire-*.socket"))
        self.display = os.path.basename(glob.glob(RUN + "/wayland-?")[0])
        self.count = 0

    def call(self, method, **data):
        try:
            s = socket.socket(socket.AF_UNIX)
            s.settimeout(10)
            s.connect(glob.glob(RUN + "/wayfire-*.socket")[0])
            p = json.dumps({"method": method, "data": data}).encode()
            s.sendall(struct.pack("<I", len(p)) + p)
            n = struct.unpack("<I", s.recv(4))[0]
            b = b""
            while len(b) < n:
                b += s.recv(n - len(b))
            s.close()
            return json.loads(b)
        except (OSError, struct.error, IndexError):
            return {"error": "no answer"}

    def slot(self, method, **data):
        return self.call(f"appmage/surface-host/{method}", **data)

    def alive(self):
        return self.process.poll() is None

    def window(self, title, app_id="slot-window"):
        process = start("window", sys.executable, HERE + "/window.py", title, app_id, WAYLAND_DISPLAY=self.display)
        views = lambda: [v for v in self.call("window-rules/list-views") if isinstance(v, dict) and v.get("mapped") and v.get("title") == title]
        until(views)
        return process, views()[0]["id"]

    def display_in_window(self):
        """A window with a program's picture in it, as Machines opens one."""
        self.count += 1
        name = f"slot-{self.count}"
        window, id = self.window(f"window {self.count}")
        made = self.slot("create-slot", slotId=name, hostViewId=id, x=0, y=80, width=600, height=300, visible=True)
        viewer, _ = self.window(f"viewer {self.count}", "appmage-embed:" + made["token"])
        self.slot("update-slot", slotId=name, x=0, y=80, width=600, height=300, resizeWithHostX=True, resizeWithHostY=True)
        until(lambda: self.slots()[name]["boundViewId"])
        return name, window, id, viewer

    def slots(self):
        return {s["slotId"]: s for s in self.slot("list-slots")["slots"]}


def session():
    global desk
    if desk is None or not desk.alive():
        desk = Session()
    return desk


desk = None
for how, finish in (("closed", lambda window, id: desk.call("window-rules/close-view", id=id)),
                    ("killed with its program", lambda window, id: window.kill()),
                    ("lost to a crash of its program", lambda window, id: window.send_signal(signal.SIGSEGV))):
    for question, ask in (("moved", lambda name: desk.slot("update-slot", slotId=name, x=1, y=81, width=500, height=250)),
                          ("given the keyboard", lambda name: desk.slot("focus-slot", slotId=name)),
                          ("listed", lambda name: desk.slot("list-slots"))):
        session()
        name, window, id, viewer = desk.display_in_window()
        check(desk.slots()[name]["hostViewId"] == id and desk.slots()[name]["boundViewId"], f"window to be {how}: the picture is in it")
        finish(window, id)
        until(lambda: window.poll() is not None)
        time.sleep(0.5)
        said = ask(name)
        time.sleep(0.2)
        if check(desk.alive() and said != {"error": "no answer"}, f"window {how}, then its place is {question}: the session goes on ({said.get('error', 'answered')})"):
            check(name not in desk.slots(), f"window {how}: its place is gone")
            check(until(lambda: viewer.poll() is not None, 5), f"window {how}: the program that drew in it ends")
        if viewer.poll() is None:
            viewer.kill()

session()
name, window, id, viewer = desk.display_in_window()
other, other_window, other_id, other_viewer = desk.display_in_window()
viewer.kill()
time.sleep(0.5)
check(desk.alive() and desk.slots()[name]["boundViewId"] == 0, "the drawing program ends first: the window and its empty place stay")
window.kill()
time.sleep(0.5)
check(desk.alive() and list(desk.slots()) == [other] and other_viewer.poll() is None, "then the window ends: only its own place goes, another window keeps its picture")
again = desk.slot("create-slot", slotId=other, hostViewId=other_id, x=0, y=80, width=600, height=300)
check(again.get("token") and desk.alive() and list(desk.slots()) == [other], "a place asked for again replaces the old one")
check(desk.slot("create-slot", slotId="nowhere", hostViewId=id, x=0, y=0, width=10, height=10).get("error") == "host view not found", "no place in a window that is gone")

# A click goes to what lies under the pointer.
other_window.kill()  # its empty place would be found first
until(lambda: not desk.slots())
name, window, id, viewer = desk.display_in_window()
picture = desk.slots()[name]["boundViewId"]
front, front_id = desk.window("in front")
desk.call("window-rules/configure-view", id=id, geometry={"x": 0, "y": 0, "width": 700, "height": 500})
desk.call("window-rules/configure-view", id=front_id, geometry={"x": 100, "y": 150, "width": 300, "height": 200})
time.sleep(0.5)


def click(x, y):
    desk.call("stipc/move_cursor", x=x, y=y)
    time.sleep(0.2)
    desk.call("stipc/feed_button", mode="full", combo="BTN_LEFT")
    time.sleep(0.4)
    return (desk.call("window-rules/get-focused-view").get("info") or {}).get("id")


desk.call("window-rules/focus-view", id=front_id)
time.sleep(0.3)
lost = lambda: open(RUN + "/window.log").read().count("in front lost")
before = lost()
said = click(250, 250)
check(said == front_id and lost() == before, f"a click in a window that lies over the picture stays there, and that window keeps the keyboard throughout ({said}, wanted {front_id}; lost it {lost() - before} times)")
said = click(50, 340)
check(said == picture, f"a click in the picture gives it the keyboard ({said}, wanted {picture})")
said = click(250, 250) if desk.call("window-rules/focus-view", id=front_id) else None
check(said == front_id, f"and back to the window in front ({said})")
desk.call("window-rules/configure-view", id=front_id, geometry={"x": 720, "y": 0, "width": 100, "height": 100})

# A hidden place takes no clicks: they reach the window under it (a menu of the page, for example).
for _ in range(3):  # each resize says again that it is shown
    desk.slot("update-slot", slotId=name, visible=True)
for time_ in ("once", "a second time"):
    desk.slot("update-slot", slotId=name, visible=False)
    desk.slot("update-slot", slotId=name, visible=False)
    said = click(300, 300)
    check(said == id, f"hidden {time_}: a click there reaches the window itself ({said}, wanted {id})")
    desk.slot("update-slot", slotId=name, visible=True)
    said = click(300, 300)
    check(said == picture, f"shown again {time_}: the picture has the click ({said}, wanted {picture})")
front.kill()
desk.process.terminate()
check(until(lambda: desk.process.poll() is not None) and "Fatal error" not in open(RUN + "/wayfire.log").read(), "signing out with a picture open ends the session cleanly")
finished = True
sys.exit(1 if failures else 0)
