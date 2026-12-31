# Windows and several monitors: moved to the monitor on one side (appmage/move-to-output), opened on the one asked for
# (appmage/place-next with output), and opened on the one in use otherwise. Real windows, their real geometry.
import os, subprocess
from session import RUN, check, compositor, finish, ipc, until

os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)
# The first two side by side, one above the first, and a wide one to the right, a little lower.
MAIN, RIGHT, ABOVE, WIDE = (f"HEADLESS-{n}" for n in (1, 2, 3, 4))
SIZE = {MAIN: (1280, 720), RIGHT: (1024, 768), ABOVE: (1366, 768), WIDE: (3440, 1440)}
AT = {MAIN: (0, 0), RIGHT: (1280, 0), ABOVE: (100, -768), WIDE: (2304, 200)}
wayfire = compositor([("x".join(map(str, SIZE[o])), ",".join(map(str, AT[o])), 1) for o in (MAIN, RIGHT, ABOVE, WIDE)],
                     plugins="ipc ipc-rules stipc vswitch wm-actions place grid appmage-remote")
programs = []


def views():
    return {v["id"]: v for v in ipc("window-rules/list-views") if v.get("role") == "toplevel" and v.get("mapped")}


def window():
    before = set(views())
    programs.append(subprocess.Popen(["gst-launch-1.0", "-q", "videotestsrc", "!", "video/x-raw,width=320,height=200,framerate=5/1", "!", "waylandsink"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    check(until(lambda: len(set(views()) - before) == 1), "a window opens")
    return (set(views()) - before).pop()


def place(view):
    v = views()[view]
    return v["output-name"], tuple(round(v["geometry"][k]) for k in ("x", "y", "width", "height"))


def near(got, wanted):
    return all(abs(a - b) <= 2 for a, b in zip(got, wanted))


def move(view, direction, expected, what):
    answer = ipc("appmage/move-to-output", {"id": view, "direction": direction, "focus": True})
    ok = until(lambda: place(view)[0] == expected, 4)
    check(ok and answer.get("output") == expected, f"{what} ({answer}, {place(view)})")


try:
    ids = {o["name"]: o["id"] for o in ipc("window-rules/list-outputs")}
    first = window()
    ipc("window-rules/configure-view", {"id": first, "output_id": ids[MAIN], "geometry": {"x": 320, "y": 180, "width": 640, "height": 360}})
    check(until(lambda: place(first)[0] == MAIN, 4), f"it is on the main monitor ({place(first)})")
    size = place(first)[1][2:]
    move(first, "right", RIGHT, "right goes to the next one on the right, not the far one")
    got = place(first)[1]
    if size == (640, 360):
        check(near(got, (256, 192, 512, 384)), f"it keeps its share of the screen {got}")
    check(until(lambda: ipc("window-rules/get-focused-output")["info"]["name"] == RIGHT, 3), "that monitor is the one in use now")
    second = window()
    check(until(lambda: place(second)[0] == RIGHT, 4), f"a new window opens on the monitor in use ({place(second)})")
    move(first, "right", WIDE, "right again: the wide one")
    move(first, "right", WIDE, "and there it ends")
    move(first, "left", RIGHT, "left comes back")
    move(first, "left", MAIN, "and back to the main one")
    got = place(first)[1]
    check(near(got, (320, 180, *size)) or size != (640, 360), f"to the same place and size {got}")
    move(first, "up", ABOVE, "up")
    move(first, "down", MAIN, "down")
    ipc("wm-actions/set-fullscreen", {"view_id": first, "state": True})
    check(until(lambda: place(first)[1] == (0, 0, *SIZE[MAIN]), 4), f"full screen {place(first)}")
    move(first, "right", RIGHT, "a full-screen window moves too")
    check(until(lambda: place(first)[1] == (0, 0, *SIZE[RIGHT]), 4), f"and fills the other monitor {place(first)}")
    ipc("wm-actions/set-fullscreen", {"view_id": first, "state": False})
    check("error" in ipc("appmage/move-to-output", {"id": first, "output": "DP-9"}), "a monitor that is not there is refused")
    check("error" in ipc("appmage/move-to-output", {"id": first, "direction": "sideways"}), "and an unknown direction")

    app = views()[first]["app-id"]
    for output, share in ((WIDE, (0.25, 0.25, 0.5, 0.5)), (ABOVE, (0, 0, 0.5, 1)), ("DP-9", (0.1, 0.1, 0.5, 0.5))):
        ipc("appmage/place-next", dict(zip(("x", "y", "width", "height"), share), appId=app, relative=True, output=output))
        opened = window()
        there = output if output in SIZE else ipc("window-rules/get-focused-output")["info"]["name"]
        until(lambda: place(opened)[0] == there, 4)
        on, geometry = place(opened)
        wanted = [share[i] * SIZE[there][i % 2] for i in range(2)]
        check(on == there and near(geometry[:2], wanted), f"opened on {output}: {on} {geometry}")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    for program in programs:
        program.kill()
    finish(wayfire)
