# Shared by arrangements.py and outages.py: is the panel on the screen, and does a menu open and get clicks on every
# monitor? Judged by the pixels on each monitor, so it needs `grim` in the container.
import queue
from pages import drawn, requests, touched
from session import check, colour, ipc, surfaces, until

LEFT, RIGHT = "HEADLESS-1", "HEADLESS-2"
MODES = {LEFT: "1366x768@60000", RIGHT: "1920x1080@60000"}
PANEL, MENU = (0x22, 0x22, 0x33), (0xC0, 0x30, 0x50)  # their colours in pages.py
SIZES = {LEFT: (1366, 768), RIGHT: (1920, 1080)}


def middle(output):
    """The middle of this monitor in the layout, where it stands now."""
    box = next(o["geometry"] for o in ipc("window-rules/list-outputs") if o["name"] == output)
    return {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}


def power(on, *outputs):
    ipc("wayfire/set-config-options", {f"output:{name}/mode": MODES[name] if on else "off" for name in outputs})


def overlay_on():
    return [name for name, views in surfaces().items() for _, layer, *_ in views if layer == "overlay"]


def workareas():
    """Per output, the part of it the compositor leaves to windows: it must not lose more than the panel's 48 pixels."""
    return {o["name"]: tuple(o["workarea"][key] for key in ("x", "y", "width", "height")) for o in ipc("window-rules/list-outputs")}


def empty(source):
    while True:
        try:
            source.get_nowait()
        except queue.Empty:
            return


def ask(output):
    empty(drawn)
    requests.put({"output": output, "show": True})


def answered():
    try:
        return drawn.get(timeout=10)
    except queue.Empty:
        return None


def near(output, at, wanted):
    return all(abs(a - b) < 12 for a, b in zip(colour(output, at), wanted))


def works(what, output):
    """A menu asked for on this monitor is on the screen within about a second, and a click on it reaches it."""
    ask(output)
    got = answered()
    there = until(lambda: overlay_on() == [output] and near(output, None, MENU), 3)
    seen = colour(output)
    empty(touched)
    ipc("stipc/move_cursor", middle(output))
    ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
    try:
        click = touched.get(timeout=3)["output"]
    except queue.Empty:
        click = None
    requests.put({"hide": True})
    check(there and got and got["placed"] == "true" and int(got["ms"]) < 1500 and click == output,
          f"{what}: a menu is on the screen of {output} and gets the click (pixel {seen}, page {got}, compositor {overlay_on()}, click on {click})")


def all_there(what, main, outputs):
    """What is on the screen: the panel on the main monitor, and a menu on each one."""
    check(until(lambda: near(main, (500, 20), PANEL), 20), f"{what}: the panel is on the screen of {main} (pixel {colour(main, (500, 20))}; compositor {surfaces()}, work areas {workareas()})")
    sizes = {name: (0, 48, w, h - 48) if name == main else (0, 0, w, h) for name, (w, h) in SIZES.items()}
    check(until(lambda: workareas() == {name: sizes[name] for name in outputs}, 3), f"{what}: the work areas are right ({workareas()})")
    for output in outputs:
        works(what, output)


def works_everywhere(what):
    all_there(what, RIGHT, (LEFT, RIGHT))
