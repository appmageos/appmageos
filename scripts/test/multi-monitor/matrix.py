# The table of monitors that have to work: every row is set up on the running desktop, one monitor is plugged in and
# removed again, and each time every monitor has its panel at the chosen edge, really drawn, with windows keeping clear.
# Every size, scale and edge comes up at least once with each number of monitors beside others.
# COST=1 also prints the memory and the time one more monitor takes.
import json, os, sys, time
from session import RUN, add_output, boxes, check, colour, compositor, finish, ipc, routes, settled, start, until

PANEL, COLOUR = 48, (200, 60, 30)
SMALL, FULL, QUAD, WIDE, SUPER, UHD, TALL = "1366x768", "1920x1080", "2560x1440", "3440x1440", "5120x1440", "3840x2160", "1920x1080/90"
# (edge of the panel, [(size, scale), ...] from left to right, the one plugged in meanwhile)
TABLE = [
    ("bottom", [(SMALL, 1)], (UHD, 2)),
    ("top", [(SUPER, 1)], (TALL, 1)),
    ("left", [(UHD, 1.5)], (WIDE, 1.25)),
    ("right", [(TALL, 1.25)], (FULL, 1)),
    ("top", [(SMALL, 1.25), (FULL, 1)], (QUAD, 1.5)),
    ("bottom", [(UHD, 2), (WIDE, 1)], (SMALL, 1)),
    ("left", [(FULL, 1.5), (TALL, 1)], (SUPER, 1.25)),
    ("right", [(QUAD, 1.25), (SUPER, 2)], (TALL, 1.5)),
    ("bottom", [(FULL, 1), (QUAD, 1), (TALL, 1)], (WIDE, 2)),
    ("top", [(WIDE, 1.5), (SMALL, 1), (UHD, 1.25)], (FULL, 2)),
    ("left", [(SUPER, 1), (FULL, 1.25), (SMALL, 1)], (QUAD, 2)),
    ("right", [(TALL, 2), (UHD, 1), (QUAD, 1.5)], (SMALL, 1.25)),
    ("top", [(FULL, 1), (FULL, 1), (FULL, 1), (FULL, 1)], None),
    ("bottom", [(SMALL, 1), (TALL, 1.5), (SUPER, 1.25), (UHD, 2)], None),
    ("left", [(QUAD, 2), (WIDE, 1), (TALL, 1), (SMALL, 1.5)], None),
    ("right", [(UHD, 1.5), (QUAD, 1), (FULL, 1.25), (WIDE, 1)], None),
]
state = {"settings": {"presetMode": "custom", "panels": []}}

PAGE = """<!doctype html><script type="importmap">{"imports": {"@appmage/app-sdk/hosting": "/hosting.js", "@appmage/app-sdk/presets": "/presets.js"}}</script>
<body style="margin:0;height:100vh;background:rgb(200,60,30)"><script>window.Logger = class { warn() {} info() {} debug() {} error() {} };</script><script type="module">
if (!new URLSearchParams(location.search).get("overlay")) {
  const read = async () => (await fetch("/state")).json();
  const { PanelWindows } = await import("/client/PanelWindows.js");
  let settings = (await read()).settings;
  const panels = new PanelWindows(() => ({ settings, presetMode: settings.presetMode }));
  window.webkit.messageHandlers.loader.postMessage(JSON.stringify({ action: "hide" }));
  window.webkit.messageHandlers.backdrops.postMessage(JSON.stringify({ action: "list" }));
  panels.sync();
  setInterval(async () => { settings = (await read()).settings; panels.sync(); }, 300);
}
</script></body>"""
routes["/desktop"] = lambda _query: ("text/html", PAGE.encode())
routes["/state"] = lambda _query: ("application/json", json.dumps(state).encode())
routes["/hosting.js"] = lambda _query: ("text/javascript", b'export { OsWindowManager } from "/components/OsWindowManager.js"; export { savePageCopy } from "/core/savePageCopy.js";')
routes["/presets.js"] = lambda _query: ("text/javascript", b'export * from "/core/MonitorPanels.js";')


def pixels(size):
    """What the monitor shows, in its own pixels as they stand: a portrait one is turned."""
    width, height = map(int, size.split("/")[0].split("x"))
    return (height, width) if "/" in size else (width, height)


def logical(size, scale):
    return tuple(side / scale for side in pixels(size))


