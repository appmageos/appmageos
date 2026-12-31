"""The login screen's settings and picture: what every account of this computer sees before it signs in.

Spec: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "The login screen". The
login screen's own account owns these files and changes them itself (the last name used, the next picture of
a rotation). Everybody else asks here: an administrator with an open approval for anything, and a person at
this computer's own screen for light or dark only. Root reads no path a caller names: a picture comes as a
sealed memory file the session agent filled as that person.
"""
from __future__ import annotations

import fcntl
import json
import os
import pathlib
import pwd
import re
import secrets
import stat

import dbus

from .authorization import is_login_theme
from .sign_in_scale import SignInScaleOperations

STATE_DIR = pathlib.Path("/var/lib/appmage")
SETTINGS = "greeter.json"
PICTURE_FOLDER = "wallpaper"
PICTURE = "current-login-wallpaper.jpg"
BACKGROUND = "wallpaper-state.json"
OWNER = "greeter"

MAX_PAYLOAD = 16 * 1024
MAX_FILE = 64 * 1024
MAX_PICTURE = 40 * 1024 * 1024
SEALS = fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE
ACCOUNT = re.compile(r"[a-z_][a-z0-9_.-]{0,31}", re.ASCII)
CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def _text(limit):
    return lambda value: isinstance(value, str) and len(value) <= limit and not CONTROL.search(value)


def _account(value):
    return isinstance(value, str) and ACCOUNT.fullmatch(value) is not None


def _object(value):
    return isinstance(value, dict)


SETTING_KEYS = {
    "theme": lambda value: value in ("dark", "light"),
    "defaultUser": _account,
    "autologinUser": _account,
    "autologinEnabled": lambda value: isinstance(value, bool),
    "lockScreenActions": lambda value: isinstance(value, bool),
    "wallpaper": _text(2048),
    "wallpaperConfig": _object,
}
BACKGROUND_KEYS = {
    "config": _object,
    "resolved": lambda value: value is None or _text(2048)(value),
    "picture": _text(2048),
    "lastRotated": lambda value: isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value < 1e15,
}


def parse(payload):
    """{"settings": {...}} or {"background": {...}} or both, or InvalidArgument."""
    raw = str(payload)
    try:
        request = json.loads(raw) if len(raw) <= MAX_PAYLOAD else None
        if not isinstance(request, dict) or not request or not set(request) <= {"settings", "background"}:
            raise ValueError
        for part, known in (("settings", SETTING_KEYS), ("background", BACKGROUND_KEYS)):
            values = request.get(part, {"": None})
            if part in request and (not isinstance(values, dict) or not values
                                    or not all(key in known and known[key](value) for key, value in values.items())):
                raise ValueError
        return request
    except (ValueError, TypeError, RecursionError):
        raise _error("The login screen request is not valid.", "InvalidArgument") from None


def is_picture(head):
    """JPEG, PNG, GIF, WebP or AVIF, by the first bytes: what the login screen can show."""
    return (head.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n", b"GIF87a", b"GIF89a"))
            or (head[:4] == b"RIFF" and head[8:12] == b"WEBP")
            or (head[4:8] == b"ftyp" and head[8:12] in (b"avif", b"avis")))


def read_sealed_picture(fd, limit=MAX_PICTURE, valid=lambda data: is_picture(data[:16])):
    """The bytes of a sealed memory file. Nothing else is read: a sealed one cannot change or keep root waiting."""
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or fcntl.fcntl(fd, fcntl.F_GET_SEALS) & SEALS != SEALS:
            raise ValueError
        if not 0 < info.st_size <= limit:
            raise ValueError
        data = os.pread(fd, info.st_size, 0)
        if len(data) != info.st_size or not valid(data):
            raise ValueError
        return data
    except (OSError, ValueError):
        raise _error("The picture is not valid.", "InvalidArgument") from None


def replace(folder, name, data, owner):
    """Write NAME in FOLDER whole or not at all. No link in the folder is followed: it is another account's."""
    directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    partial = f".{name}.{secrets.token_hex(8)}"
    try:
        fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(data)
                file.flush()
                os.fchown(file.fileno(), *owner)
                os.fchmod(file.fileno(), 0o644)
                os.fsync(file.fileno())
            os.rename(partial, name, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            try:
                os.unlink(partial, dir_fd=directory)
            except FileNotFoundError:
                pass
            raise
        os.fsync(directory)
    finally:
        os.close(directory)


def read_object(path):
    """The JSON object at PATH, or {} when there is none to keep."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return {}
    with os.fdopen(fd, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            return {}
        try:
            value = json.loads(file.read(MAX_FILE + 1)[:MAX_FILE])
        except (OSError, ValueError, RecursionError):
            return {}
    return value if isinstance(value, dict) else {}


class LoginScreenOperations:
    def __init__(self, service, state_dir=STATE_DIR, owner=None):
        self.service, self.state_dir, self._owner = service, pathlib.Path(state_dir), owner
        self.seat = SignInScaleOperations(service)

    def owner(self):
        if self._owner is None:
            account = pwd.getpwnam(OWNER)
            self._owner = (account.pw_uid, account.pw_gid)
        return self._owner

    def _save(self, uid, what, write):
        try:
            write()
        except (OSError, KeyError):
            self.service.log.event("error", "login_screen.save.failed", "Could not save the login screen's settings.",
                                   actorUid=uid, part=what)
            raise _error("The login screen's settings could not be saved.", "OperationFailed") from None
        self.service.log.event("info", "login_screen.saved", "The login screen's settings were saved.", actorUid=uid, part=what)
        return json.dumps({"ok": True}, separators=(",", ":"))

    def set(self, payload, sender):
        uid = self.service.sender_uid(sender)
        if is_login_theme(payload) and not self.seat.at_this_computer(uid):
            raise _error("Only someone using this computer's own screen can change this.", "NotAuthorized")
        request = parse(payload)

        def write():
            if "settings" in request:
                merged = {**read_object(self.state_dir / SETTINGS), **request["settings"]}
                replace(self.state_dir, SETTINGS, json.dumps(merged, indent=2).encode(), self.owner())
            if "background" in request:
                replace(self.state_dir / PICTURE_FOLDER, BACKGROUND,
                        json.dumps(request["background"], indent=2).encode(), self.owner())
        return self._save(uid, "+".join(sorted(request)), write)

    def set_picture(self, picture, sender):
        uid = self.service.sender_uid(sender)
        fd = picture.take()
        try:
            data = read_sealed_picture(fd)
        finally:
            os.close(fd)
        return self._save(uid, "picture", lambda: replace(self.state_dir / PICTURE_FOLDER, PICTURE, data, self.owner()))
