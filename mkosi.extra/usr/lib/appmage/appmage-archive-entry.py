"""Unprivileged, bounded libarchive access for the Files virtual archive layer.

Two commands, both one JSON line on stdout, no shell, no member-name patterns and no parsing of human listings:

  list ARCHIVE [--max-entries N]
      Opens ARCHIVE by descriptor, reports the archive identity read from that same descriptor and one record per entry
      (index, raw name as base64, utf-8 form, type, size, mtime, link flags). Stops at the entry cap and says so.
  read ARCHIVE --index I --name-b64 B --out PATH --max-bytes N [--expect DEV:INO:SIZE:MTIME_NS]
      Re-opens ARCHIVE, walks to the exact index, requires the same raw name, a regular unencrypted file and a size within
      the cap, and writes the member to PATH (exclusive, no-follow, 0600). PATH is removed again on every failure.

libarchive reads every format Files already supports (zip, tar and its compressions, 7z, rar). Passwords are not supported:
an encrypted member is reported and refused. The result never contains file contents.
"""
from __future__ import annotations

import base64
import ctypes
import ctypes.util
import json
import os
import stat
import sys

ARCHIVE_OK = 0
ARCHIVE_EOF = 1
DEFAULT_MAX_ENTRIES = 20_000
MAX_NAME_BYTES = 4096
MAX_TOTAL_NAME_BYTES = 8 * 1024 * 1024
CHUNK = 64 * 1024
TYPES = {stat.S_IFREG: "file", stat.S_IFDIR: "dir", stat.S_IFLNK: "symlink"}


def identity_of(info) -> dict:
    return {"dev": info.st_dev, "ino": info.st_ino, "size": info.st_size, "mtimeNs": info.st_mtime_ns, "ctimeNs": info.st_ctime_ns}


