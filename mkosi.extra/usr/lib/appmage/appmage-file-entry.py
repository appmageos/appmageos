"""Unprivileged, fail-closed Linux atomic entry publication; no copy fallback."""
from __future__ import annotations

import ctypes
import errno
import json
import os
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


def main(arguments: list[str]) -> int:
    try:
        if len(arguments) != 3:
            raise ValueError("expected policy, source and destination")
        publish_entry(arguments[1], arguments[2], arguments[0])
        result = {"success": True}
    except (OSError, ValueError) as error:
        result = {"success": False, "code": errno.errorcode.get(error.errno, "OPERATION_FAILED") if isinstance(error, OSError) else "INVALID_ARGUMENT"}
    # Structured CLI result, not a production log; paths never enter output.
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0 if result["success"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
