# How the workspaces of two monitors belong together (appmage/workspace-mode), with real keys and windows: all switch
# at once, only the main monitor switches, or each by itself. Then monitors that come and go.
import os, subprocess, time
from session import RUN, add_output, check, compositor, finish, ipc, until

os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)
XML = "/usr/share/wayland-protocols/staging/ext-workspace/ext-workspace-v1.xml"
subprocess.run(["sh", "-c", f"cd {RUN} && wayland-scanner client-header {XML} ext-workspace.h && wayland-scanner private-code {XML} ext-workspace.c && cc -I. -o workspace-client /workspace/scripts/test/multi-monitor/workspace-client.c ext-workspace.c -lwayland-client"], check=True)
LEFT, RIGHT = "HEADLESS-1", "HEADLESS-2"
wayfire = compositor([("1280x720", "0,0", 1), ("1024x768", "1280,0", 1)], plugins="ipc ipc-rules stipc vswitch wm-actions appmage-remote",
                     more="[vswitch]\nduration = 100ms\nbinding_right = <ctrl> <alt> KEY_RIGHT\nbinding_left = <ctrl> <alt> KEY_LEFT\nbinding_3 = <ctrl> <alt> KEY_3\n")
programs = []


def state():
    return ipc("appmage/get-workspaces")


def at(output):
    """(column, row, columns, rows) of a monitor."""
    return next(((t["workspaceX"], t["workspaceY"], t["gridWidth"], t["gridHeight"]) for t in state()["targets"] if t["output"] == output and t["current"]), None)


def expect(places, what):
    ok = until(lambda: all(at(output) == place for output, place in places.items()), 4)
    check(ok, f"{what} ({ {output: at(output) for output in places} })")


def point(output):
    ipc("stipc/move_cursor", {"x": 200 if output == LEFT else 1500, "y": 300})
    ipc("stipc/feed_button", {"mode": "full", "combo": "BTN_LEFT"})
    until(lambda: ipc("window-rules/get-focused-output")["info"]["name"] == output, 3)


def press(key):
    ipc("stipc/feed_key", {"key": "KEY_LEFTCTRL", "state": True})
    ipc("stipc/feed_key", {"key": "KEY_LEFTALT", "state": True})
    for down in (True, False):
        ipc("stipc/feed_key", {"key": key, "state": down})
    ipc("stipc/feed_key", {"key": "KEY_LEFTALT", "state": False})
    ipc("stipc/feed_key", {"key": "KEY_LEFTCTRL", "state": False})
    time.sleep(0.4)


def others(expected, what, *ask):
    """What another program sees through ext-workspace-v1, one line per group; with `ask` it switches first."""
    see = lambda *args: subprocess.run([RUN + "/workspace-client", *args], capture_output=True, text=True).stdout.split("\n")[:-1]
    if ask:
        see(*ask)
    ok = until(lambda: sorted(see()) == sorted(expected), 4)
    check(ok, f"other programs: {what} ({see()})")


def mode(name, main=RIGHT):
    return ipc("appmage/workspace-mode", {"mode": name, "main": main})


