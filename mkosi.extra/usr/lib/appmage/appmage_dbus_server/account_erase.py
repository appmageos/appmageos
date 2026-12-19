"""Erase set-aside account data for good, and keep the list of what is still there.

Runs in its own low-priority unit (appmage-removed-accounts.service), never in Root1. Every
record marked "erasing" is finished, however often it is interrupted: the record goes only after
every folder of its transaction is gone and the disk has it. Nothing is erased because of what
the data contains, only because of a record an administrator's choice made.
"""
import errno
import fcntl
import logging
import os
import stat
import struct
import subprocess
import sys
from uuid import uuid4

from . import account_fs, account_journal, account_storage

LOG = logging.getLogger("appmage-dbus-server.account-erase")
UNIT = "appmage-removed-accounts.service"
# The one switch for erasing a removed account's data: the checkbox, the Erase button, os-cfg, Root1
# and this worker all follow it. Off until the security review has passed it.
ENABLED = False
# Failed tries before an erase stops and waits for an administrator (the unit waits longer each time).
TRIES = 5
BTRFS_MAGIC = 0x9123683E
SUBVOLUME_ROOT_INODE = 256
# linux/btrfs.h
BTRFS_IOC_SNAP_DESTROY = 0x5000940F
BTRFS_IOC_SUBVOL_SETFLAGS = 0x4008941A
BTRFS_PATH_NAME_MAX = 4087
# Open folders at once. A deeper tree is lifted up, so no nesting can exhaust descriptors.
DEPTH = 64


def _is_subvolume(fd):
    return os.fstat(fd).st_ino == SUBVOLUME_ROOT_INODE and account_fs.filesystem_type(fd) == BTRFS_MAGIC


def _destroy_subvolume(parent, name):
    # A bytearray: fcntl.ioctl refuses bytes of more than 1024.
    argument = bytearray(struct.pack("=q", 0) + os.fsencode(name).ljust(BTRFS_PATH_NAME_MAX + 1, b"\0"))
    fcntl.ioctl(parent, BTRFS_IOC_SNAP_DESTROY, argument)


def _make_writable(fd):
    try:
        fcntl.ioctl(fd, BTRFS_IOC_SUBVOL_SETFLAGS, struct.pack("=Q", 0))
    except OSError as error:
        if error.errno not in (errno.ENOTTY, errno.EINVAL):
            raise


def _clear_flags(fd):
    """An immutable or append-only file (chattr) would stop its folder from going."""
    # The kernel reads and writes an int, whatever the request number says (linux/fs.h).
    FS_IOC_GETFLAGS, FS_IOC_SETFLAGS, LOCKED = 0x80086601, 0x40086602, 0x30
    try:
        value, = struct.unpack("=i4x", fcntl.ioctl(fd, FS_IOC_GETFLAGS, bytes(8)))
        if value & LOCKED:
            fcntl.ioctl(fd, FS_IOC_SETFLAGS, struct.pack("=i4x", value & ~LOCKED))
    except OSError as error:
        if error.errno not in (errno.ENOTTY, errno.EOPNOTSUPP, errno.EINVAL, errno.EPERM):
            raise


