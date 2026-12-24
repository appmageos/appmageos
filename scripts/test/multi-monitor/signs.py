# Run by headless.sh inside the shell builder: while a remote session is open and no panel shows it, its sign is on
# every monitor, whatever happens to the monitors, and above everything but the lock screen. The real shell, compositor
# plugin, RemoteSignSurfaces.js and ExperienceRuntimeBridge.js; the pages and the session server are stand-ins.
import json, os, queue, subprocess, time
from screen import LEFT, RIGHT, middle, near, power
from session import IMPORTS, RUN, SETTINGS, check, colour, compositor, finish, ipc, routes, start, surfaces, until

os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup -Dshell_path=/shell {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)
subprocess.run(["sh", "-c", f"cc -o {RUN}/sign-client /workspace/scripts/test/multi-monitor/sign-client.c $(pkg-config --cflags --libs gtk4-layer-shell-0 gtk4)"], check=True)
SIGN, EXPERIENCE, LOCK = (0xC0, 0x30, 0x50), (0x20, 0x40, 0xC0), (20, 160, 60)
STATUS = [{"id": "main", "layout": {"left": [], "center": [], "right": ["clock"]}}]
known = {"RemoteSignRpc.getSessions": {"sessions": []}, "DesktopWindowRpc.listWindows": [], "DesktopWindowRpc.getWorkspaceState": None,
         "ExperienceRuntimeRpc.listSessions": {"ok": True, "data": []}, "panels": []}
unlock = []
events, clicked, sign_clicked, loads = queue.Queue(), queue.Queue(), queue.Queue(), []

DESKTOP = "<!doctype html>" + IMPORTS.replace("/core/LaunchParameters.js", "/hosting.js") + """<body style="margin:0;height:100vh;background:#222"><script type="module">
import { RemoteSignSurfaces } from "/client/RemoteSignSurfaces.js";
import { ExperienceRuntimeBridge } from "/core/ExperienceRuntimeBridge.js";
window.webkit.messageHandlers.backdrops.postMessage(JSON.stringify({ action: "list" })); // as OutputBackdrops.js does
window.webkit.messageHandlers.loader.postMessage(JSON.stringify({ action: "hide" }));
const heard = {}, socket = { on: (name, handler) => (heard[name] ||= []).push(handler), emit() {} };
const known = async () => (await fetch("/known")).json();
let now = await known();
ExperienceRuntimeBridge.init(socket);
const surfaces = new RemoteSignSurfaces({ rpc: async method => (await known())[method], panels: () => now.panels });
await surfaces.start(socket);
fetch("/loaded");
for (;;) {
  const event = await (await fetch("/event")).json();
  if (!event) continue;
  now = await known();
  if (event.reload) { location.reload(); break; }
  for (const handler of heard[event.name] || []) handler(event.data);
}
</script></body>"""
plain = lambda c, script="": ("<!doctype html><body style='margin:0;height:100vh;background:rgb(%d,%d,%d)'>%s</body>" % (*c, script)).encode()


def event(_):
    try:
        return "application/json", json.dumps(events.get(timeout=1)).encode()
    except queue.Empty:
        return "application/json", b"null"


def note(source):
    def run(_):
        source.put(True) if hasattr(source, "put") else source.append(True)
        return "text/plain", b"ok"
    return run


routes.update({
    "/unlock": lambda _: ("text/plain", b"yes" if unlock else b"no"),
    "/desktop": lambda query: ("text/html", plain(SIGN, "<script>onpointerdown=()=>fetch('/sign-clicked')</script>") if query.get("overlay") else DESKTOP.encode()),
    "/hosting.js": lambda _: ("text/javascript", b'export * from "/core/LaunchParameters.js"; export { OsWindowManager } from "/components/OsWindowManager.js";'),
    "/experience-host/experience-runtime.html": lambda _: ("text/html", plain(EXPERIENCE, "<script>onpointerdown=()=>fetch('/clicked')</script>")),
    "/known": lambda _: ("application/json", json.dumps(known).encode()), "/event": event, "/clicked": note(clicked), "/sign-clicked": note(sign_clicked), "/loaded": note(loads),
})