class Failure(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def load_library():
    name = ctypes.util.find_library("archive") or "libarchive.so.13"
    try:
        lib = ctypes.CDLL(name, use_errno=True)
    except OSError as error:
        raise Failure("LIBARCHIVE_UNAVAILABLE") from error
    p, i, s, v = ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p, None
    signatures = {
        "archive_read_new": (p, []),
        "archive_read_support_filter_all": (i, [p]),
        "archive_read_support_format_all": (i, [p]),
        "archive_read_open_fd": (i, [p, i, ctypes.c_size_t]),
        "archive_read_next_header": (i, [p, ctypes.POINTER(p)]),
        "archive_read_data": (ctypes.c_ssize_t, [p, ctypes.c_char_p, ctypes.c_size_t]),
        "archive_read_data_skip": (i, [p]),
        "archive_read_free": (i, [p]),
        "archive_entry_pathname": (s, [p]),
        "archive_entry_pathname_utf8": (s, [p]),
        "archive_entry_size": (ctypes.c_int64, [p]),
        "archive_entry_size_is_set": (i, [p]),
        "archive_entry_filetype": (ctypes.c_uint, [p]),
        "archive_entry_mtime": (ctypes.c_int64, [p]),
        "archive_entry_symlink": (s, [p]),
        "archive_entry_hardlink": (s, [p]),
        "archive_entry_is_encrypted": (i, [p]),
    }
    for symbol, (restype, argtypes) in signatures.items():
        function = getattr(lib, symbol, None)
        if function is None:
            if symbol in {"archive_entry_pathname_utf8", "archive_entry_is_encrypted"}:
                continue
            raise Failure("LIBARCHIVE_UNAVAILABLE")
        function.restype = restype
        function.argtypes = argtypes
    return lib


class Reader:
    """One archive opened by descriptor; closed (descriptor and handle) on exit."""

    def __init__(self, lib, path: str):
        self.lib = lib
        self.handle = None
        self.fd = -1
        if not isinstance(path, str) or not os.path.isabs(path) or "\0" in path:
            raise Failure("INVALID_ARGUMENT")
        try:
            # the archive is the user's own chosen file (a symlink to it is fine); identity and type come from this descriptor
            self.fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
        except OSError as error:
            raise Failure("ARCHIVE_UNREADABLE") from error
        info = os.fstat(self.fd)
        if not stat.S_ISREG(info.st_mode):
            raise Failure("ARCHIVE_NOT_REGULAR")
        self.identity = identity_of(info)
        self.handle = lib.archive_read_new()
        if not self.handle:
            raise Failure("LIBARCHIVE_UNAVAILABLE")
        lib.archive_read_support_filter_all(self.handle)
        lib.archive_read_support_format_all(self.handle)
        if lib.archive_read_open_fd(self.handle, self.fd, CHUNK) != ARCHIVE_OK:
            raise Failure("ARCHIVE_UNSUPPORTED")

    def settle(self, path: str):
        """The archive must still be exactly what was opened: same descriptor unchanged AND the path still names it."""
        try:
            now = identity_of(os.fstat(self.fd))
            named = identity_of(os.stat(path))
        except OSError as error:
            raise Failure("ARCHIVE_CHANGED") from error
        if now != self.identity or named != self.identity:
            raise Failure("ARCHIVE_CHANGED")

    def close(self):
        if self.handle:
            self.lib.archive_read_free(self.handle)
            self.handle = None
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def entries(self):
        entry = ctypes.c_void_p()
        while True:
            status = self.lib.archive_read_next_header(self.handle, ctypes.byref(entry))
            if status == ARCHIVE_EOF:
                return
            if status < 0 and status != -20:  # -20 is ARCHIVE_WARN: the header is usable
                raise Failure("ARCHIVE_CORRUPT")
            yield entry

    def name(self, entry) -> bytes:
        raw = None
        if hasattr(self.lib, "archive_entry_pathname_utf8"):
            raw = self.lib.archive_entry_pathname_utf8(entry)
        if raw is None:
            raw = self.lib.archive_entry_pathname(entry)
        return raw or b""

    def describe(self, entry, index: int) -> dict:
        name = self.name(entry)
        if len(name) > MAX_NAME_BYTES:
            # reported by length only: the oversize name is never base64 or JSON encoded
            return {"index": index, "nameB64": "", "name": "", "validUtf8": False, "type": "other", "size": None, "mtime": 0,
                    "encrypted": False, "nameBytes": len(name), "nameTooLong": True}
        filetype = self.lib.archive_entry_filetype(entry) & 0o170000
        hardlink = self.lib.archive_entry_hardlink(entry)
        kind = "hardlink" if hardlink else TYPES.get(filetype, "other")
        size = self.lib.archive_entry_size(entry) if self.lib.archive_entry_size_is_set(entry) else None
        encrypted = bool(self.lib.archive_entry_is_encrypted(entry)) if hasattr(self.lib, "archive_entry_is_encrypted") else False
        return {
            "index": index,
            "nameB64": base64.b64encode(name).decode("ascii"),
            "name": name.decode("utf-8", "replace"),
            "validUtf8": _is_utf8(name),
            "type": kind,
            "size": size,
            "mtime": self.lib.archive_entry_mtime(entry),
            "encrypted": encrypted,
            "nameBytes": len(name),
            "nameTooLong": len(name) > MAX_NAME_BYTES,
        }


def _is_utf8(raw: bytes) -> bool:
    try:
        raw.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def printable(identity: dict) -> dict:
    """Identity values as decimal strings: a nanosecond mtime does not fit a JSON number in JavaScript."""
    return {key: str(value) for key, value in identity.items()}


def list_archive(path: str, max_entries: int) -> dict:
    lib = load_library()
    with Reader(lib, path) as reader:
        entries = []
        truncated = False
        total_name_bytes = 0
        for index, entry in enumerate(reader.entries()):
            if index >= max_entries:
                truncated = True
                break
            record = reader.describe(entry, index)
            total_name_bytes += record["nameBytes"]
            if total_name_bytes > MAX_TOTAL_NAME_BYTES:
                truncated = True
                break
            entries.append(record)
        reader.settle(path)
        return {"success": True, "identity": printable(reader.identity), "entries": entries, "truncated": truncated}


def read_member(path: str, index: int, name_b64: str, out: str, max_bytes: int, expect: str | None) -> dict:
    if not isinstance(out, str) or not os.path.isabs(out) or "\0" in out:
        raise Failure("INVALID_ARGUMENT")
    try:
        wanted = base64.b64decode(name_b64, validate=True)
    except ValueError as error:
        raise Failure("INVALID_ARGUMENT") from error
    lib = load_library()
    written = 0
    output_fd = -1
    created = False
    try:
        with Reader(lib, path) as reader:
            if expect:
                try:
                    dev, ino, size, mtime_ns, ctime_ns = (int(part) for part in expect.split(":"))
                except ValueError as error:
                    raise Failure("INVALID_ARGUMENT") from error
                if reader.identity != {"dev": dev, "ino": ino, "size": size, "mtimeNs": mtime_ns, "ctimeNs": ctime_ns}:
                    raise Failure("ARCHIVE_CHANGED")
            target = None
            for current, entry in enumerate(reader.entries()):
                if current == index:
                    target = reader.describe(entry, current)
                    break
                if current > index:
                    break
            if target is None:
                raise Failure("ENTRY_NOT_FOUND")
            if base64.b64decode(target["nameB64"]) != wanted:
                raise Failure("ENTRY_CHANGED")
            if target["nameTooLong"]:
                raise Failure("ENTRY_NAME_TOO_LONG")
            if target["encrypted"]:
                raise Failure("ENTRY_ENCRYPTED")
            if target["type"] != "file":
                raise Failure("ENTRY_NOT_REGULAR")
            if target["size"] is not None and target["size"] > max_bytes:
                raise Failure("TOO_LARGE")
            try:
                output_fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            except OSError as error:
                raise Failure("OUTPUT_UNWRITABLE") from error
            created = True
            buffer = ctypes.create_string_buffer(CHUNK)
            while True:
                count = lib.archive_read_data(reader.handle, buffer, CHUNK)
                if count == 0:
                    break
                if count < 0:
                    raise Failure("ARCHIVE_CORRUPT")
                written += count
                if written > max_bytes:
                    raise Failure("TOO_LARGE")
                view = memoryview(buffer.raw[:count])
                while view:  # os.write may be short: continue until every byte of the chunk is written
                    count_written = os.write(output_fd, view)
                    if count_written <= 0:  # a write that makes no progress must fail, never spin until the deadline
                        raise Failure("OUTPUT_UNWRITABLE")
                    view = view[count_written:]
            if target["size"] is not None and written != target["size"]:
                raise Failure("ARCHIVE_CORRUPT")
            os.fsync(output_fd)
            produced = os.fstat(output_fd)
            if not stat.S_ISREG(produced.st_mode) or produced.st_size != written or produced.st_uid != os.geteuid() or produced.st_mode & 0o177:
                raise Failure("OUTPUT_INVALID")
            reader.settle(path)
            return {"success": True, "bytes": written, "identity": printable(reader.identity), "type": target["type"]}
    except BaseException:
        if created:
            try:
                os.unlink(out)
            except OSError:
                pass
        raise
    finally:
        if output_fd >= 0:
            os.close(output_fd)


def option(arguments: list[str], flag: str, default=None):
    if flag in arguments:
        position = arguments.index(flag)
        if position + 1 >= len(arguments):
            raise Failure("INVALID_ARGUMENT")
        return arguments[position + 1]
    return default


def main(arguments: list[str]) -> int:
    try:
        if len(arguments) < 2:
            raise Failure("INVALID_ARGUMENT")
        command, archive = arguments[0], arguments[1]
        rest = arguments[2:]
        if command == "list":
            limit = int(option(rest, "--max-entries", DEFAULT_MAX_ENTRIES))
            if not 1 <= limit <= 1_000_000:
                raise Failure("INVALID_ARGUMENT")
            result = list_archive(archive, limit)
        elif command == "read":
            result = read_member(
                archive,
                int(option(rest, "--index")),
                option(rest, "--name-b64"),
                option(rest, "--out"),
                int(option(rest, "--max-bytes")),
                option(rest, "--expect"),
            )
        else:
            raise Failure("INVALID_ARGUMENT")
    except Failure as failure:
        result = {"success": False, "code": failure.code}
    except (TypeError, ValueError):
        result = {"success": False, "code": "INVALID_ARGUMENT"}
    except OSError as error:
        result = {"success": False, "code": "IO_ERROR", "errno": error.errno}
    # Structured CLI result, not a production log; member contents never enter output.
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0 if result.get("success") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
