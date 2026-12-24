"""The console bridge's signaling listener: HTTP on a unix socket only the account that started it can open."""

import os
import socketserver
import stat


class SignalingServer(socketserver.UnixStreamServer):
    """Never a network port: whoever can signal gets the machine's screen, keyboard and mouse."""

    def __init__(self, path, handler):
        folder = os.path.dirname(path)
        os.makedirs(folder, mode=0o700, exist_ok=True)
        owner = os.stat(folder)
        if owner.st_uid != os.getuid() or stat.S_IMODE(owner.st_mode) & 0o022:
            raise PermissionError(f"{folder} can be changed by another account")
        try:
            if stat.S_ISSOCK(os.lstat(path).st_mode):
                os.unlink(path)
        except FileNotFoundError:
            pass
        before = os.umask(0o177)
        try:
            super().__init__(path, handler)
        finally:
            os.umask(before)
