# A window dragged with Shift held goes to a zone of the monitor under the pointer: two columns, three from 2:1, four
# from 3:1, two of them between two, and the upper or lower half near the top or bottom. Without Shift the edges snap
# as always. A real window, a real pointer and real keys, on monitors of three shapes.
import os, subprocess, time
from session import RUN, check, compositor, finish, ipc, until

os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)
SHAPES = {"HEADLESS-1": (1920, 1080), "HEADLESS-2": (3440, 1440), "HEADLESS-3": (5120, 1440)}
AT = {"HEADLESS-1": 0, "HEADLESS-2": 1920, "HEADLESS-3": 5360}
wayfire = compositor([(f"{w}x{h}", f"{AT[o]},0", 1) for o, (w, h) in SHAPES.items()],
                     plugins="ipc ipc-rules stipc appmage-remote wm-actions move grid", more="[move]\nactivate = <super> BTN_LEFT\nenable_snap = true\n")
program = None


def window():
    return next((v for v in ipc("window-rules/list-views") if v.get("role") == "toplevel" and v.get("mapped")), None)


def cursor(output, x, y):
    ipc("stipc/move_cursor", {"x": AT[output] + x, "y": y})
    time.sleep(0.05)


def key(name, down):
    ipc("stipc/feed_key", {"key": name, "state": down})


def drag(output, fx, fy, shift=True, let_go_early=False):
    """Takes the window in its middle, and drops it at a share of a monitor."""
    v = window()
    g, w, h = v["geometry"], *SHAPES[output]
    cursor(v["output-name"], g["x"] + g["width"] / 2, g["y"] + g["height"] / 2)
    key("KEY_LEFTMETA", True)
    ipc("stipc/feed_button", {"mode": "press", "combo": "BTN_LEFT"})
    key("KEY_LEFTMETA", False)
    if shift:
        key("KEY_LEFTSHIFT", True)
    for step in (0.45, 0.5):
        cursor(output, w * step, h * 0.5)
    for _ in range(2):
        cursor(output, min(w - 1, max(0, w * fx)), min(h - 1, max(0, h * fy)))
    if shift and let_go_early:
        key("KEY_LEFTSHIFT", False)
        cursor(output, w * fx + 1, h * fy)
    ipc("stipc/feed_button", {"mode": "release", "combo": "BTN_LEFT"})
    if shift and not let_go_early:
        key("KEY_LEFTSHIFT", False)
    time.sleep(0.5)


def expect(output, share, what):
    w, h = SHAPES[output]
    wanted = [share[0] * w, share[1] * h, share[2] * w, share[3] * h]
    got = lambda: [window()["geometry"][k] for k in ("x", "y", "width", "height")]
    ok = until(lambda: window()["output-name"] == output and all(abs(a - b) <= 2 for a, b in zip(got(), wanted)), 3)
    check(ok, f"{output}: {what} (wanted {[round(n) for n in wanted]}, {window()['output-name']} {[round(n) for n in got()]})")


try:
    program = subprocess.Popen(["gst-launch-1.0", "-q", "videotestsrc", "!", "video/x-raw,width=400,height=300,framerate=5/1", "!", "waylandsink"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    check(until(window), "a window opens")
    third, quarter = 1 / 3, 1 / 4
    for output, fx, fy, share, what in (
        ("HEADLESS-1", 0.3, 0.5, (0, 0, 0.5, 1), "the left half"),
        ("HEADLESS-1", 0.7, 0.9, (0.5, 0.5, 0.5, 0.5), "the lower right"),
        ("HEADLESS-1", 0.5, 0.5, (0, 0, 1, 1), "between them: all of it"),
        ("HEADLESS-2", 0.5, 0.5, (third, 0, third, 1), "the middle third"),
        ("HEADLESS-2", 0.34, 0.5, (0, 0, 2 * third, 1), "between two: two thirds"),
        ("HEADLESS-2", 0.99, 0.1, (2 * third, 0, third, 0.5), "the top of the right third"),
        ("HEADLESS-3", 0.12, 0.5, (0, 0, quarter, 1), "the first of four"),
        ("HEADLESS-3", 0.51, 0.5, (quarter, 0, 0.5, 1), "between the second and third: the centre"),
        ("HEADLESS-3", 0.9999, 0.5, (0.75, 0, quarter, 1), "at the very edge: the last of four, not half"),
    ):
        drag(output, fx, fy)
        expect(output, share, what)
    drag("HEADLESS-1", 0, 0.5, shift=False)
    expect("HEADLESS-1", (0, 0, 0.5, 1), "without Shift the left edge snaps to half, as before")
    drag("HEADLESS-3", 0.6, 0.5, let_go_early=True)
    got = window()["geometry"]
    check(window()["output-name"] == "HEADLESS-3" and got["height"] < 1400, f"Shift let go before the drop: it stays where it was dropped ({got})")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    if program:
        program.kill()
    finish(wayfire)
