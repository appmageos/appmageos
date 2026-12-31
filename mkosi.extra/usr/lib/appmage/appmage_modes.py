"""Folders and files of root's programs that other accounts reach.

Most of these programs run with UMask=0077, so the mode given to mkdir() or open() loses what it grants to others,
and folders made on the way get no mode at all. These two functions set the mode whatever the umask is.
scripts/check-shared-modes.py refuses such a mode anywhere else.
"""
import errno
import os
import pathlib
import stat


def folder(path, mode, *, dir_fd=None):
    """Make PATH and what is missing above it, each with MODE. An existing folder gets MODE too; what is above it stays
    as it is. Never follows a link in the last place."""
    if dir_fd is None:
        path = pathlib.Path(path)
        for parent in reversed(path.parents):
            if not parent.exists():
                _one(parent, mode, None)
    _one(path, mode, dir_fd)


def _one(path, mode, dir_fd):
    try:
        os.mkdir(path, 0o700, dir_fd=dir_fd)
    except FileExistsError:
        pass
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
    try:
        if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
            os.fchmod(fd, mode)
    finally:
        os.close(fd)


def create(path, mode, *, dir_fd=None):
    """A new file with MODE, open for writing. Fails when anything has that name already."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dir_fd)
    try:
        os.fchmod(fd, mode)
    except OSError as error:
        # The file is ours, so this is a drive without modes (FAT): everybody can read it there anyway.
        if error.errno not in (errno.EPERM, errno.EOPNOTSUPP):
            os.close(fd)
            raise
    return fd
