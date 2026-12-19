#!/usr/bin/env python3
"""Every database file under /var with its own No_COW flag. Read-only; runs in the guest as root (`just db-scan`).

SQLite files are found by their content as well as by name, with their -wal, -shm and -journal files. Also lists the
other copy-on-write files written since boot, largest first. Prints one JSON object.
"""
import fcntl
import json
import os
import stat
import struct
import sys
import time

FS_IOC_GETFLAGS = 0x80086601
FS_NOCOW_FL = 0x00800000
COMPANIONS = ("-wal", "-shm", "-journal")
NAMES = (".db", ".sqlite", ".sqlite3")
MAGIC = b"SQLite format 3\0"
KEEP_WRITTEN = 60


def is_database(name, head):
    if head == MAGIC:
        return True
    for companion in COMPANIONS:
        if name.endswith(companion):
            return True
    return name.endswith(NAMES)


def nocow(fd):
    """True or False, or None where the file system has no such flag."""
    try:
        return bool(struct.unpack("l", fcntl.ioctl(fd, FS_IOC_GETFLAGS, b"\0" * struct.calcsize("l")))[0] & FS_NOCOW_FL)
    except OSError:
        return None


def mount_table(text):
    """{mount point: file system}; the last mount on a point is the one in use."""
    return {line.split()[1].replace("\\040", " "): line.split()[2] for line in text.splitlines() if len(line.split()) > 2}


def file_system(path, mounts):
    while path not in mounts and path != "/":
        path = os.path.dirname(path)
    return mounts.get(path, "?")


def scan(root, mounts, boot, flag=nocow):
    databases, written, skipped, unreadable, seen, files = [], [], [], [], set(), 0
    for folder, folders, names in os.walk(root):
        kind = file_system(folder, mounts)
        if kind == "tmpfs":  # in memory: no flag, and gone at the next boot; a disk mounted below it still counts
            if folder in mounts or folder == root:
                skipped.append(folder)
            folders[:] = [name for name in folders if any(m == (path := os.path.join(folder, name)) or m.startswith(path + "/") for m in mounts)]
            continue
        folder_flag = "unread"
        for name in names:
            path = os.path.join(folder, name)
            try:
                info = os.lstat(path)
                if not stat.S_ISREG(info.st_mode):
                    continue
                files += 1
                if (info.st_dev, info.st_ino) in seen:  # the same file through a second mount
                    continue
                seen.add((info.st_dev, info.st_ino))
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                try:
                    head, own = os.pread(fd, 16, 0), flag(fd)
                finally:
                    os.close(fd)
            except OSError as error:
                unreadable.append(f"{path}: {error.strerror}")
                continue
            since_boot = info.st_mtime >= boot
            if is_database(name, head):
                if folder_flag == "unread":
                    fd = os.open(folder, os.O_RDONLY)
                    folder_flag = flag(fd)
                    os.close(fd)
                databases.append({"path": path, "nocow": own, "folderNocow": folder_flag, "bytes": info.st_size, "sinceBoot": since_boot})
            elif own is False and since_boot:
                written.append({"path": path, "bytes": info.st_size})
    written.sort(key=lambda item: -item["bytes"])
    return {"files": files, "databases": sorted(databases, key=lambda item: (item["nocow"] is True, item["path"])),
            "inMemory": skipped, "unreadable": unreadable, "cowWritten": len(written),
            "cowWrittenBytes": sum(item["bytes"] for item in written), "cowWrittenLargest": written[:KEEP_WRITTEN]}


def closed_homes(mounts, root="/var/home"):
    """Encrypted homes (<name>.home) that nobody has open: their databases cannot be seen."""
    try:
        names = sorted(name[:-5] for name in os.listdir(root) if name.endswith(".home"))
    except OSError:
        return []
    return [name for name in names if not any(point in mounts for point in (f"/home/{name}", f"{root}/{name}"))]


def main():
    with open("/proc/mounts", encoding="utf-8", errors="surrogateescape") as handle:
        mounts = mount_table(handle.read())
    with open("/proc/uptime", encoding="ascii") as handle:
        boot = time.time() - float(handle.read().split()[0])
    root = sys.argv[1] if len(sys.argv) > 1 else "/var"
    result = scan(root, mounts, boot)
    print(json.dumps({"root": root, "fileSystem": file_system(root, mounts), "closedHomes": closed_homes(mounts), **result}))


if __name__ == "__main__":
    main()
