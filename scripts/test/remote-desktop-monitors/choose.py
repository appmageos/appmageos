# Run by headless.sh inside its container. The viewer chooses what it sees while it stays connected: another monitor, all
# of them in one picture, or the one in use. Judged by the pictures that arrive and by where the pointer lands.
import os, time

os.environ["PLUGINS"] = "appmage-remote"
from session import INPUTD, Viewer, check, choose_main, compositor, cursor, finish, ipc, signaling, start, stop, until, worker

RED, GREEN, BLUE, BLACK = (255, 0, 0), (0, 255, 0), (0, 0, 255), (0, 0, 0)
# Name: left, top, width, height in the layout, and the colour of the window that covers it.
# Small ones: pictures are made and read by the processor here.
DESK = {"HEADLESS-1": (0, 0, 640, 360, RED), "HEADLESS-2": (640, 0, 512, 384, GREEN), "HEADLESS-3": (1152, 0, 360, 640, BLUE)}
windows = {}


def like(seen, want):
    return all(abs(a - b) < 60 for a, b in zip(seen, want))


def shows(viewer, size, colour):
    """The whole picture is `colour`, or for a function what it gives for each spot (a fraction of the width and height)."""
    def test():
        picture = viewer.picture
        if not picture or (picture["width"], picture["height"]) != size:
            return False
        want = colour if callable(colour) else lambda x, y: colour
        return all(like(picture["spots"][y][x], want((2 * x + 1) / 24, (2 * y + 1) / 16)) for x in range(12) for y in range(8))
    return until(test, 20)


def seen(viewer):
    picture = viewer.picture or {"width": 0, "height": 0, "spots": [[None]]}
    return f"{picture['width']}x{picture['height']}, first spot {picture['spots'][0][0]}"


def view(**wish):
    signaling.said[:] = [m for m in signaling.said if m["type"] not in ("view-monitor-result", "monitors")]
    signaling.say({"type": "view-monitor", **wish})
    until(lambda: signaling.last("view-monitor-result"), 15)
    return signaling.last("view-monitor-result") or {}


def use(name):
    """Somebody at the computer goes on in the window on that monitor."""
    ipc("appmage/move-to-output", {"id": windows[name], "output": name, "focus": True})


def lands(viewer, x, y, want):
    viewer.input(type="pointer-motion-absolute", normalizedX=x, normalizedY=y)
    return until(lambda: all(abs(a - b) <= 2 for a, b in zip(cursor(), want)), 3)


def together(places):
    """The colour of each spot of the picture of all monitors."""
    width, height = max(x + w for x, _, w, _, _ in places), max(y + h for _, y, _, h, _ in places)
    colour = lambda fx, fy: next((c for x, y, w, h, c in places if x <= fx * width < x + w and y <= fy * height < y + h), BLACK)
    return (width, height), colour


choose_main("HEADLESS-1")
desk = compositor([("640x360", "0,0", "normal"), ("512x384", "640,0", "normal"), ("640x360", "1152,0", "90")],
                  plugins="ipc ipc-rules appmage-a11y appmage-remote")
for name, place in DESK.items():
    known = {v["id"] for v in ipc("window-rules/list-views")}
    start("window", "gst-launch-1.0", "-q", "videotestsrc", "pattern=solid-color", f"foreground-color=0xff{'%02x%02x%02x' % place[4]}", "!",
          f"video/x-raw,width={place[2] // 2},height={place[3] // 2},framerate=5/1", "!", "waylandsink", "fullscreen=true", "sync=true")
    find = lambda: [v["id"] for v in ipc("window-rules/list-views") if v["id"] not in known and v.get("mapped") and v.get("role") == "toplevel"]
    check(until(find, 40), f"a window on {name}")
    windows[name] = find()[0]
    ipc("appmage/move-to-output", {"id": windows[name], "output": name})
time.sleep(1)
broker = start("inputd", INPUTD, "test")

