"""The state of a remote session that root acts on: whose desktop, which screen, streamed to where.

Root decides from descriptor.json, so only root can write it. The session's own programs read it and keep
their sockets and logs beside it: the folder is root's, its group is the session account's, and the sticky
bit keeps every file with the one who made it. Used by Root1, appmage-remote-login-session.py and, as a
program, by appmage-remote-sessionctl.
"""
import contextlib
import fcntl
import json
import os
import pathlib
import pwd
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time

ROOT = pathlib.Path("/run/appmage/remote-sessions")
OWNER = 0  # who may have written what root reads here
# A plain name: never ".", ".." or a path.
SESSION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
MAX_BYTES = 256 * 1024
NAME = "descriptor.json"
WORKER_FILES = ("worker.log", "viewer-seen")
RUN_USER = pathlib.Path("/run/user")
SEAT = "seat0"
LOGIN_ACCOUNTS = ("greeter", "appmage-agent")  # they show the login screen; nobody is signed in as them
SOMEONE_ELSE = 4  # exit status of `share` and `watch`
WAITS = 5  # exit status of `share`


LOCK_SECONDS = 15
LOCKS = ".locks"  # beside the sessions; no session can have that name


class Busy(TimeoutError):
    """Another program of this computer still works on the session."""


class NotShared(Exception):
    """There is nothing at the screen that this session may show now. `code` names the reason for a program;
    the words are for logs and for viewers that know no codes."""
    code = "NotAtScreen"


class SomeoneElse(NotShared):
    """Another person is signed in at the screen."""
    code = "SomeoneElseAtScreen"


class NoScreen(NotShared):
    """This computer has no login screen or desktop running."""
    code = "NoScreen"


class NoName(NotShared):
    """The request does not say whose desktop it may show."""
    code = "ScreenUserRequired"


class WaitsForYes(NotShared):
    """Somebody signed in at the login screen this session shows; their yes to this viewer isn't there yet."""
    code = "WaitsForYes"


def valid_id(value):
    return SESSION_ID.fullmatch(str(value)) is not None


def session_dir(session_id, root=None):
    if not valid_id(session_id):
        raise ValueError("Invalid remote session id")
    return pathlib.Path(root or ROOT) / str(session_id)


