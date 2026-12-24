"""A temporary folder for tests that read how much disk space files take.

It is in memory when the machine has /dev/shm. A file system that compresses, or that counts a file's blocks
only seconds later (ZFS), would report another size for the same file.
"""
import os
import tempfile

MEMORY = "/dev/shm"


def memory_folder():
    return tempfile.TemporaryDirectory(dir=MEMORY if os.access(MEMORY, os.W_OK | os.X_OK) else None)
