# Panels on every monitor: the same as on the main one, none, or a monitor's own; plugged in and removed; and a panel
# goes on working when the copies that share its web process are closed. Three monitors of different size and scale.
import json, time
from session import add_output, boxes, check, colour, compositor, finish, ipc, routes, start, until

BAR, DOCK = 32, 56
GREY, BLUE = (90, 90, 90), (30, 60, 200)
state = {"settings": {"presetMode": "custom", "panels": [{"id": "bar", "position": "top", "height": BAR}, {"id": "dock", "position": "bottom", "height": DOCK}]}, "colour": GREY}
outputs = []

PAGE = """<!doctype html><script type="importmap">{"imports": {"@appmage/app-sdk/hosting": "/hosting.js", "@appmage/app-sdk/presets": "/presets.js"}}</script>
<body style="margin:0;height:100vh"><script>window.Logger = class { warn() {} info() {} debug() {} error() {} };</script><script type="module">
const read = async () => (await fetch("/state")).json();
if (new URLSearchParams(location.search).get("overlay")) {
  const name = new URLSearchParams(location.search).get("panelId") + "@" + (new URLSearchParams(location.search).get("output") || "main");
  setInterval(async () => {
    const colour = String((await read()).colour);
    document.body.style.background = `rgb(${colour})`;
    fetch("/drawn?" + new URLSearchParams({ name, colour, hidden: document.hidden, size: `${innerWidth}x${innerHeight}` }));
  }, 200);
} else {
  const { PanelWindows } = await import("/client/PanelWindows.js");
  let settings = (await read()).settings;
  const panels = new PanelWindows(() => ({ settings, presetMode: settings.presetMode }));
  const tell = () => fetch("/outputs?list=" + encodeURIComponent(JSON.stringify(window.__appmageOutputs || [])));
  window.addEventListener("appmage-outputs", tell);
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


def told(query):
    outputs[:] = json.loads(query["list"][0])
    return "text/plain", b""


def drew(query):
    drawn[query["name"][0]] = {**{key: value[0] for key, value in query.items()}, "at": time.time()}
    return "text/plain", b""


drawn = {}
routes["/drawn"] = drew
routes["/outputs"] = told
top = lambda output: sorted(box[1:] for box in boxes(output) if box[0] == "top")
workarea = lambda output: next(tuple(o["workarea"][k] for k in ("x", "y", "width", "height")) for o in ipc("window-rules/list-outputs") if o["name"] == output)


def choose(output, **choice):
    description = next(o["description"] for o in outputs if o["name"] == output)
    state["settings"].setdefault("monitors", {})[description] = choice


def both(output, width, height, what):
    wanted = sorted([(0, 0, width, BAR), (0, height - DOCK, width, DOCK)])
    ok = until(lambda: top(output) == wanted and workarea(output) == (0, BAR, width, height - BAR - DOCK))
    check(ok, f"{what}: {output} has both panels and windows keep clear of them ({top(output)}, {workarea(output)})")


def bare(output, width, height, what):
    check(until(lambda: not top(output) and workarea(output) == (0, 0, width, height)), f"{what}: {output} has no panel and windows use all of it ({top(output)}, {workarea(output)})")


def alive(output, wanted, what):
    state["colour"] = wanted
    ok = until(lambda: all(abs(a - b) < 12 for a, b in zip(colour(output, (200, 10)), wanted)), 15)
    page = drawn.get(f"bar@{'main' if output == main else output}", {})
    check(ok, f"{what}: the panel on {output} still draws (pixel {colour(output, (200, 10))}, its page {time.time() - page.get('at', 0):.1f} s ago: {page})")


wayfire = compositor([("1366x768", "0,0", 1), ("2560x1440", "1366,0", 1.25), ("1080x1920", "3414,0", 1)])
main, wide, tall = "HEADLESS-1", "HEADLESS-2", "HEADLESS-3"
shell = start([])
both(main, 1366, 768, "at the start")
both(wide, 2048, 1152, "at the start")
both(tall, 1080, 1920, "at the start")
alive(main, BLUE, "at the start")
alive(wide, GREY, "at the start")

choose(wide, panels="none")
bare(wide, 2048, 1152, "a monitor without panels")
both(main, 1366, 768, "beside it")
both(tall, 1080, 1920, "beside it")
alive(main, BLUE, "after its copies on one monitor closed")
alive(tall, GREY, "after its copies on one monitor closed")

choose(tall, panels=[{"id": "bar", "position": "left", "height": 64}])
check(until(lambda: top(tall) == [(0, 0, 64, 1920)] and workarea(tall) == (64, 0, 1016, 1920)), f"a panel of its own, on the left ({top(tall)}, {workarea(tall)})")
both(main, 1366, 768, "with another one's own panels")

new = add_output(1280, 720)
both(new, 1280, 720, "plugged in")
alive(new, BLUE, "plugged in")
ipc("wayfire/destroy-headless-output", {"output": new})
check(until(lambda: len(outputs) == 3), f"removed: the page knows the monitors that are left ({[o['name'] for o in outputs]})")
time.sleep(1)
both(main, 1366, 768, "after one was removed")
check(top(tall) == [(0, 0, 64, 1920)] and not top(wide), "after one was removed: the others keep their panels")
alive(main, GREY, "after one was removed")

choose(wide, panels="same")
both(wide, 2048, 1152, "the same panels again")
state["settings"]["panels"][0]["height"] = 48
check(until(lambda: (0, 0, 1366, 48) in top(main) and (0, 0, 2048, 48) in top(wide)), f"the main monitor's panels changed, and so did the copies ({top(main)}, {top(wide)})")
alive(wide, BLUE, "made again")
check(shell.poll() is None, "the shell ran through all of it")
shell.terminate(); shell.wait()
finish(wayfire)
