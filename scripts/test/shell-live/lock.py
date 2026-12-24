# Run by headless.sh: the screen lock is the compositor's. Real keys and clicks go to the password field or nowhere:
# on every monitor, when one is unplugged or plugged in, and while the lock screen is gone.
import os, signal, socket, time

from session import SCRIPT, RUN, check, compositor, finish, ipc, serve, shell, told, until

UNLOCKED = 0
state = {"unlock": False}
# Both fields hold the focus of their page; what is typed is told at once.
FIELD = """<input id=field autofocus><script>%s
const field = document.getElementById("field");
setInterval(() => { if (document.activeElement !== field) field.focus(); }, 100);
field.addEventListener("input", () => tell("%s", field.value));
</script>"""
DESKTOP = f"""<!doctype html><body><script>{SCRIPT}
window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({{ action: "create_window", id: "app", appId: "org.appmage.Files", title: "app",
  layer: "toplevel", width: 800, height: 600, url: "http://localhost:7070/app" }}));
</script></body>"""
LOCK = "<!doctype html><title>lock</title><body>" + FIELD % (SCRIPT, "locked") + """<script>
tell("loads", performance.timeOrigin);
let clicks = 0;
addEventListener("pointerdown", () => tell("clicks", ++clicks));
setInterval(async () => {
  tell("page", { width: innerWidth, outputs: (window.__appmageOutputs || []).map((output) => output.width).sort() });
  if ((await (await fetch("/unlock")).text()) === "yes") window.webkit.messageHandlers.lock.postMessage(JSON.stringify({ action: "unlock" }));
}, 200);
window.webkit.messageHandlers.backdrops.postMessage(JSON.stringify({ action: "list" }));
</script></body>"""
serve({"/desktop": DESKTOP, "/app": "<!doctype html><title>app</title><body>" + FIELD % (SCRIPT, "app"), "/lock": LOCK,
       "/unlock": lambda: "yes" if state["unlock"] else "no"})
wayfire = compositor("session-lock stipc command", "[command]\nbinding_plain = KEY_F9\ncommand_plain = touch /tmp/xdg/plain\n")


def press(key):
    for down in (True, False):
        ipc("stipc/feed_key", {"key": key, "state": down})


def click(x, y):
    ipc("stipc/move_cursor", {"x": x, "y": y})
    ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})


def outputs():
    return {o["name"]: o["geometry"] for o in ipc("window-rules/list-outputs")}


def window():
    return next((v for v in ipc("window-rules/list-views") if "app" in v["title"].split() and v.get("mapped")), None)


def reaches(who, key, letter):
    """The key comes out in that page's field and in no other."""
    other = {"app": "locked", "locked": "app"}[who]
    before = told.get(other)
    count = str(told.get(who) or "").count(letter)
    press(key)
    return until(lambda: str(told.get(who) or "").count(letter) == count + 1, 8) and told.get(other) == before


def readable(pid):
    try:
        open(f"/proc/{pid}/mem", "rb").close()
        return True
    except PermissionError:
        return False


def start_lock():
    """The lock as its service starts it: (process, seconds until it said it is locked)."""
    path = RUN + "/notify"
    if os.path.exists(path):
        os.unlink(path)
    ready = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    ready.bind(path)
    ready.settimeout(20)
    began = time.time()
    process = shell("--lock-mode", env={"NOTIFY_SOCKET": path})
    try:
        said = ready.recv(100)
    except TimeoutError:
        said = b"nothing"
    ready.close()
    return process, said, time.time() - began


def on(width, monitors):
    return lambda: told.get("page") == {"width": width, "outputs": sorted(monitors)}