def _unlink(parent, name):
    try:
        os.unlink(name, dir_fd=parent)
    except FileNotFoundError:
        return
    except PermissionError:
        _clear_flags(parent)
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISREG(info.st_mode):
            fd = account_fs.open_entry(name, parent, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            try:
                _clear_flags(fd)
            finally:
                os.close(fd)
        os.unlink(name, dir_fd=parent)


def _open_directory(name, parent):
    """A folder of the tree being erased. A btrfs subvolume is another device, not a mount:
    NO_XDEV looks at mounts, so it opens, and a mounted folder does not."""
    return account_fs.open_entry(name, parent, account_fs.DIRECTORY)


class _Folder:
    """One folder on the way down: its name in the folder above, a descriptor, what is left in it."""

    def __init__(self, name, fd):
        self.name, self.fd, self.device = name, fd, os.fstat(fd).st_dev
        if _is_subvolume(fd):
            _make_writable(fd)
        _clear_flags(fd)
        with os.scandir(fd) as entries:
            found = [(entry.name, entry.is_dir(follow_symlinks=False)) for entry in entries]
        self.folders = [child for child, directory in found if directory]
        for child, directory in found:
            if not directory:
                _unlink(fd, child)


def erase_tree(vault, name):
    """Remove one entry of a vault folder and everything in it. Safe to repeat.

    Every step works on a pinned folder and one name, never a path, follows no link and enters
    no mount (EXDEV stops it with the data untouched below that point)."""
    try:
        info = os.stat(name, dir_fd=vault, follow_symlinks=False)
    except FileNotFoundError:
        return
    if not stat.S_ISDIR(info.st_mode):
        _unlink(vault, name)
        return
    stack = []
    try:
        _enter(stack, vault, name)
        while stack:
            folder = stack[-1]
            if not folder.folders:
                os.close(stack.pop().fd)
                _remove_directory(stack[-1].fd if stack else vault, folder.name)
            elif len(stack) >= DEPTH:
                _lift(stack)
            else:
                _enter(stack, folder.fd, folder.folders.pop())
    finally:
        for folder in stack:
            os.close(folder.fd)


def _enter(stack, parent, name):
    """Go into a folder, unless it is a subvolume the kernel can drop at once."""
    fd = _open_directory(name, parent)
    try:
        if not (_is_subvolume(fd) and _destroyed(parent, name)):
            stack.append(_Folder(name, fd))
            fd = None
    finally:
        if fd is not None:
            os.close(fd)


def _destroyed(parent, name):
    try:
        _destroy_subvolume(parent, name)
        return True
    except OSError as error:
        # ENOTEMPTY: another subvolume is inside. Anything else shows again when it is emptied.
        if error.errno in (errno.ENOTEMPTY, errno.EPERM, errno.EACCES, errno.EBUSY):
            return False
        raise


def _lift(stack):
    """Bring a deep folder up, so that few descriptors are open whatever the depth.

    A folder can move within its own subvolume only; a subvolume itself can move anywhere."""
    folder = stack[-1]
    base = next(index for index, above in enumerate(stack) if above.device == folder.device)
    if base < len(stack) - 1:
        source, child = folder.fd, folder.folders.pop()
    else:
        source, child, base = stack[-2].fd, folder.name, 0
    lifted = f".erase-{uuid4().hex}"
    os.rename(child, lifted, src_dir_fd=source, dst_dir_fd=stack[base].fd)
    # The folder below the base still has something in it: it is listed again on its turn.
    stack[base].folders += [lifted, stack[base + 1].name]
    while len(stack) > base + 1:
        os.close(stack.pop().fd)


def _remove_directory(parent, name):
    try:
        os.rmdir(name, dir_fd=parent)
        return
    except FileNotFoundError:
        return
    except OSError as error:
        if error.errno not in (errno.EPERM, errno.EACCES, errno.ENOTEMPTY, errno.EBUSY):
            raise
        refused = error
    fd = _open_directory(name, parent)
    try:
        if not _is_subvolume(fd) or os.listdir(fd):
            raise refused
    finally:
        os.close(fd)
    _destroy_subvolume(parent, name)


def erase(target):
    """Erase everything of one transaction. Returns only when the disk has it."""
    for path in account_storage.retained(target):
        vault = account_fs.trusted(path.parent, private=True)
        try:
            account_fs.detach(vault, path.name)
            erase_tree(vault, path.name)
            os.fsync(vault)
            account_fs.sync_filesystem(vault)
        finally:
            os.close(vault)
    if account_storage.retained(target):
        raise OSError(errno.ENOTEMPTY, "Account data is still there")


def _release_space():
    """btrfs frees a removed subvolume in the background. Done means the space is back."""
    if not account_fs.is_btrfs(account_storage.VAR):
        return
    done = subprocess.run(["btrfs", "subvolume", "sync", str(account_storage.VAR)], capture_output=True, timeout=3600,
                          check=False)
    if done.returncode != 0:
        raise OSError(errno.EIO, "The file system still holds erased account data")


def size_of(target):
    """Bytes on disk of everything kept under this target. Enters no mount, follows no link."""
    total, seen = 0, set()
    for path in account_storage.retained(target):
        vault = account_fs.trusted(path.parent, private=True)
        try:
            total += _size(vault, path.name, seen)
        finally:
            os.close(vault)
    return total


def _size(vault, name, seen):
    info = os.stat(name, dir_fd=vault, follow_symlinks=False)
    total = info.st_blocks * 512
    if not stat.S_ISDIR(info.st_mode):
        return total
    try:
        root = _open_directory(name, vault)
    except OSError:
        return total
    try:
        for _, folders, files, fd in os.fwalk(".", dir_fd=root, follow_symlinks=False, onerror=None):
            for entry in (*folders, *files):
                try:
                    info = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                except OSError:
                    continue
                if info.st_nlink > 1 and not stat.S_ISDIR(info.st_mode):
                    if (info.st_dev, info.st_ino) in seen:
                        continue
                    seen.add((info.st_dev, info.st_ino))
                total += info.st_blocks * 512
    finally:
        os.close(root)
    return total


def adopt():
    """Give data without a record one, so it is listed and an administrator can erase it.
    It is never erased by itself."""
    for target, username, changed in account_storage.adopt():
        record = account_journal.new("kept", username, leftover=True)
        record.update(target=target, createdAt=changed, bytes=None)
        account_journal.write(account_storage.VAR, record)


def stopped(record):
    """An erase that failed too often. Settings shows it, and an administrator can try again."""
    return record["phase"] == "erasing" and record.get("failures", 0) >= TRIES


def due(record):
    return ENABLED and record["phase"] == "erasing" and not stopped(record)


def _failed_once_more(var, record):
    """True when it will be tried again."""
    with account_storage.exclusive(wait=600):
        current = account_journal.get(var, record["target"])
        if current is None or current["phase"] != "erasing":
            return False
        current = {**current, "failures": current.get("failures", 0) + 1}
        account_journal.write(var, current)
    if stopped(current):
        LOG.error("Erasing the data of a removed account stopped after %d tries (%s)", TRIES, record["target"])
    return not stopped(current)


def work():
    """Finish every erase, then bring the list of kept data up to date. Returns how many are to be
    tried again."""
    var, failed = account_storage.VAR, 0
    with account_storage.exclusive(wait=600):
        adopt()
    for record in account_journal.final(var):
        try:
            if record["phase"] == "erasing":
                if not due(record):
                    continue
                erase(record["target"])
                _release_space()
                account_journal.remove(var, record)
                LOG.info("Erased the data of a removed account (%s)", record["target"])
            elif not account_storage.retained(record["target"]):
                account_journal.remove(var, record)
            elif record.get("bytes") is None:
                measured = size_of(record["target"])
                with account_storage.exclusive(wait=600):
                    current = account_journal.get(var, record["target"])
                    if current and current["phase"] == "kept":
                        account_journal.write(var, {**current, "bytes": measured})
        except Exception:  # noqa: BLE001 - one account must not stop the others
            LOG.exception("Could not finish the data of a removed account (%s)", record["target"])
            failed += record["phase"] != "erasing" or _failed_once_more(var, record)
    return failed


def _asked():
    """What is to be erased or measured, as the records say now."""
    return {(record["target"], record["phase"]) for record in account_journal.final(account_storage.VAR)
            if due(record) or (record["phase"] == "kept" and record.get("bytes") is None)}


def main():
    """systemd ignores a start of this unit while it still works, so what was asked for meanwhile is
    looked for before it ends (found on a real machine, 2026-12-18: an erase stayed open until Root1
    started again). Each is tried once here; systemd starts the unit again (Restart=on-failure),
    later each time, while this is 1."""
    failed, seen = 0, set()
    while True:
        seen |= _asked()
        failed += work()
        if failed or _asked() <= seen:
            return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
