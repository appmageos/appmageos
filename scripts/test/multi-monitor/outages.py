# Run by headless.sh inside the shell builder: monitors that go away and come back must never cost the panel or the system overlay.
# Screens that sleep, a mode change, a cable or a KVM switch take every monitor away for a moment; the compositor then
# has only its stand-in, NOOP-1. Afterwards the panel must be back, and a menu must open on the monitor it is asked for
# and get the pointer's clicks (screen.py).
import json, os, time
from screen import LEFT, MODES, RIGHT, all_there, answered, ask, overlay_on, power, works, works_everywhere
from session import SETTINGS, check, compositor, finish, start, surfaces, until


def outage(gone, first=LEFT, between=0.04, back=0.25):
    """Every monitor off, one after the other, and back: the main one first. The times of a real wake are the defaults."""
    last = next(name for name in MODES if name != first)
    power(False, first)
    time.sleep(between)
    power(False, last)
    time.sleep(gone)
    power(True, RIGHT)
    time.sleep(back)
    power(True, LEFT)
    until(lambda: set(surfaces()) == set(MODES), 5)


os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
open(SETTINGS, "w").write(json.dumps({"mainMonitor": RIGHT}))
wayfire = compositor([("1366x768", "0,96", 1), ("1920x1080", "1366,0", 1)], plugins="ipc ipc-rules stipc")

try:
    shell = start([])
    until(lambda: any(l == "top" for _, l, *_ in surfaces()[RIGHT]) and overlay_on())
    works_everywhere("at the start")

    for gone in (0.33, 0.0, 0.05, 1.0, 3.0):
        outage(gone)
        works_everywhere(f"screens slept, only the stand-in for {gone} s")
    outage(0.33, first=RIGHT)
    works_everywhere("the main one gone first")
    outage(0.0, between=0.0, back=0.0)
    works_everywhere("all gone and back at once")

    ask(LEFT)
    answered()
    outage(0.5)
    works_everywhere("all gone while a menu was open")

    for name, other in ((LEFT, RIGHT), (RIGHT, LEFT)):
        ask(name)
        answered()
        power(False, name)
        check(until(lambda: overlay_on() == [other], 5), f"{name} unplugged under an open menu: the overlay is on {other} ({overlay_on()})")
        works(f"{name} unplugged under an open menu", other)
        power(True, name)
        until(lambda: name in surfaces(), 5)
        works_everywhere(f"{name} back")

    for wait in (0.0, 0.01, 0.03, 0.1):
        ask(LEFT)
        answered()
        ask(RIGHT)
        time.sleep(wait)
        power(False, RIGHT)
        got = answered()
        check(got is not None, f"{RIGHT} unplugged {wait} s into a move: the request is answered ({got})")
        works(f"{RIGHT} unplugged {wait} s into a move", LEFT)
        power(True, RIGHT)
        until(lambda: RIGHT in surfaces(), 5)
        works_everywhere(f"{RIGHT} back after a move")

    ask(RIGHT)
    answered()
    for turn in range(10):
        ask(LEFT if turn % 2 else RIGHT)
        outage(0.1 * (turn % 4), first=(LEFT, RIGHT)[turn % 2], between=0.05 * (turn % 3), back=0.1 * (turn % 2))
        answered()
    works_everywhere("ten times in a row")

    # A laptop on its own: the same sleep with one monitor, which then covers the corner.
    power(False, LEFT)
    until(lambda: set(surfaces()) == {RIGHT}, 5)
    for gone in (0.33, 0.0, 2.0):
        power(False, RIGHT)
        time.sleep(gone)
        power(True, RIGHT)
        until(lambda: set(surfaces()) == {RIGHT}, 5)
        all_there(f"one monitor, asleep for {gone} s", RIGHT, (RIGHT,))

    check(shell.poll() is None and wayfire.poll() is None, "the shell and the compositor are still running")
finally:
    finish(wayfire)