media, viewer = worker(), Viewer()
until(lambda: viewer.state == "connected" and viewer.packets > 0, 40)
check((signaling.last("worker-ready") or {}).get("capabilities", {}).get("monitorChoice") is True, "the viewer is told that it can choose")
signaling.say({"type": "display-target", "width": 3840, "height": 2160, "dpr": 1})
until(lambda: signaling.last("monitors"), 5)
told = signaling.last("monitors") or {"list": []}
check([(m["name"], m["x"], m["y"], m["width"], m["height"], m["main"]) for m in sorted(told["list"], key=lambda m: m["name"])]
      == [(name, *place[:4], name == "HEADLESS-1") for name, place in DESK.items()] and told["shown"] == "HEADLESS-1", f"and which monitors there are, by their places ({told})")
offers = sum(m["type"] == "offer" for m in signaling.said)

for name in ("HEADLESS-1", "HEADLESS-2", "HEADLESS-3", "HEADLESS-1"):
    x, y, width, height, colour = DESK[name]
    asked = time.time()
    result = view(name=name)
    check(result.get("ok") is True and result.get("shown") == name, f"{name}: answered ({result})")
    check(shows(viewer, (width, height), colour), f"{name}: its picture arrives, upright, {time.time() - asked:.1f} s after the wish ({seen(viewer)})")
    check(lands(viewer, 0.25, 0.75, (x + width / 4, y + height * 0.75)), f"{name}: the pointer lands on it ({cursor()})")

size, colours = together(list(DESK.values()))
result = view(all=True)
check(result.get("ok") is True and result.get("all") is True, f"all monitors: answered ({result})")
check(shows(viewer, size, colours), f"all monitors: one picture by their places ({seen(viewer)})")
for name, (x, y, width, height, _) in DESK.items():
    middle = (x + width / 2, y + height / 2)
    check(lands(viewer, middle[0] / size[0], middle[1] / size[1], middle), f"all monitors: the pointer lands on {name} ({cursor()})")
signaling.said[:] = [m for m in signaling.said if m["type"] != "monitors"]
extra = ipc("wayfire/create-headless-output", {"width": 640, "height": 480})["output"]["name"]
check(until(lambda: viewer.picture and viewer.picture["width"] == size[0] + 640, 12), f"one plugged in meanwhile joins the picture ({seen(viewer)})")
check(until(lambda: extra in [m["name"] for m in (signaling.last("monitors") or {"list": []})["list"]], 5), "and the list")
ipc("wayfire/destroy-headless-output", {"output": extra})
check(shows(viewer, size, colours), f"unplugged, it leaves the picture ({seen(viewer)})")

result = view(name="HEADLESS-9")
check(result.get("ok") is False and result.get("code") == "monitor-not-connected", f"a monitor that is not there: said so ({result})")
before = viewer.packets
check(until(lambda: viewer.packets > before + 10, 5) and shows(viewer, size, colours), "and the picture before goes on")

use("HEADLESS-2")
result = view(follow=True)
check(result.get("ok") is True and shows(viewer, (512, 384), GREEN), f"following: the monitor in use is shown ({result}, {seen(viewer)})")
use("HEADLESS-3")
check(shows(viewer, (360, 640), BLUE), f"following: another window is used, the view goes with it ({seen(viewer)})")
view(name="HEADLESS-1")
use("HEADLESS-2")
time.sleep(3)
check(shows(viewer, (640, 360), RED), f"a chosen monitor stays, whatever is in use ({seen(viewer)})")

signaling.say({"type": "stream-pause", "paused": True})
until(lambda: signaling.last("stream-paused"), 5)
time.sleep(1)
before = viewer.packets
result = view(all=True)
time.sleep(2)
check(result.get("ok") is True and viewer.packets == before, f"chosen during a pause: the video stays off ({viewer.packets - before} packets)")
signaling.say({"type": "stream-resume"})
check(shows(viewer, size, colours), f"then resumed: the picture chosen meanwhile ({seen(viewer)})")

check(viewer.state == "connected" and sum(m["type"] == "offer" for m in signaling.said) == offers == 0 and media.poll() is None,
      f"through all of it one connection and one worker ({viewer.state}, {media.poll()})")
started = time.time()
signaling.hang_up()
check(until(lambda: media.poll() is not None, 3) and time.time() - started < 1.5, f"all monitors shown: the worker is gone {time.time() - started:.2f} s after the viewer")
viewer.close()
check(desk[0].poll() is None and desk[1].poll() is None and broker.poll() is None, "compositor, portal and broker ran through all of it")
finish()