try:
    first = next(iter(outputs()))
    desktop = shell()
    check(until(lambda: window() is not None, 40), f"an app's window is open ({[v['title'] for v in ipc('window-rules/list-views')]})")
    place = window()["geometry"]
    click(place["x"] + 400, place["y"] + 300)
    time.sleep(1)
    check(reaches("app", "KEY_A", "a"), f"before: keys reach the app ({told})")
    ipc("wayfire/create-headless-output", {"width": 1366, "height": 768})
    second = next(name for name in outputs() if name != first)

    lock, said, seconds = start_lock()
    check(said == b"READY=1", f"the service is told once the screen is locked ({said}, {seconds:.1f} s)")
    check(readable(desktop.pid) and not readable(lock.pid), "no other program of the person reads the lock screen's memory")
    press("KEY_B")  # at once: the page is not there yet
    check(until(on(1920, [1366, 1920]), 30), f"the page is on the main monitor and knows both ({told.get('page')})")
    check("b" not in str(told.get("app")), "a key pressed before the page was there went nowhere else")
    check(until(lambda: reaches("locked", "KEY_C", "c"), 20), f"keys reach the password field ({told})")
    click(960, 540)
    check(until(lambda: told.get("clicks") == 1, 5), "and clicks reach the page")

    side = outputs()[second]
    click(side["x"] + 600, side["y"] + 400)
    check(until(on(1366, [1366, 1920]), 10), f"the page moves to the monitor that was clicked ({told.get('page')})")
    check(reaches("locked", "KEY_D", "d") and "c" in told["locked"], f"with what was typed so far, and keys go on into it ({told['locked']})")

    ipc("wayfire/destroy-headless-output", {"output": second})
    for _ in range(20):
        press("KEY_E")
        time.sleep(0.02)
    check(until(on(1920, [1920]), 10), f"its monitor unplugged, the page is on the other one ({told.get('page')})")
    check(reaches("locked", "KEY_F", "f") and "e" not in str(told["app"]), f"no key pressed meanwhile reached the app ({told})")

    ipc("wayfire/create-headless-output", {"width": 1280, "height": 1024})
    third = next(name for name in outputs() if name != first)
    side = outputs()[third]
    check(until(on(1920, [1280, 1920]), 10), f"a monitor plugged in while locked is covered too ({told.get('page')})")
    click(side["x"] + 600, side["y"] + 400)
    check(until(on(1280, [1280, 1920]), 10) and reaches("locked", "KEY_G", "g"), f"and it takes the page ({told.get('page')})")

    ipc("wayfire/destroy-headless-output", {"output": third})
    ipc("wayfire/set-config-options", {f"output:{first}/mode": "off"})
    check(until(lambda: first not in outputs(), 5), f"the last monitor is off ({list(outputs())})")
    time.sleep(1)
    ipc("wayfire/create-headless-output", {"width": 1600, "height": 900})
    check(until(lambda: told["page"]["width"] == 1600, 15), f"every monitor unplugged and one back: the page is on it ({told.get('page')})")
    check(until(lambda: reaches("locked", "KEY_H", "h"), 10), "and takes keys")

    press("KEY_F9")
    ipc("command/register-binding", {"binding": "KEY_F10", "exec-always": True, "command": "touch /tmp/xdg/always"})
    press("KEY_F10")
    check(until(lambda: os.path.exists(RUN + "/always"), 5) and not os.path.exists(RUN + "/plain"), "of the compositor's own keys, only those allowed on the lock screen run")

    # The lock screen dies, or is asked to end, without the password.
    for how in (signal.SIGKILL, signal.SIGTERM):
        lock.send_signal(how)
        status = lock.wait(20)
        before = told.get("app")
        time.sleep(0.5)
        for key in ("KEY_I", "KEY_ENTER", "KEY_TAB"):
            press(key)
        click(place["x"] + 400, place["y"] + 300)
        time.sleep(1)
        press("KEY_I")
        time.sleep(1)
        check(status != UNLOCKED and told["app"] == before, f"{how.name}: the desktop stays locked (status {status}, app {told['app']})")
        told.pop("page")
        loads = told["loads"]
        lock, said, seconds = start_lock()
        check(said == b"READY=1" and until(lambda: told.get("loads") != loads and "page" in told, 30), f"{how.name}: a new lock screen takes over ({seconds:.1f} s)")
        check(until(lambda: reaches("locked", "KEY_J", "j"), 20), f"{how.name}: and has the keyboard ({told})")

    other, said, _ = start_lock()
    state["unlock"] = True
    status = lock.wait(20)
    check(status == UNLOCKED, f"the right password ends it with its own status ({status})")
    check(until(lambda: reaches("app", "KEY_K", "k"), 10), f"and the app has the keyboard again ({told})")
    if other.poll() is None:
        other.wait(20)
    check(desktop.poll() is None and wayfire.poll() is None, "the desktop and the compositor are still running")
finally:
    finish(wayfire)
