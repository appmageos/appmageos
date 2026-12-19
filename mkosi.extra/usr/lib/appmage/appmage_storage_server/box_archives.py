"""Private staging under the tmpfiles cleanup policy for Box archives."""
import os
import pathlib
import tempfile


def export_directory(stack, restores):
    import fcntl
    root = restores / ".box-exports"
    root.mkdir(mode=0o700, exist_ok=True)
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    parent = os.open(root, flags)
    try:
        # Prevent a tmpfiles cleanup between mkdir and acquiring the child lock.
        fcntl.flock(parent, fcntl.LOCK_SH)
        directory = pathlib.Path(stack.enter_context(tempfile.TemporaryDirectory(dir=root)))
        guard = os.open(directory, flags)
        stack.callback(os.close, guard)
        fcntl.flock(guard, fcntl.LOCK_SH)
        return directory, guard
    finally:
        os.close(parent)
