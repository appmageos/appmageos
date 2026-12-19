"""The kernel calls account removal rests on: open without links or mounts, find and detach
mounts, move an entry without following anything.

A folder a person can write to may hold a FUSE mount that never answers, or that makes a rename
fail with EBUSY. Nothing here asks such a mount anything: openat2 with RESOLVE_NO_XDEV refuses
to enter it, mountinfo lists it, and umount2 detaches it.
"""
import ctypes
import errno
import os
from pathlib import Path
import re
import stat
import struct
import time

# linux/openat2.h. The system call has the same number on every architecture.
SYS_OPENAT2 = 437
NO_XDEV, NO_MAGICLINKS, NO_SYMLINKS, BENEATH = 1, 2, 4, 8
# linux/mount.h
MNT_DETACH, UMOUNT_NOFOLLOW = 2, 8
MOUNTINFO = "/proc/self/mountinfo"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
ENTRY = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
ATTEMPTS = 50  # rounds that change nothing
DETACH_SECONDS = 60

_LIBC = ctypes.CDLL(None, use_errno=True)


def _fail():
    number = ctypes.get_errno()
    raise OSError(number, os.strerror(number))


def open_entry(name, parent, flags=ENTRY):
    """Open one name inside a pinned folder. EXDEV when something is mounted on it."""
    if not name or "/" in name or name in (".", ".."):
        raise ValueError("Expected one entry name")
    resolve = NO_XDEV | NO_MAGICLINKS | BENEATH
    how = ctypes.create_string_buffer(struct.pack("=QQQ", flags, 0, resolve), 24)
    for _ in range(ATTEMPTS):
        fd = _LIBC.syscall(ctypes.c_long(SYS_OPENAT2), ctypes.c_int(parent), ctypes.c_char_p(os.fsencode(name)),
                           how, ctypes.c_size_t(24))
        if fd >= 0:
            return fd
        # EAGAIN: something was renamed meanwhile. Somebody can do that all day, so not forever.
        if ctypes.get_errno() not in (errno.EINTR, errno.EAGAIN):
            break
    _fail()


def mount_points():
    """Every mount point of this mount namespace."""
    with open(MOUNTINFO, "rb") as handle:
        for line in handle:
            fields = line.split()
            if len(fields) > 4:
                yield os.fsdecode(re.sub(rb"\\([0-7]{3})", lambda m: bytes([int(m[1], 8)]), fields[4]))


def _names(path):
    """/home is /var/home mounted again, and a mount inside either shows under both."""
    path = os.path.normpath(str(path))
    yield path
    for one, other in (("/var/home", "/home"), ("/home", "/var/home")):
        if path == one or path.startswith(one + "/"):
            yield other + path[len(one):]


def mounts_below(path, *, itself=True):
    """Mount points at or below path, deepest first. Reads mountinfo only, so it cannot hang."""
    names = tuple(_names(path))
    found = [point for point in mount_points() if any(
        (itself and point == name) or point.startswith(name + "/") for name in names)]
    return sorted(set(found), key=lambda point: point.count("/"), reverse=True)


