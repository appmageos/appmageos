"""Unprivileged, fail-closed Linux atomic entry publication; no copy fallback.

`verify ROOT` instead reads files back from the disk and compares them with the SHA-256 values given on stdin, so a
move gives up its source only for a copy that is really there (background-file-transfer.js).

`serve` renames for the process that started it, one JSON line [policy, source, destination] after the other, until its
input ends (rename-helper.js). The paths start at folders that it got open with its start."""
from __future__ import annotations

import ctypes
import errno
import hashlib
import json
import os
import stat
import sys


def publish_entry(source: str, destination: str, policy: str = "refuse") -> None:
    if policy not in {"refuse", "replace"}:
        raise ValueError("invalid conflict policy")
    for value in (source, destination):
        if not isinstance(value, str) or not os.path.isabs(value) or "\0" in value or len(os.fsencode(value)) > 4096:
            raise ValueError("invalid absolute entry path")
    if os.path.normpath(source) == os.path.normpath(destination):
        raise ValueError("source and destination are identical")
    libc = ctypes.CDLL(None, use_errno=True)
    operation = getattr(libc, "renameat2", None)
    if operation is None:
        raise OSError(errno.ENOSYS, "atomic rename unavailable")
    operation.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    operation.restype = ctypes.c_int
    # AT_FDCWD and RENAME_NOREPLACE. No existence check / rename fallback.
    if operation(-100, os.fsencode(source), -100, os.fsencode(destination), 1 if policy == "refuse" else 0) != 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))


CHUNK = 1024 * 1024
REPORT = 8 * CHUNK


class Mismatch(Exception):
    pass


def say(message: dict) -> None:
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


FOLDER = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def open_below(root: str, relative: str) -> int:
    """Opens a file of the copy. No folder on the way below root's own may be a link."""
    folder, *names = [os.path.dirname(root), os.path.basename(root), *(relative.split("/") if relative else [])]
    at = os.open(folder, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for name in names[:-1]:
            inner = os.open(name, FOLDER, dir_fd=at)
            os.close(at)
            at = inner
        return os.open(names[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=at)
    finally:
        os.close(at)


def verify_files(root: str, files: list, report) -> None:
    unreported = 0
    for item in files:
        relative = item["relative"]
        if os.path.isabs(relative) or (relative and {"", ".", ".."} & set(relative.split("/"))):
            raise ValueError("invalid relative path")
        handle = open_below(root, relative)
        try:
            if not stat.S_ISREG(os.fstat(handle).st_mode):
                raise Mismatch
            # The file was flushed, so its pages are clean: dropping them makes the next read come from the disk.
            os.posix_fadvise(handle, 0, 0, os.POSIX_FADV_DONTNEED)
            digest, size = hashlib.sha256(), 0
            while chunk := os.read(handle, CHUNK):
                digest.update(chunk)
                size += len(chunk)
                unreported += len(chunk)
                if unreported >= REPORT:
                    report(unreported)
                    unreported = 0
        finally:
            os.close(handle)
        if size != item["size"] or digest.hexdigest() != item["sha256"]:
            raise Mismatch
    if unreported:
        report(unreported)


def verify(root: str) -> int:
    try:
        verify_files(root, json.load(sys.stdin), lambda count: say({"checked": count}))
        result = {"success": True}
    except Mismatch:
        result = {"success": False, "code": "CONTENT_MISMATCH"}
    except OSError as error:
        result = {"success": False, "code": errno.errorcode.get(error.errno, "OPERATION_FAILED")}
    except (KeyError, TypeError, ValueError):
        result = {"success": False, "code": "INVALID_ARGUMENT"}
    say(result)
    return 0 if result["success"] else 1


def publish(arguments: list) -> dict:
    try:
        if len(arguments) != 3:
            raise ValueError("expected policy, source and destination")
        publish_entry(arguments[1], arguments[2], arguments[0])
        return {"success": True}
    except OSError as error:
        return {"success": False, "code": errno.errorcode.get(error.errno, "OPERATION_FAILED")}
    except ValueError:
        return {"success": False, "code": "INVALID_ARGUMENT"}


def serve() -> int:
    say({"ready": True})
    for line in sys.stdin:
        say(publish(json.loads(line)))
    return 0


def main(arguments: list[str]) -> int:
    if len(arguments) == 2 and arguments[0] == "verify":
        return verify(arguments[1])
    if arguments == ["serve"]:
        return serve()
    result = publish(arguments)
    # Structured CLI result, not a production log; paths never enter output.
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0 if result["success"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