def window(output):
    views = lambda: {v["id"]: v for v in ipc("window-rules/list-views") if v.get("role") == "toplevel" and v.get("mapped")}
    before = set(views())
    programs.append(subprocess.Popen(["gst-launch-1.0", "-q", "videotestsrc", "!", "video/x-raw,width=320,height=200,framerate=5/1", "!", "waylandsink"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    until(lambda: len(set(views()) - before) == 1)
    new = (set(views()) - before).pop()
    ipc("window-rules/configure-view", {"id": new, "output_id": next(o["id"] for o in ipc("window-rules/list-outputs") if o["name"] == output), "geometry": {"x": 100, "y": 100, "width": 320, "height": 200}})
    until(lambda: views()[new]["output-name"] == output)
    return lambda: views()[new]


def seen(view, output, size):
    g = view()["geometry"]
    return view()["output-name"] == output and 0 <= g["x"] < size[0] and 0 <= g["y"] < size[1]


try:
    check(state()["workspaceMode"] == "together", "all monitors together is the start")
    ipc("appmage/configure-workspaces", {"width": 3, "height": 1})
    expect({LEFT: (0, 0, 3, 1), RIGHT: (0, 0, 3, 1)}, "the number of workspaces is that of both monitors")
    left, right = window(LEFT), window(RIGHT)
    for output in (LEFT, RIGHT):
        point(output)
        press("KEY_RIGHT")
        expect({LEFT: (1, 0, 3, 1), RIGHT: (1, 0, 3, 1)}, f"together: the shortcut on {output} switches both")
        check(not seen(left, LEFT, (1280, 720)) and not seen(right, RIGHT, (1024, 768)), "and the windows of both are away")
        press("KEY_LEFT")
        expect({LEFT: (0, 0, 3, 1), RIGHT: (0, 0, 3, 1)}, "and back")
    ipc("appmage/set-workspace", {"x": 2, "y": 0, "output": LEFT, "instant": True})
    expect({LEFT: (2, 0, 3, 1), RIGHT: (2, 0, 3, 1)}, "together: chosen in the overview")
    others(["2: 1 2 3*"], "one group with both monitors")
    others(["2: 1 2* 3"], "they can switch", "0", "2")
    expect({LEFT: (1, 0, 3, 1), RIGHT: (1, 0, 3, 1)}, "and both went there")
    ipc("appmage/set-workspace", {"x": 2, "y": 0, "output": LEFT, "instant": True})
    third = add_output(800, 600)
    expect({third: (2, 0, 3, 1)}, "a monitor added now shows the same workspace")

    mode("main")
    expect({RIGHT: (2, 0, 3, 1), LEFT: (0, 0, 1, 1), third: (0, 0, 1, 1)}, "main only: the others have one workspace")
    check(state()["mainOutput"] == RIGHT, "and the main one is named")
    others(["1: 1*", "1: 1 2 3*", "1: 1*"], "a group for each monitor")
    check(until(lambda: seen(left, LEFT, (1280, 720)), 3), f"what is on the left one is there ({left()['geometry']})")
    ipc("appmage/set-workspace", {"x": 0, "y": 0, "output": LEFT})
    expect({RIGHT: (0, 0, 3, 1)}, "a switch asked for on the left one is for the main one")
    point(LEFT)
    press("KEY_RIGHT")
    expect({RIGHT: (1, 0, 3, 1), LEFT: (0, 0, 1, 1)}, "so is the shortcut")
    press("KEY_3")
    expect({RIGHT: (2, 0, 3, 1), LEFT: (0, 0, 1, 1)}, "and the shortcut with a number")
    check(seen(left, LEFT, (1280, 720)) and not seen(right, RIGHT, (1024, 768)), "the left window stayed, the main monitor's is away")
    point(RIGHT)
    press("KEY_LEFT")
    expect({RIGHT: (1, 0, 3, 1)}, "on the main one it moves one step, not two")
    ipc("appmage/configure-workspaces", {"width": 4, "height": 1, "output": LEFT})
    expect({RIGHT: (1, 0, 4, 1), LEFT: (0, 0, 1, 1)}, "the number of workspaces is the main one's")
    mode("main", LEFT)
    expect({LEFT: (0, 0, 4, 1), RIGHT: (0, 0, 1, 1)}, "another monitor becomes the main one")
    check(until(lambda: seen(right, RIGHT, (1024, 768)), 3), f"the window that was away is there ({right()['geometry']})")
    mode("main", third)
    ipc("wayfire/destroy-headless-output", {"output": third})
    expect({LEFT: (0, 0, 4, 1), RIGHT: (0, 0, 1, 1)}, "the main monitor is unplugged: the first one stands in")

    mode("each")
    expect({LEFT: (0, 0, 4, 1), RIGHT: (0, 0, 4, 1)}, "each on its own: both have workspaces")
    point(RIGHT)
    press("KEY_RIGHT")
    expect({LEFT: (0, 0, 4, 1), RIGHT: (1, 0, 4, 1)}, "the shortcut switches the monitor in use only")
    others(["1: 1* 2 3 4", "1: 1 2* 3 4"], "each group has its own active one")
    mode("together")
    expect({LEFT: (1, 0, 4, 1), RIGHT: (1, 0, 4, 1)}, "together again: the others go where the main one is")
    check("error" in ipc("appmage/workspace-mode", {"mode": "x"}), "an unknown choice is refused")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    for program in programs:
        program.kill()
    finish(wayfire)
