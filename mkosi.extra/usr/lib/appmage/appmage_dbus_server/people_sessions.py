"""The signed-in people of this computer, and locking their screens.

The lock is os-shell-lock.service of each person's service manager, and its start returns once the
lock is shown (lock-screen-app.md). Every caller in Root1 locks through lock_screens().
"""

import json
import subprocess
from concurrent.futures import ThreadPoolExecutor

from .cache_admin import person

LOCK_WAIT_S = 20


def people_sessions():
    """The sessions of people, not services. Raises when logind does not answer: that is not "nobody"."""
    result = subprocess.run(["loginctl", "list-sessions", "--json=short"], text=True, capture_output=True, timeout=5, check=True)
    return [s for s in json.loads(result.stdout) if int(s.get("uid", 0)) >= 1000]


def shutdown_locks():
    """(somebody's session has unfinished work, a program holds the shutdown) from the locks logind keeps.

    A person's session holds a "delay" lock named AppMageOS while an app reports unsaved or running work
    (SessionEndService). The name alone says nothing, so its holder has to be a person's account. The lock goes
    with the program that holds it: a crashed session refuses nothing. What can't be read counts as unfinished."""
    try:
        result = subprocess.run(["busctl", "--json=short", "call", "org.freedesktop.login1", "/org/freedesktop/login1",
                                 "org.freedesktop.login1.Manager", "ListInhibitors"],
                                text=True, capture_output=True, timeout=5, check=True)
        locks = [(str(what).split(":"), who, mode, int(uid)) for what, who, _why, mode, uid, _pid in json.loads(result.stdout)["data"][0]]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError, TypeError):
        return True, False
    locks = [lock for lock in locks if "shutdown" in lock[0]]
    return (any(who == "AppMageOS" and person(uid) for _what, who, _mode, uid in locks),
            any(mode.startswith("block") for _what, _who, mode, _uid in locks))


def _screen(session):
    """What this session shows: "desktop" (at a seat or a private remote one), "text" (a text login at the
    computer) or None (a remote shell, a service manager). Not known counts as a desktop: a screen that
    may be open is never left out."""
    try:
        kind = subprocess.run(["loginctl", "show-session", str(session["session"]), "-p", "Type", "--value"],
                              text=True, capture_output=True, timeout=5, check=True).stdout.strip()
    except (KeyError, OSError, subprocess.SubprocessError):
        return "desktop"
    if kind in ("", "wayland", "x11", "mir"):
        return "desktop"
    return "text" if session.get("seat") else None


def _lock_person(sessions):
    """The lock starts only over a desktop: without one its service would try again for ever, and come up at
    that person's next sign-in. A text login can't be locked, and that is not reported as locked."""
    screens = {_screen(session) for session in sessions}
    locked = "text" not in screens
    if "desktop" in screens:
        user = sessions[0].get("user")
        try:
            locked = bool(user) and subprocess.run(
                ["systemctl", f"--machine={user}@.host", "--user", "start", "os-shell-lock.service"],
                capture_output=True, timeout=LOCK_WAIT_S, check=False).returncode == 0 and locked
        except (OSError, subprocess.SubprocessError):
            return False
    return locked


def lock_screens(sessions):
    """Locks the screen of everybody in `sessions`, all at once, so that one that hangs holds up nobody else.
    True only when every one of them shows the lock, within LOCK_WAIT_S."""
    people = {}
    for session in sessions:
        people.setdefault(session.get("uid"), []).append(session)
    if not people:
        return True
    with ThreadPoolExecutor(len(people)) as pool:
        return all(list(pool.map(_lock_person, people.values())))