def configure(names, monitors):
    """Side by side from the corner; the outputs that are left over are off."""
    options, x = {}, 0
    for name, (size, scale) in zip(names, monitors):
        options.update({f"output:{name}/mode": size.split("/")[0] + "@60000", f"output:{name}/scale": scale,
                        f"output:{name}/position": f"{x},0", f"output:{name}/transform": "90" if "/" in size else "normal"})
        x += -int(-logical(size, scale)[0] // 1)
    options.update({f"output:{name}/mode": "off" for name in names[len(monitors):]})
    ipc("wayfire/set-config-options", options)


def right(name, size, scale, edge):
    width, height = logical(size, scale)
    screen = next(o for o in ipc("window-rules/list-outputs") if o["name"] == name)
    close = lambda got, wanted: all(abs(a - b) <= 1 for a, b in zip(got, wanted))
    panel = {"top": (0, 0, width, PANEL), "bottom": (0, height - PANEL, width, PANEL), "left": (0, 0, PANEL, height), "right": (width - PANEL, 0, PANEL, height)}[edge]
    free = {"top": (0, PANEL, width, height - PANEL), "bottom": (0, 0, width, height - PANEL), "left": (PANEL, 0, width - PANEL, height), "right": (0, 0, width - PANEL, height)}[edge]
    tops = [box[1:] for box in boxes(name) if box[0] == "top"]
    if len(tops) != 1 or not close(tops[0], panel) or not close([screen["workarea"][k] for k in ("x", "y", "width", "height")], free):
        return False
    at = (int((panel[0] + panel[2] / 2) * scale), int((panel[1] + panel[3] / 2) * scale))
    return all(abs(a - b) < 12 for a, b in zip(colour(name, at), COLOUR))


def shown(names, monitors, edge, what):
    wrong = []

    def all_right():
        wrong[:] = [f"{name} {size} at {scale}: {boxes(name)}" for name, (size, scale) in zip(names, monitors) if not right(name, size, scale, edge)]
        return not wrong
    began = time.time()
    ok = until(all_right, 40)
    lit = {o["name"] for o in ipc("window-rules/list-outputs")}
    check(ok and lit == set(names[:len(monitors)]), f"{what}, panel {edge}: {len(monitors)} right after {time.time() - began:.1f} s{'; wrong: ' + '; '.join(wrong) if wrong else ''}")


wayfire = compositor([(FULL, f"{n * 1920},0", 1) for n in range(4)])
names = [f"HEADLESS-{n}" for n in range(1, 5)]
label = lambda monitors: " + ".join(f"{size} at {scale}" for size, scale in monitors)
state["settings"]["panels"] = [{"id": "bar", "position": TABLE[0][0], "height": PANEL}]
configure(names, TABLE[0][1])
shell = start([])
for edge, monitors, extra in TABLE:
    state["settings"]["panels"] = [{"id": "bar", "position": edge, "height": PANEL}]
    configure(names, monitors)
    shown(names, monitors, edge, label(monitors))
    if extra:
        width, height = pixels(extra[0])
        new = add_output(width, height)  # as the monitor comes: its scale is chosen a moment later
        ipc("wayfire/set-config-options", {f"output:{new}/scale": extra[1]})
        ordered = names[:len(monitors)] + [new]
        shown(ordered, monitors + [(f"{width}x{height}", extra[1])], edge, f"  {label([extra])} plugged in")
        ipc("wayfire/destroy-headless-output", {"output": new})
        shown(names, monitors, edge, "  and removed")
check(shell.poll() is None, "the shell ran through all of it")

if os.environ.get("COST"):
    shell.terminate(); shell.wait()
    state["settings"]["panels"] = [{"id": "bar", "position": "bottom", "height": PANEL}]
    for count in range(1, 5):
        monitors = [(FULL, 1)] * count
        configure(names, monitors)
        time.sleep(2)
        began = time.time()
        shell = start([])
        until(lambda: all(right(name, *monitor, "bottom") for name, monitor in zip(names, monitors)), 60)
        ready = time.time() - began
        native, web = settled(shell.pid)
        sys.stdout.write(f"COST {count} x {FULL}: all panels drawn after {ready:.1f} s; shell {native:.0f} MB, web processes {web:.0f} MB\n")
        shell.terminate(); shell.wait()
        until(lambda: not any(len(boxes(name)) for name in names[:count]), 10)
finish(wayfire)