def fuse_owner(point):
    """The UID that mounted the FUSE file system on top of this point, or None."""
    owner = None
    with open(MOUNTINFO, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if line.split()[4] == str(point).replace(" ", "\\040"):
                match = re.search(r" - fuse\S* .*\buser_id=(\d+)", line)
                owner = int(match[1]) if match else None
    return owner


def path_of(fd, name=""):
    return os.path.join(os.readlink(f"/proc/self/fd/{fd}"), name) if name else os.readlink(f"/proc/self/fd/{fd}")


# What a look at a mount says when somebody changed the folders under it: look again.
CHANGED = (errno.EINVAL, errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.EXDEV)


def _umount_at(parent, name):
    """Detach the mount on one name of a pinned folder. Never follows a link."""
    if _LIBC.umount2(os.fsencode(f"/proc/self/fd/{parent}/{name}"), MNT_DETACH | UMOUNT_NOFOLLOW) != 0:
        _fail()


def _detach_point(parent, parts):
    """Walk to the folder that holds the mount one pinned name at a time, then detach it there. A
    path would be looked up again, and a folder on the way can be swapped for a link."""
    fd = os.dup(parent)
    try:
        for part in parts[:-1]:
            inner = open_entry(part, fd, ENTRY | os.O_DIRECTORY)
            os.close(fd)
            fd = inner
        _umount_at(fd, parts[-1])
    finally:
        os.close(fd)


def detach(parent, name, until=None):
    """Detach every mount on or below one name of a pinned folder; returns how many calls that took.
    Raises when one will not go.

    An account can stack mounts by the hundred, or keep adding them: every layer of one point goes
    in one round, only rounds that detach nothing are counted, and the whole has a deadline.

    The topmost mounts only: what is mounted inside them goes with them, so nothing here ever
    has to pass through a mount that may not answer."""
    until = until or time.monotonic() + DETACH_SECONDS
    detached = idle = 0
    while idle < ATTEMPTS and time.monotonic() < until:
        idle += 1
        base = path_of(parent, name)
        points = mounts_below(base)
        if not points:
            return detached
        for point in points:
            if any(point.startswith(other + "/") for other in points):
                continue
            names = next(alias for alias in _names(base) if point == alias or point.startswith(alias + "/"))
            holder = os.dup(parent) if names == base else os.open(os.path.dirname(names), DIRECTORY)
            try:
                if not os.path.samestat(os.fstat(holder), os.fstat(parent)):
                    raise PermissionError("A mount could not be detached")
                while time.monotonic() < until:  # until the kernel says nothing is mounted there
                    _detach_point(holder, [name, *filter(None, point[len(names):].split("/"))])
                    detached += 1
                    idle = 0
            except OSError as error:
                if error.errno not in CHANGED:
                    raise
            finally:
                os.close(holder)
    raise PermissionError("A mount could not be detached")


def open_detached(name, parent, flags=ENTRY, until=None):
    """open_entry after detaching whatever somebody mounted on the name."""
    until = until or time.monotonic() + DETACH_SECONDS
    idle = 0
    while idle < ATTEMPTS and time.monotonic() < until:
        try:
            return open_entry(name, parent, flags)
        except OSError as error:
            if error.errno != errno.EXDEV:
                raise
        idle = 0 if detach(parent, name, until) else idle + 1
    raise PermissionError("A mount could not be detached")


def move(parent, name, vault, target, *, detachable=True, until=None):
    """Rename without replacing. False when there is nothing to move. Both folders are synced.

    The entry goes into the vault first, mounts inside it and all, and they are detached there,
    out of reach. Only a mount on the entry itself stops a rename (EBUSY): that one is detached
    where it is, through the pinned parent."""
    until = until or time.monotonic() + DETACH_SECONDS
    idle = 0
    while idle < ATTEMPTS and time.monotonic() < until:
        if _LIBC.renameat2(parent, os.fsencode(name), vault, os.fsencode(target), 1) == 0:
            os.fsync(vault)
            os.fsync(parent)
            if detachable:
                detach(vault, target)  # out of reach, so nobody adds more: its own time
            return True
        number = ctypes.get_errno()
        if number == errno.ENOENT:
            return False
        if number != errno.EBUSY or not detachable:
            raise OSError(number, os.strerror(number))
        idle = 0 if detach(parent, name, until) else idle + 1
    raise OSError(errno.EBUSY, "A mount could not be detached")


def trusted(name, parent=None, *, private=False, sticky=False):
    """Open a folder only root could have made and only root can change names in."""
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    try:
        require_trusted(fd, private=private, sticky=sticky)
    except BaseException:
        os.close(fd)
        raise
    return fd


def require_trusted(fd, *, private=False, sticky=False):
    info = os.fstat(fd)
    writable = info.st_mode & 0o022 and not (sticky and info.st_mode & stat.S_ISVTX)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or writable
            or (private and stat.S_IMODE(info.st_mode) != 0o700)):
        raise PermissionError("Unsafe account storage parent")


def sync_filesystem(fd):
    if _LIBC.syncfs(fd) != 0:
        _fail()


def private_folder(path):
    """A root-only folder, made durable when it is new."""
    path = Path(path)
    for parent in reversed(path.parents):
        if not parent.is_dir():
            parent.mkdir()
            parent.chmod(0o755)  # whatever the umask is
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        pass
    else:
        fd = os.open(path.parent, DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return trusted(path, private=True)


def filesystem_type(fd):
    buffer = ctypes.create_string_buffer(256)
    if _LIBC.fstatfs(fd, buffer) != 0:
        _fail()
    return struct.unpack_from("@l", buffer)[0] & 0xFFFFFFFF


def is_btrfs(path):
    fd = os.open(path, DIRECTORY)
    try:
        return filesystem_type(fd) == 0x9123683E
    finally:
        os.close(fd)
