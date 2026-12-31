"""The photos the sign-in screen shows beside the names: a copy each person chose to give, and can take away.

Spec: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "Photos on the sign-in screen".
A home can't be read before its owner signs in, so the copy is kept here, where every account can read it.
Settings draws the picture anew and hands over a small PNG. Root never decodes it: it looks at the size, the first
bytes, the dimensions in the header and the closing bytes. The file's name is the caller's UID as the kernel gives it.
"""
from __future__ import annotations

import json
import os
import pathlib
import struct

import dbus
import appmage_modes

from .login_screen import read_sealed_picture, replace

FOLDER = pathlib.Path("/var/lib/appmage/sign-in-photos")
MAX_BYTES = 1024 * 1024
MAX_SIDE = 512
HEAD = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
END = b"\x00\x00\x00\x00IEND\xaeB`\x82"


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def is_photo(data):
    """A whole PNG of at most MAX_SIDE x MAX_SIDE, by its header and its end."""
    if len(data) < 45 or not data.startswith(HEAD) or not data.endswith(END):
        return False
    width, height = struct.unpack(">II", data[16:24])
    return 0 < width <= MAX_SIDE and 0 < height <= MAX_SIDE


def clear(uid, folder=None):
    """Take the photo of UID away. None there is fine."""
    try:
        directory = os.open(folder or FOLDER, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return
    try:
        os.unlink(f"{int(uid)}.png", dir_fd=directory)
        os.fsync(directory)
    except FileNotFoundError:
        pass
    finally:
        os.close(directory)


class SignInPhotoOperations:
    def __init__(self, service, folder=None, owner=(0, 0)):
        self.service, self.folder, self.owner = service, pathlib.Path(folder or FOLDER), owner

    def _change(self, uid, of, what, change):
        try:
            change()
        except OSError:
            self.service.log.event("error", "sign_in_photo.failed", "Could not change a photo of the sign-in screen.",
                                   actorUid=uid, targetUid=of, what=what)
            raise _error("The photo on the sign-in screen could not be changed.", "OperationFailed") from None
        self.service.log.event("info", "sign_in_photo.changed", "A photo of the sign-in screen changed.",
                               actorUid=uid, targetUid=of, what=what)
        return json.dumps({"ok": True}, separators=(",", ":"))

    def set(self, picture, sender):
        """The caller's own photo; there is no way to name another account."""
        uid = int(self.service.sender_uid(sender))
        fd = picture.take()
        try:
            data = read_sealed_picture(fd, limit=MAX_BYTES, valid=is_photo)
        finally:
            os.close(fd)
        if uid < 1000:
            raise _error("Only a person's account has a photo.", "InvalidArgument")

        def write():
            appmage_modes.folder(self.folder, 0o755)
            replace(self.folder, f"{uid}.png", data, self.owner)
        return self._change(uid, uid, "set", write)

    def remove(self, whose, sender):
        """An empty name is the caller's own. Another account's UID is an administrator's (authorization.sign_in_photo_remove)."""
        uid, whose = int(self.service.sender_uid(sender)), str(whose)
        if whose and not (whose.isascii() and whose.isdigit() and len(whose) <= 10):
            raise _error("That is not an account.", "InvalidArgument")
        of = int(whose) if whose else uid
        return self._change(uid, of, "remove", lambda: clear(of, self.folder))
