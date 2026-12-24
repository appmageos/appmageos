# Run by headless.sh inside the shell builder: a real pointer click on a panel opens the overlay on that panel's
# monitor. The layout where it did not: a 1366x768 monitor on the left, and on the right the main one, 1920x1080 at
# scale 1.25, with the panel. The overlay had last been on the left one.
# Then panels at every edge: each panel's page must know its place on its monitor (PanelGeometry.js, which popups are
# placed with) exactly as the compositor laid it out, and its tooltips must be whole and on its monitor.
import json, os, time
from pages import clicks, drawn, places, requests, sets
from session import SETTINGS, boxes, check, compositor, finish, ipc, start, surfaces, until

LEFT, RIGHT = "HEADLESS-1", "HEADLESS-2"
def tooltips():
    """The shell's popups: [(output, x, y, width, height)] in their monitor's logical pixels."""
    return [(v["output-name"], *(round(v["geometry"][key]) for key in ("x", "y", "width", "height"))) for v in ipc("window-rules/list-views")
            if v.get("mapped") and v.get("type") == "unmanaged"]


def expect_tooltip(name, panel):
    """Points at the middle of a panel: its tooltip is beside it, whole, on the same monitor."""
    x, y, width, height = panel
    ipc("stipc/move_cursor", {"x": 300, "y": 300})
    until(lambda: not tooltips(), 5)
    for step in range(3):  # the pointer rests after a small movement, like a hand's
        ipc("stipc/move_cursor", {"x": 1366 + x + width // 2 + step, "y": y + height // 2 + step})
        time.sleep(0.05)
    inside = lambda tip: tip[0] == RIGHT and tip[1] >= 0 and tip[2] >= 0 and tip[1] + tip[3] <= 1536 and tip[2] + tip[4] <= 864
    check(until(lambda: len(tooltips()) == 1 and inside(tooltips()[0]), 8), f"the tooltip of the {name} panel is whole and on its monitor ({tooltips()})")


def overlay_on():
    return [name for name, views in surfaces().items() for n, layer, *_ in views if layer == "overlay"]


os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
open(SETTINGS, "w").write(json.dumps({"mainMonitor": RIGHT}))
wayfire = compositor([("1366x768", "0,0", 1), ("1920x1080", "1366,0", 1.25)], plugins="ipc ipc-rules stipc")


def expect(output, width, what):
    got = drawn.get(timeout=20)
    check(got["output"] == output and overlay_on() == [output], f"{what}: the overlay is on {output} when it draws ({got}, compositor: {overlay_on()})")
    check(abs(int(got["width"]) - width) <= 2, f"{what}: its page has that monitor's width, {width} (read {got['width']})")


try:
    shell = start([])
    check(until(lambda: any(l == "top" for _, l, *_ in surfaces()[RIGHT]) and overlay_on()), "the panel is on the main monitor and the overlay is mapped")
    for turn in ("the first click", "a click after the overlay was elsewhere again"):
        requests.put({"output": LEFT})
        expect(LEFT, 1366, "opened from the keyboard with the left monitor active")
        ipc("stipc/move_cursor", {"x": 200, "y": 300})
        ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
        before = len(clicks)
        ipc("stipc/move_cursor", {"x": 1366 + 700, "y": 20})
        ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
        check(until(lambda: len(clicks) > before, 10), f"{turn}: the panel page got the pointer's click")
        expect(RIGHT, 1536, turn)
        focused = ipc("window-rules/get-focused-output")
        check(focused.get("info", {}).get("name") == RIGHT, f"{turn}: the compositor made {RIGHT} the active monitor")
    requests.put({"surface": "panel_top"})
    got = drawn.get(timeout=20)
    check(got["output"] == RIGHT and got["moved"] == "false" and int(got["ms"]) < 200, f"opened again on the same monitor: no move ({got})")
    for panels in (
        [{"id": "bar", "position": "top", "height": 32}, {"id": "side", "position": "left", "height": 64}],
        [{"id": "side", "position": "right", "height": 64}, {"id": "dock", "position": "bottom", "height": 60}, {"id": "bar", "position": "top", "height": 32}],
        [{"id": "side", "position": "left", "height": 64}, {"id": "dock", "position": "bottom", "height": 60, "autoHide": True}],
    ):
        places.clear()
        sets.put(panels)
        laid = lambda: sorted(box for layer, *box in boxes(RIGHT) if layer == "top")
        said = lambda: sorted(list(place[1:]) for place in places.values() if place[0] == len(panels))
        names = ", ".join(p["position"] + (" (hides)" if p.get("autoHide") else "") for p in panels)
        check(until(lambda: len(laid()) == len(panels) and laid() == said(), 15), f"panels {names}: each page knows its place (compositor {laid()}, pages {said()})")
        for panel in panels:
            if not panel.get("autoHide"):
                expect_tooltip(panel["position"], places[panel["id"]][1:])
    check(shell.poll() is None and wayfire.poll() is None, "the shell and the compositor are still running")
finally:
    finish(wayfire)
