# Run by headless.sh inside the shell builder: the panel and the menus are on the screen however the monitors are arranged.
# GDK guesses the monitor of a window that is not shown yet: the one at the layout's corner (0,0). WebKit draws a page
# only once its window is on a monitor, and GTK shows a window only once it has something to draw. So with no monitor at
# that corner a transparent window stayed off the screen for ever: no panel, no menus.
import collections, json, os, queue, re, time
from pages import desktop_clicks
from screen import LEFT, RIGHT, SIZES, all_there, empty, near, power
from session import RUN, SETTINGS, check, colour, compositor, finish, ipc, start, surfaces, until

# (what, left monitor's position, right monitor's, main monitor)
ARRANGEMENTS = [
    ("side by side from the corner", "0,0", "1366,0", RIGHT),
    ("the left one lower", "0,96", "1366,0", RIGHT),
    ("the left one lower, and the main one", "0,96", "1366,0", LEFT),
    ("the right one lower, the left one higher than the corner", "0,-300", "1366,500", RIGHT),
    ("both away from the corner", "500,300", "1866,300", RIGHT),
    ("both at negative positions", "-3286,-1080", "-1920,-1080", RIGHT),
    ("one above the other, shifted", "300,0", "0,768", RIGHT),
]


def arrange(left, right):
    ipc("wayfire/set-config-options", {f"output:{LEFT}/position": left, f"output:{RIGHT}/position": right})
    time.sleep(0.5)


def run(mode=(), **env):
    os.environ.update(env)
    process = start(list(mode))
    for key in env:
        del os.environ[key]
    return process


def end(process):
    process.terminate()
    process.wait(10)
    time.sleep(1.2)  # a page that just ended may still hold a request for the next one (pages.py)
    until(lambda: not any(surfaces().values()), 5)


def frames():
    """How many frames each window of the traced shell has sent to the compositor."""
    log = open(RUN + "/shell.log", errors="replace").read()
    return collections.Counter(re.findall(r"(wl_surface#\d+)\.commit\(\)", log))


def main_monitor(name):
    open(SETTINGS, "w").write(json.dumps({"mainMonitor": name}))


def position(output):
    box = next(o["geometry"] for o in ipc("window-rules/list-outputs") if o["name"] == output)
    return box["x"], box["y"]


os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
wayfire = compositor([("1366x768", "0,0", 1), ("1920x1080", "1366,0", 1)], plugins="ipc ipc-rules stipc")
try:
    for what, left, right, main in ARRANGEMENTS:
        main_monitor(main)
        arrange(left, right)
        shell = run()
        all_there(what, main, (LEFT, RIGHT))
        end(shell)

    # The monitor at the corner goes away while the desktop runs, and the desktop starts again without it.
    arrange("0,0", "1366,0")
    main_monitor(RIGHT)
    shell = run()
    until(lambda: any(layer == "top" for _, layer, *_ in surfaces()[RIGHT]))
    power(False, LEFT)
    until(lambda: set(surfaces()) == {RIGHT}, 5)
    all_there("the monitor at the corner unplugged", RIGHT, (RIGHT,))
    end(shell)
    shell = run()
    all_there("started without the monitor at the corner", RIGHT, (RIGHT,))
    end(shell)
    power(True, LEFT)
    until(lambda: set(surfaces()) == {LEFT, RIGHT}, 5)

    # What keeps a transparent window on the screen must not cost anything: no frames while nothing changes, and no clicks.
    arrange("0,96", "1366,0")
    shell = run(WAYLAND_DEBUG="client")
    all_there("traced", RIGHT, (LEFT, RIGHT))
    time.sleep(3)
    before = frames()
    time.sleep(5)
    drawn = frames() - before
    check(before.total() > 0 and drawn.total() <= 5, f"an idle desktop draws nothing ({drawn.total()} frames in 5 s, {before.total()} before that)")
    x, y = position(RIGHT)
    for at in ((0, 48), (0, 49), (960, 540), (1919, 1079)):
        empty(desktop_clicks)
        ipc("stipc/move_cursor", {"x": x + at[0], "y": y + at[1]})
        ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
        try:
            got = desktop_clicks.get(timeout=3)
        except queue.Empty:
            got = None
        check(got is not None, f"a click at {at} with no menu open reaches the desktop ({got})")
    end(shell)
    check("is not on the screen" not in open(RUN + "/shell.log", errors="replace").read(), "no window was reported as never shown")

    # The other windows of the same shell: sign-in, lock, an app such as the installer, a transparent overlay of its own.
    for what, mode in (("sign-in", ["--login-mode"]), ("the lock screen", ["--lock-mode"]),
                       ("the installer's window", ["--app-mode", "--app-id", "org.appmage.Installer", "--app-url", "http://localhost:7070/installer", "--fullscreen"]),
                       ("an overlay of its own", ["--overlay-mode", "--overlay-title", "Overlay", "--overlay-url", "http://localhost:7070/overlay"])):
        shell = run(mode)
        seen = lambda: [name for name in SIZES if near(name, None, (20, 160, 60))]
        check(until(seen, 20), f"{what} is on the screen with no monitor at the corner (seen on {seen()}, pixels {[colour(name) for name in SIZES]})")
        end(shell)
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    finish(wayfire)
