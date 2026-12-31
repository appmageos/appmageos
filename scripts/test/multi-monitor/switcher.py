# Alt+Tab with a window on each of two monitors, on what is really on the screens: the switcher shows the windows of
# both, the other monitor stays as it is meanwhile, and the chosen window gets the keyboard where it is. The switcher
# needs a graphics card: without one this check is skipped.
import glob, os, subprocess, sys, time

if not glob.glob("/dev/dri/renderD*"):
    print("SKIP the window switcher: no graphics card in this container")
    sys.exit(0)
from session import RUN, check, colour, compositor, finish, ipc, until
os.environ["WLR_RENDERER"] = "gles2"
del os.environ["LIBGL_ALWAYS_SOFTWARE"]
os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)

LEFT, RIGHT = "HEADLESS-1", "HEADLESS-2"
COLOURS = {"red": (255, 0, 0), "blue": (0, 0, 255), "green": (0, 255, 0)}
PLACE = {"x": 60, "y": 60, "width": 500, "height": 300}  # not the middle, where the switcher shows the chosen window
wayfire = compositor([("1280x720", "0,0", 1), ("1024x768", "1280,0", 1)], plugins="ipc ipc-rules stipc wm-actions appmage-remote")
outputs = {o["name"]: o["id"] for o in ipc("window-rules/list-outputs")}
windows, programs = {}, {}


def views():
    return {v["id"]: v for v in ipc("window-rules/list-views") if v.get("role") == "toplevel" and v.get("mapped")}


def window(name, output):
    before = set(views())
    programs[name] = subprocess.Popen(["gst-launch-1.0", "-q", "videotestsrc", "pattern=" + name, "!", "video/x-raw,width=500,height=300,framerate=10/1", "!", "waylandsink", "sync=true"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until(lambda: len(set(views()) - before) == 1)
    windows[name] = (set(views()) - before).pop()
    ipc("window-rules/configure-view", {"id": windows[name], "output_id": outputs[output], "geometry": PLACE})
    ipc("window-rules/focus-view", {"id": windows[name]})
    until(lambda: focused() == name)


def focused():
    now = (ipc("window-rules/get-focused-view").get("info") or {}).get("id")
    return next((name for name, id in windows.items() if id == now), None)


def key(name, down):
    ipc("stipc/feed_key", {"key": name, "state": down})


def tab(times=1):
    for _ in range(times):
        key("KEY_TAB", True)
        key("KEY_TAB", False)
        time.sleep(0.4)


def is_(output, at, name):
    want = COLOURS.get(name, (0, 0, 0))
    return lambda: all(abs(a - b) < 40 for a, b in zip(colour(output, at), want))


def shows(output, at, name, what):
    check(until(is_(output, at, name), 4), f"{what} (read {colour(output, at)})")


home, middle = (100, 100), {LEFT: (640, 360), RIGHT: (512, 384)}
try:
    window("blue", RIGHT)
    window("red", LEFT)
    check(focused() == "red", "the window on the left monitor has the keyboard")
    for here, there, mine, other in ((LEFT, RIGHT, "red", "blue"), (RIGHT, LEFT, "blue", "red")):
        key("KEY_LEFTALT", True)
        tab()
        shows(here, middle[here], other, f"Alt+Tab on {here} shows the window of {there} in the middle")
        shows(there, home, other, f"and {there} still shows it in its place")
        shows(there, middle[there], None, f"and nothing else on {there}")
        key("KEY_LEFTALT", False)
        check(until(lambda: focused() == other, 3), f"it gets the keyboard ({focused()})")
        check(until(lambda: ipc("window-rules/get-focused-output")["info"]["name"] == there, 3), f"and {there} is the active monitor")
        time.sleep(0.6)
        shows(here, home, mine, f"after it {here} shows its own window in its place")
        shows(here, middle[here], None, "and nothing of the other one")
        shows(there, home, other, f"and {there} its own")

    # The next one starts on the other monitor while the first still animates its end.
    for _ in range(4):
        before = focused()
        key("KEY_LEFTALT", True)
        tab()
        key("KEY_LEFTALT", False)
        until(lambda: focused() != before, 2)
    time.sleep(1)
    check(focused() == "red", f"four in a row end where they began ({focused()})")
    shows(LEFT, home, "red", "with every window in its place: the left one")
    shows(RIGHT, home, "blue", "and the right one")

    # A minimized window of the other monitor comes back there.
    ipc("wm-actions/set-minimized", {"view_id": windows["blue"], "state": True})
    shows(RIGHT, home, None, "a minimized window is gone from its monitor")
    key("KEY_LEFTALT", True)
    tab()
    shows(LEFT, middle[LEFT], "blue", "Alt+Tab shows it")
    shows(RIGHT, home, None, "its monitor does not yet")
    key("KEY_LEFTALT", False)
    check(until(lambda: focused() == "blue", 3), f"it gets the keyboard ({focused()})")
    shows(RIGHT, home, "blue", "and is back in its place")

    # Escape, and a window that closes meanwhile.
    key("KEY_LEFTALT", True)
    tab()
    programs["red"].terminate()
    until(lambda: windows["red"] not in views(), 5)
    time.sleep(0.5)
    shows(RIGHT, middle[RIGHT], "blue", "a window of the other monitor closes while the switcher shows: the rest stays")
    key("KEY_ESC", True)
    key("KEY_ESC", False)
    key("KEY_LEFTALT", False)
    shows(RIGHT, home, "blue", "Escape leaves everything in its place")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    for program in programs.values():
        program.kill()
    finish(wayfire)