def _folder(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    if os.fstat(fd).st_uid != OWNER:
        os.close(fd)
        raise PermissionError("The remote session folder is not root's")
    return fd


def prepare(directory, gid):
    """Make (or take back) the session's folder for the account with this group."""
    directory = pathlib.Path(directory)
    directory.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Accounts pass through to their own session's folder but cannot list the others. Set here, also on a folder
    # that is there already: Root1 runs with umask 0077, which would take the way in from a mode given to mkdir.
    fd = _folder(directory.parent)
    try:
        os.fchmod(fd, 0o711)
    finally:
        os.close(fd)
    # Before any unit of the session starts: appmage-remote-input@.service may write only what is there by then.
    (directory.parent / LOCKS).mkdir(mode=0o700, exist_ok=True)
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        pass
    fd = _folder(directory)
    try:
        os.fchown(fd, -1, int(gid))
        os.fchmod(fd, 0o1770)
    finally:
        os.close(fd)


@contextlib.contextmanager
def locked(directory, what="descriptor", seconds=LOCK_SECONDS):
    """One at a time, between all programs of root. Whoever changes the descriptor reads, changes and writes it inside this:
    otherwise the later write brings back what the other one had changed. Not nested for the same `what`.

    The lock is in a folder for root only: a file in the session's own folder could be held by its account."""
    directory = pathlib.Path(directory)
    folder = directory.parent / LOCKS
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(folder / f"{directory.name}.{what}", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        deadline = time.monotonic() + seconds
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise Busy("The remote session is busy") from None
                time.sleep(0.05)
        yield
    finally:
        os.close(fd)


@contextlib.contextmanager
def changing(directory):
    """The descriptor to change in place; written at the end, not when something was raised."""
    with locked(directory):
        descriptor = read(directory)
        yield descriptor
        write(directory, descriptor)


def remove(directory):
    """End of a session, or of one that a newer one replaces: nobody is writing its descriptor meanwhile."""
    with locked(directory):
        shutil.rmtree(directory, ignore_errors=True)


def read(directory):
    folder = _folder(directory)
    try:
        fd = os.open(NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER or info.st_mode & 0o022:
                raise PermissionError("The remote session descriptor is not root's")
            raw = stream.read(MAX_BYTES + 1)
    finally:
        os.close(folder)
    if len(raw) > MAX_BYTES:
        raise ValueError("The remote session descriptor is too large")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("The remote session descriptor is not an object")
    return value


def write(directory, descriptor):
    """Replace the descriptor. The session's group may read it: it holds that session's own tokens."""
    folder = _folder(directory)
    temporary = f".{NAME}.{secrets.token_hex(8)}"
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=folder)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(descriptor, stream, indent=2)
                stream.write("\n")
                stream.flush()
                os.fchown(fd, -1, os.fstat(folder).st_gid)
                os.fchmod(fd, 0o640)
            os.replace(temporary, NAME, src_dir_fd=folder, dst_dir_fd=folder)
        except BaseException:
            try:
                os.unlink(temporary, dir_fd=folder)
            except FileNotFoundError:
                pass
            raise
    finally:
        os.close(folder)


def hand_over(directory, uid, gid, descriptor):
    """Give the session to another account: its group reads the descriptor, its worker keeps the log."""
    prepare(directory, gid)
    folder = _folder(directory)
    try:
        for name in WORKER_FILES:
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    os.fchown(fd, int(uid), int(gid))
                    os.fchmod(fd, 0o600)
            finally:
                os.close(fd)
    finally:
        os.close(folder)
    write(directory, descriptor)


def _people(timeout=5):
    """Every session of a person, from logind, now. Not knowing is an error, never "nobody"."""
    result = subprocess.run(["loginctl", "list-sessions", "--json=short"], text=True, capture_output=True, timeout=timeout, check=True)
    return [item for item in json.loads(result.stdout or "[]")
            if item.get("user") not in LOGIN_ACCOUNTS and str(item.get("class") or "user").startswith("user")]


def people_at_screen():
    """{name: uid} of everyone signed in at this computer's own screen. A private remote desktop has no
    seat, so it never counts."""
    return {str(item["user"]): int(item["uid"]) for item in _people() if item.get("seat") == SEAT}


def people_signed_in():
    """The UIDs of everyone signed in: at the screen, on a private remote desktop, or over SSH.
    Asked while a request waits, so it gives up after a second."""
    return {int(item["uid"]) for item in _people(timeout=1)}


def sessions_of(uid):
    """logind's names for that person's open sessions."""
    return [str(item["session"]) for item in _people(timeout=1) if int(item["uid"]) == int(uid)]


def wayland_display(uid):
    """The account's desktop: the lowest wayland-N. Higher ones are private headless compositors."""
    runtime = RUN_USER / str(int(uid))
    try:
        if not (runtime / "bus").is_socket():
            return None
        found = [(int(match[1]), path.name) for path in runtime.glob("wayland-*") if (match := re.fullmatch(r"wayland-([0-9]+)", path.name)) and path.is_socket()]
    except OSError:
        return None
    return min(found)[1] if found else None


def shared_screen(username, allow_login_screen=False):
    """What a shared-screen session for `username` may show at this moment. The one place that decides."""
    if not username:
        raise NoName("A shared screen needs the name of the user whose desktop it may show.")
    people = people_at_screen()
    if username in people:
        display = wayland_display(people[username])
        if display:
            return {"username": username, "uid": people[username], "gid": pwd.getpwnam(username).pw_gid, "waylandDisplay": display, "consoleState": "active_desktop"}
    elif people:
        raise SomeoneElse("Refused: someone else is signed in at this computer's screen.")
    elif allow_login_screen is True:
        for name in LOGIN_ACCOUNTS:
            try:
                account = pwd.getpwnam(name)
            except KeyError:
                continue
            display = wayland_display(account.pw_uid)
            if display:
                return {"username": None, "uid": account.pw_uid, "gid": account.pw_gid, "waylandDisplay": display, "consoleState": "login_screen"}
        raise NoScreen("There is no active physical display to share.")
    raise NotShared("The requested user has no active Wayland desktop to shadow.")


def share(directory):
    """Decide again for a session that exists, and record it. Returns the descriptor.

    A session that may show the login screen (`awaitsYes`) doesn't go on to the desktop of the person who signs in
    before the machine agent has their yes: until Root1's reconnect says so, it shows and controls nothing."""
    with locked(directory):
        descriptor = read(directory)
        target = shared_screen(descriptor.get("sharedUser"), descriptor.get("allowLoginScreen") is True)
        if target["username"] and descriptor.get("awaitsYes") is True:
            raise WaitsForYes("This desktop waits for the yes of the person who signed in.")
        if any(descriptor.get(key) != value for key, value in target.items()):
            descriptor.update(target)
            hand_over(directory, target["uid"], target["gid"], descriptor)
        return descriptor


def watch(directory, interval=0.25):
    """While the login screen is shared: return when the named user's desktop is there, raise when anyone
    else signs in or the screen can no longer be read."""
    descriptor = read(directory)
    username = descriptor.get("sharedUser")
    while True:
        people = people_at_screen()
        if any(name != username for name in people):
            raise SomeoneElse("Someone else signed in at the screen.")
        if username in people and wayland_display(people[username]):
            return
        time.sleep(interval)


def main(argv):
    """show ID | share ID | watch ID | end ID"""
    if len(argv) != 3:
        raise SystemExit(main.__doc__)
    action, session_id = argv[1], argv[2]
    directory = session_dir(session_id)
    try:
        if action == "show":
            print(json.dumps(read(directory)))
        elif action == "share":
            print(json.dumps(share(directory)))
        elif action == "watch":
            watch(directory)
        elif action == "end":
            os.close(_folder(directory))
            with locked(directory):
                shutil.rmtree(directory)
        else:
            raise SystemExit(main.__doc__)
    except NotShared as reason:
        print(reason, file=sys.stderr)
        raise SystemExit(SOMEONE_ELSE if isinstance(reason, SomeoneElse) else WAITS if isinstance(reason, WaitsForYes) else 1)


if __name__ == "__main__":
    main(sys.argv)
