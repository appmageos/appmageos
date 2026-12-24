# Run by headless.sh inside the shell builder: the wallpaper on every monitor, and the lock screen over all of them.
# This compositor has no session-lock plugin, so the lock screen covers the monitors with layer surfaces (a session
# started before the update). The real lock is checked in scripts/test/shell-live/lock.py.
import json, os, subprocess, sys
from session import GREEN, SETTINGS, add_output, backdrop, check, compositor, finish, ipc, routes, settled, shows, start, surfaces, until

unlock = False
routes["/unlock"] = lambda _: ("text/plain", b"yes" if unlock else b"no")
wayfire = compositor([("1920x1080", "0,0", 1)])

try:
    # The desktop.
    shell = start([])
    first = next(iter(surfaces()))
    page = lambda output: any(n != "appmage-backdrop" and l == "background" for n, l, _, _ in surfaces().get(output, []))
    check(until(lambda: page(first)), f"desktop: the page is on {first}")
    alone = settled(shell.pid)
    second = add_output(1366, 768)
    check(until(backdrop(second, (1366, 768), "background")), f"desktop: {second}, plugged in later, has a backdrop of its own size")
    shows(second, GREEN, "desktop")
    both = settled(shell.pid)
    sys.stdout.write(f"INFO one more monitor (1366x768): shell {both[0] - alone[0]:+.1f} MB, web pages {both[1] - alone[1]:+.1f} MB (web pages in all: {both[1]:.0f} MB)\n")
    check(page(first) and not page(second), "desktop: the page stayed on the main monitor")

    # Another main monitor, chosen in Settings.
    os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
    open(SETTINGS, "w").write(json.dumps({"mainMonitor": second}))
    check(until(lambda: page(second) and not page(first)), f"desktop: the page moves to {second} when it is chosen as main")
    check(until(backdrop(first, (1920, 1080), "background")), f"desktop: {first} has the backdrop instead")
    shows(first, GREEN, "desktop")

    # The main one unplugged, with the panels on it, then back.
    ipc("wayfire/destroy-headless-output", {"output": second})
    check(until(lambda: page(first) and len(surfaces()) == 1), f"desktop: {second} unplugged, the page is back on {first}")
    check(all(n != "appmage-backdrop" for n, *_ in surfaces()[first]), "desktop: no backdrop is left over")
    check(shell.poll() is None, "desktop: the shell is still running")
    shell.terminate()
    shell.wait(20)

    # The lock screen, with a monitor plugged in while locked, then unlocked.
    second = add_output(1366, 768)
    open(SETTINGS, "w").write(json.dumps({"mainMonitor": second}))
    lock = start(["--lock-mode"])
    check(until(backdrop(first, (1920, 1080), "overlay")), f"lock: {first} is covered while the page is on {second}")
    third = add_output(1280, 1024)
    check(until(backdrop(third, (1280, 1024), "overlay")), f"lock: {third}, plugged in while locked, is covered")
    shows(third, GREEN, "lock")
    ipc("wayfire/destroy-headless-output", {"output": second})
    locked = lambda s: any(l == "overlay" for _, l, _, _ in s)
    check(until(lambda: len(surfaces()) == 2 and all(map(locked, surfaces().values())) and any(n != "appmage-backdrop" for n, *_ in surfaces()[first])),
          f"lock: {second} unplugged, the page is on {first} and {third} is still covered")
    unlock = True
    try:
        lock.wait(20)
        check(True, "lock: unlocking ends the lock screen")
    except subprocess.TimeoutExpired:
        check(False, "lock: unlocking ends the lock screen")
        lock.kill()
    check(until(lambda: not any(surfaces().values()), 5), "lock: nothing is left on any monitor")
    check(wayfire.poll() is None, "the compositor is still running")
finally:
    finish(wayfire)
