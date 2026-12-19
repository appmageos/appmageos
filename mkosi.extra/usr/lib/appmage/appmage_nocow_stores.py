"""Database folders that are No_COW on Btrfs: the one list, and the code that applies it.

SQLite rewrites and fsyncs small pieces of the same files. On a compressed copy-on-write subvolume
each of those writes allocates a new extent and new metadata, which a USB stick handles very badly.
Spec and the trade-off (no Btrfs checksum or compression for these files): user-home-persistence.md,
"Database folders".

appmage-home-layout calls this as the person, at login, before their session starts. Btrfs takes
No_COW only on an empty file, so existing databases are copied byte for byte into No_COW files that
replace them. A copy with identical bytes needs no SQLite checkpoint: the database, its -wal and its
-journal stay consistent whichever of them were already replaced when the power goes. It is only
safe while nothing has them open, so the caller passes rewrite=False when a session is running.

Self-describing, like the cache repair in appmage-portable-write-policy.sh: the store's own folder
gets the flag last, so a folder that has it is finished and costs one ioctl at later logins.
"""
from __future__ import annotations

import errno
import fcntl
import os
import stat
import struct
import time

FS_IOC_GETFLAGS = 0x80086601
FS_IOC_SETFLAGS = 0x40086602
FS_NOCOW_FL = 0x00800000

# (base in appmage_user_dirs.resolve(), folder, whole tree?, subfolders that stay copy-on-write).
# Whole trees hold databases further down: WebKit profiles (per site), WhatsApp (per account).
# The others hold one database of our own; their media folders keep checksums.
STORES = (
    ("data", "appmage/browser", True, ()),
    ("data", "appmage/web-pools", True, ()),
    ("data", "shell", True, ()),
    ("data", "appmage/whatsapp", True, ()),
    ("data", "appmage/mail", False, ("blobs",)),
    ("data", "appmage/chat", False, ("blobs", "staging", "media")),
    ("data", "appmage/contacts", False, ("blobs",)),
    ("data", "appmage/calendar", False, ("ics",)),
    ("data", "appmage/voip", False, ()),
    ("data", "appmage/media", False, ()),
    ("data", "appmage/assets", False, ()),
    ("config", "desktop-config/ai-agent", False, ()),
    ("config", "appmage/keyring", False, ()),
)
CACHE_STORES = ("appmage/browser", "appmage/web-pools", "shell")
CACHE_SKIP = ("WebKitCache", "CacheStorage")
DB_SUFFIXES = (".db", ".sqlite", ".sqlite3")
DB_COMPANIONS = ("-wal", "-journal", "-shm")
TEMP_PREFIX = ".nocow-"
# A login must not wait for a large copy on a slow stick. A bigger database stays as it is: its
# -wal, the file SQLite fsyncs, is No_COW through the folder.
MAX_FILE = 64 * 1024 * 1024
MAX_BYTES = 128 * 1024 * 1024
MAX_SECONDS = 60


def is_database(name):
    for companion in DB_COMPANIONS:
        if name.endswith(companion):
            name = name[:-len(companion)]
            break
    return name.endswith(DB_SUFFIXES)


def get_flags(fd):
    """The inode flags, or None where the file system has none (tmpfs)."""
    buffer = bytearray(8)
    try:
        fcntl.ioctl(fd, FS_IOC_GETFLAGS, buffer)
    except OSError as error:
        if error.errno in (errno.ENOTTY, errno.EOPNOTSUPP, errno.EINVAL):
            return None
        raise
    return struct.unpack_from("I", buffer)[0]


def set_nocow(fd, on=True):
    """True when the flag is as asked afterwards. Btrfs ignores it on a file that holds data."""
    flags = get_flags(fd)
    if flags is None:
        return False
    wanted = flags | FS_NOCOW_FL if on else flags & ~FS_NOCOW_FL
    if wanted != flags:
        try:
            fcntl.ioctl(fd, FS_IOC_SETFLAGS, struct.pack("I", wanted) + bytes(4))
        except OSError as error:
            if error.errno in (errno.ENOTTY, errno.EOPNOTSUPP, errno.EINVAL):
                return False
            raise
    return bool(get_flags(fd) & FS_NOCOW_FL) == on


def _open_dir(path):
    return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)


def _mark_dir(path, on=True):
    fd = _open_dir(path)
    try:
        return set_nocow(fd, on)
    finally:
        os.close(fd)