def session(is_open):
    known["RemoteSignRpc.getSessions"] = {"sessions": [{"sessionId": "s1", "mode": "shadow", "viewer": "yes"}] if is_open else []}
    events.put({"name": "remote-sign-changed", "data": known["RemoteSignRpc.getSessions"]})


def experience(mode):
    known["ExperienceRuntimeRpc.listSessions"]["data"] = [{"id": "e1", "surfaceMode": mode}] if mode else []
    events.put({"name": "experience:create", "data": {"sessionId": "e1", "project": "p", "entrypoint": "default", "surfaceMode": mode}} if mode
               else {"name": "experience:destroy", "data": {"sessionId": "e1"}})


def scale(output):
    return next(o for o in ipc("window-rules/list-outputs") if o["name"] == output)["geometry"]


def signs():
    return {name: sum(app == "appmage-remote-sign" for app, *_ in views) for name, views in surfaces().items()}


def visible(output):
    """The middle of the sign, in the monitor's own pixels: 20 logical pixels from the top edge."""
    width = {LEFT: 1366, RIGHT: 1920}[output]
    return near(output, (width // 2, round(20 * width / scale(output)["width"])), SIGN)


def everywhere(what, outputs=(LEFT, RIGHT)):
    ok = until(lambda: signs() == {name: 1 for name in outputs} and all(visible(name) for name in outputs), 10)
    time.sleep(0.5)  # and it stays there
    check(ok and signs() == {name: 1 for name in outputs} and all(visible(name) for name in outputs), f"{what}: one sign on each monitor, on the screen ({signs()})")


def nowhere(what):
    check(until(lambda: not any(signs().values()), 5), f"{what}: no small sign ({signs()})")


def press_signs():
    """Presses the sign on each monitor with the mouse, a finger and a pen; how many presses reached it."""
    reached = {}
    for kind in ("mouse", "finger", "pen"):
        while not sign_clicked.empty():
            sign_clicked.get()
        for name in (LEFT, RIGHT):
            place = scale(name)
            at = {"x": place["x"] + place["width"] // 2, "y": place["y"] + 20}
            if kind == "mouse":
                ipc("stipc/move_cursor", at)
                ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
            elif kind == "finger":
                ipc("stipc/touch", {"finger": 0, **at})
                ipc("stipc/touch_release", {"finger": 0})
            else:
                ipc("stipc/tablet/tool_proximity", {"proximity_in": True, **at})
                for state in (True, False):
                    ipc("stipc/tablet/tool_tip", {"state": state, **at})
                ipc("stipc/tablet/tool_proximity", {"proximity_in": False, **at})
            time.sleep(0.5)
        time.sleep(1)
        reached[kind] = sign_clicked.qsize()
    return reached


def reload():
    before = len(loads)
    events.put({"reload": True})
    check(until(lambda: len(loads) > before, 15), "the desktop's page was loaded again")


def main_monitor(name):
    open(SETTINGS, "w").write(json.dumps({"mainMonitor": name}))


os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
main_monitor(LEFT)
wayfire = compositor([("1366x768", "0,0", 1), ("1920x1080", "1366,0", 1)], plugins="ipc ipc-rules stipc session-lock wm-actions appmage-remote")
try:
    shell = start([])
    check(until(lambda: loads), "the desktop is up")
    session(True)
    everywhere("a session opens")
    for value in (1.25, 1):
        ipc("wayfire/set-config-options", {f"output:{RIGHT}/scale": value})
        everywhere(f"the second monitor's scale becomes {value}")
    ipc("wayfire/set-config-options", {f"output:{LEFT}/scale": 1.25})
    everywhere("the main monitor's scale becomes 1.25")
    ipc("wayfire/set-config-options", {f"output:{LEFT}/scale": 1})
    for name in (RIGHT, LEFT):
        main_monitor(name)
        everywhere(f"{name} becomes the main monitor")
    for name, other in ((RIGHT, LEFT), (LEFT, RIGHT)):
        for away in (1.5, 0.0):
            power(False, name)
            if away:
                everywhere(f"{name} unplugged", (other,))
            power(True, name)
            until(lambda: name in surfaces(), 5)
            everywhere(f"{name} plugged in again after {away} s")
    reload()
    everywhere("the page loaded again")

    layers = lambda: sorted(v["layer"] for v in ipc("window-rules/list-views") if v.get("mapped") and v["app-id"] == "appmage-remote-sign")
    check(layers() == ["lock", "lock"], f"the shell's own signs are above the overlays ({layers()})")
    for kind, layer in (("window", "workspace"), ("layer", "overlay")):
        other = subprocess.Popen([RUN + "/sign-client", kind])
        check(until(lambda: len(layers()) == 3, 10) and layers() == sorted(["lock", "lock", layer]), f"another program's {kind} with the sign's name stays an ordinary one ({layers()})")
        other.terminate()
        other.wait(5)
        until(lambda: len(layers()) == 2, 5)

    known["panels"] = STATUS
    session(True)
    events.put({"name": "compositor-state-changed", "data": {"state": None}})
    nowhere("a panel shows it")
    for mode in ("fullscreen", "overlay"):
        experience(mode)
        check(until(lambda: any(near(name, None, EXPERIENCE) for name in (LEFT, RIGHT)), 15), f"{mode}: the Experience is on the screen")
        everywhere(f"an Experience in {mode} mode")
        for name in (LEFT, RIGHT):
            if near(name, None, EXPERIENCE):
                ipc("stipc/move_cursor", middle(name))
                ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
        check(until(lambda: not clicked.empty(), 5), f"{mode}: the Experience got the click")
        while not clicked.empty():
            clicked.get()
        everywhere(f"after a click on the Experience in {mode} mode")
        reload()
        everywhere(f"the page loaded again under an Experience in {mode} mode")
        experience(None)
        nowhere("the Experience ended")

    known["panels"] = []
    session(True)
    everywhere("before the lock")
    pressed = press_signs()
    check(all(pressed.values()), f"mouse, finger and pen reach the signs ({pressed})")
    lock = start(["--lock-mode"])
    locked = lambda: all(near(name, None, LOCK) and not visible(name) for name in (LEFT, RIGHT))
    check(until(locked, 20), f"the lock screen covers the sign ({[colour(name) for name in (LEFT, RIGHT)]})")
    session(False)
    nowhere("the session ended while locked")
    session(True)
    until(lambda: signs() == {LEFT: 1, RIGHT: 1}, 5)
    time.sleep(1)
    check(locked(), "a sign that opens while the screen is locked stays under the lock screen")
    pressed = press_signs()
    check(not any(pressed.values()), f"nothing reaches a sign under the lock screen ({pressed})")
    check(shell.poll() is None and wayfire.poll() is None and lock.poll() is None, "the shell, the lock and the compositor are still running")
    lock.kill()
    lock.wait(5)
    check(until(lambda: visible(LEFT) and visible(RIGHT), 10), "the lock program is gone, the session is still locked: the signs are on the screen")
    pressed = press_signs()
    check(not any(pressed.values()), f"and still nothing reaches a sign ({pressed})")
    lock = start(["--lock-mode"])
    check(until(locked, 20), "a new lock program covers the screen again")
    unlock.append(True)
    try:
        lock.wait(20)
    except subprocess.TimeoutExpired:
        check(False, "unlocking ends the lock screen")
        lock.kill()
    everywhere("after unlocking")
    pressed = press_signs()
    check(all(pressed.values()), f"mouse, finger and pen reach the signs again ({pressed})")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    finish(wayfire)