def _is_nocow(path):
    """None where the file system has no flags."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        flags = get_flags(fd)
        return None if flags is None else bool(flags & FS_NOCOW_FL)
    finally:
        os.close(fd)


def _copy_to_nocow(path):
    """A No_COW byte copy next to `path`, not yet synced. Returns (temp, original stat)."""
    folder, name = os.path.split(path)
    temp = os.path.join(folder, TEMP_PREFIX + name)
    src = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        before = os.fstat(src)
        dst = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            if not set_nocow(dst):
                raise OSError(errno.EOPNOTSUPP, "No_COW not available")
            offset = 0
            while offset < before.st_size:
                sent = os.sendfile(dst, src, offset, min(before.st_size - offset, 8 * 1024 * 1024))
                if sent == 0:
                    raise OSError(errno.EIO, "file became shorter")
                offset += sent
            os.fchmod(dst, stat.S_IMODE(before.st_mode))
            os.utime(dst, ns=(before.st_atime_ns, before.st_mtime_ns))
        except BaseException:
            os.unlink(temp)
            raise
        finally:
            os.close(dst)
    finally:
        os.close(src)
    return temp, before


def _syncfs(path):
    import ctypes
    fd = _open_dir(path)
    try:
        if ctypes.CDLL(None, use_errno=True).syncfs(fd) != 0:
            raise OSError(ctypes.get_errno(), "syncfs")
    finally:
        os.close(fd)


class Budget:
    def __init__(self, max_bytes=MAX_BYTES, seconds=MAX_SECONDS):
        self.bytes = max_bytes
        self.deadline = time.monotonic() + seconds

    def take(self, size):
        if size > self.bytes or time.monotonic() > self.deadline:
            return False
        self.bytes -= size
        return True


def _candidates(store, tree):
    """(folders below the store, database files), with leftovers of an interrupted run removed."""
    folders, files = [], []
    for folder, names, entries in os.walk(store):
        names[:] = [name for name in names if tree and name not in CACHE_SKIP]
        for entry in entries:
            path = os.path.join(folder, entry)
            if entry.startswith(TEMP_PREFIX):
                os.unlink(path)
            elif is_database(entry):
                info = os.lstat(path)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    files.append((path, info.st_size))
        folders += [os.path.join(folder, name) for name in names
                    if not os.path.islink(os.path.join(folder, name))]
    return folders, files


def _convert(store, tree, budget):
    """True when every database that can be converted was."""
    folders, files = _candidates(store, tree)
    copies, complete = [], True
    try:
        for path, size in files:
            if size > MAX_FILE or _is_nocow(path):
                continue
            free = os.statvfs(store)
            if not budget.take(size) or free.f_bavail * free.f_frsize < 4 * size + MAX_FILE:
                complete = False
                break
            copies.append((path, *_copy_to_nocow(path)))
        if copies:
            _syncfs(store)  # one flush for all of them, before any original is replaced
        while copies:
            path, temp, before = copies[-1]
            now = os.lstat(path)
            if (now.st_ino, now.st_size, now.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns):
                os.rename(temp, path)
            else:
                os.unlink(temp)
                complete = False
            copies.pop()
    finally:
        for _path, temp, _before in copies:
            try:
                os.unlink(temp)
            except OSError:
                pass
    for folder in folders:
        _mark_dir(folder)
    return complete


def ensure_stores(bases, rewrite, create=True, stores=STORES, budget=None):
    """bases: {"data": path, "config": path}. Returns [(store, "done" | "ready" | "later" | "error N")]
    for every store that was not simply up to date."""
    budget = budget or Budget()
    report = []
    for base, relative, tree, keep_cow in stores:
        store = os.path.join(bases[base], relative)
        try:
            if not os.path.isdir(store):
                if not create:
                    continue
                os.makedirs(store, 0o700, exist_ok=True)
            marked = _is_nocow(store)
            if marked is None:
                continue  # not Btrfs: nothing to do
            if marked:
                continue
            empty = not os.listdir(store)
            if not empty and (not rewrite or not _convert(store, tree, budget)):
                report.append((relative, "later"))
                continue
            for name in keep_cow:
                # Made now, while new folders are still copy-on-write: they keep their checksums.
                os.makedirs(os.path.join(store, name), 0o700, exist_ok=True)
            if _mark_dir(store):
                report.append((relative, "ready" if empty else "done"))
        except OSError as error:
            report.append((relative, f"error {error.errno}"))
    return report


def ensure_cache(cache, rewrite, budget=None):
    """Databases in the cache tier (WebKit's favicons). The boot policy already marked every folder
    there, so the folder flag says nothing about older files: look at the few databases themselves.
    WebKit's own HTTP cache files are written once and stay as they are."""
    budget = budget or Budget()
    report = []
    for relative in CACHE_STORES if rewrite else ():
        store = os.path.join(cache, relative)
        try:
            if os.path.isdir(store) and _is_nocow(store) and not _convert(store, True, budget):
                report.append((relative, "later"))
        except OSError as error:
            report.append((relative, f"error {error.errno}"))
    return report
