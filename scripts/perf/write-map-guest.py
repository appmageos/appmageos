#!/usr/bin/env python3
"""Which files are written on the Btrfs /var, and are they copy-on-write or No_COW files?

Reads the kernel's own events in a private trace instance (removed at the end): every data write
(btrfs_ordered_extent_add, which says whether it took new space or overwrote in place), every fsync with how
long it took, transaction commits, and the disk's write requests (metadata marked M). Changes no file
on /var. New space is normal for the first write of any file, also a No_COW one, so whether a file is
No_COW comes from its own flag, read while it exists ("nocowFile", null when it was gone by then). Very small files live inside the metadata and show up only as fsyncs and metadata bytes.
"""
import argparse, collections, fcntl, json, os, re, select, signal, stat, struct, subprocess, sys, time

TRACING = "/sys/kernel/tracing"
EVENTS = ("btrfs/btrfs_ordered_extent_add", "btrfs/btrfs_sync_file_enter", "btrfs/btrfs_sync_file_exit",
          "btrfs/btrfs_transaction_commit", "block/block_rq_issue")
LINE = re.compile(r"^\s*(?P<comm>.+)-(?P<pid>\d+)\s+\[\d+\]\s+\S+\s+(?P<ts>\d+\.\d+): (?P<event>\w+): (?P<rest>.*)$")
LOST = re.compile(r"LOST (\d+) EVENTS")


class Map:
    def __init__(self, device=None):
        self.device, self.files, self.open_syncs = device, {}, {}
        self.commits = self.lost = self.disk = self.metadata = 0

    def file(self, root, ino):
        return self.files.setdefault((root, ino), {"newSpace": 0, "inPlace": 0, "compressed": 0, "writes": 0,
                                                   "fsyncs": 0, "fsyncMaxMs": 0.0, "fsyncTotalMs": 0.0, "by": collections.Counter()})

    def feed(self, line):
        lost = LOST.search(line)
        if lost:
            self.lost += int(lost[1])
        found = LINE.match(line)
        if not found:
            return
        event, rest, pid, ts = found["event"], found["rest"], int(found["pid"]), float(found["ts"])
        if event == "block_rq_issue":
            part = rest.split()
            if len(part) > 2 and part[0] == self.device and "W" in part[1]:
                self.disk += int(part[2])
                if "M" in part[1]:
                    self.metadata += int(part[2])
        elif event == "btrfs_transaction_commit":
            self.commits += 1
        elif event == "btrfs_sync_file_exit":
            begun = self.open_syncs.pop(pid, None)
            if begun:
                entry, ms = self.files[begun[0]], (ts - begun[1]) * 1000
                entry["fsyncTotalMs"] += ms
                entry["fsyncMaxMs"] = max(entry["fsyncMaxMs"], ms)
        else:
            values = dict(re.findall(r"(\w+)=([^\s(]+)", rest))
            if "root" not in values or "ino" not in values:
                return
            key = (int(values["root"]), int(values["ino"]))
            entry = self.file(*key)
            if event == "btrfs_sync_file_enter":
                entry["fsyncs"] += 1
                entry["by"][found["comm"].strip()] += 1
                self.open_syncs[pid] = (key, ts)
            elif event == "btrfs_ordered_extent_add":
                flags, size = values.get("flags", "").split("|"), int(values["disk_len"])
                entry["inPlace" if "NOCOW" in flags or "PREALLOC" in flags else "newSpace"] += size
                entry["writes"] += 1
                entry["compressed"] += size if "COMPRESSED" in flags else 0


def run(*command):
    return subprocess.run(command, capture_output=True, text=True, timeout=20).stdout


def subvolumes(mount):
    paths = {5: mount}
    for line in run("btrfs", "subvolume", "list", mount).splitlines():
        part = line.split()
        paths[int(part[1])] = os.path.join(mount, line.split(" path ", 1)[1])
    return paths


def resolve(volumes, root, ino):
    base = volumes.get(root)
    if not base:
        return None
    names = run("btrfs", "inspect-internal", "inode-resolve", str(ino), base).splitlines()
    return names[0] if names else None


def nocow_flag(path):
    """The file's own No_COW flag; None when it cannot be read (gone, or not a regular file)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        flags = bytearray(8)
        fcntl.ioctl(fd, 0x80086601, flags)  # FS_IOC_GETFLAGS
        return bool(struct.unpack_from("I", flags)[0] & 0x00800000)  # FS_NOCOW_FL
    except OSError:
        return None
    finally:
        os.close(fd)


def record(seconds, mount):
    source = run("findmnt", "-no", "SOURCE", mount).split("[")[0].strip()
    part = os.path.realpath(f"/sys/class/block/{os.path.basename(os.path.realpath(source))}")
    parent = os.path.dirname(part) if os.path.exists(f"{part}/partition") else part
    device = open(f"{parent}/dev").read().strip().replace(":", ",")
    here = f"{TRACING}/instances/appmage-write-map"
    if os.path.isdir(here):
        raise SystemExit("write-map: another recording is running on this machine")
    os.mkdir(here)
    def put(name, value):
        with open(f"{here}/{name}", "w") as out:
            out.write(value)
    names, nocow, volumes, result = {}, {}, subvolumes(mount), Map(device)
    pipe = None
    try:
        put("buffer_size_kb", "8192")
        for event in EVENTS:
            put(f"events/{event}/enable", "1")
        pipe = os.open(f"{here}/trace_pipe", os.O_RDONLY | os.O_NONBLOCK)
        started, rest, next_names = time.monotonic(), b"", 0.0
        while time.monotonic() - started < seconds:
            if select.select([pipe], [], [], 0.5)[0]:
                try:
                    rest += os.read(pipe, 1 << 20)
                except BlockingIOError:
                    pass
                *lines, rest = rest.split(b"\n")
                for line in lines:
                    result.feed(line.decode("utf-8", "replace"))
            # Names are looked up while the file still exists; temporary files go quickly.
            if time.monotonic() > next_names:
                for key in [key for key in result.files if key not in names][:40]:
                    path = resolve(volumes, *key)
                    if path:
                        names[key], nocow[key] = path, nocow_flag(path)
                next_names = time.monotonic() + 2
        elapsed = time.monotonic() - started
    finally:
        if pipe is not None:
            os.close(pipe)
        os.rmdir(here)
    files = []
    for key, entry in result.files.items():
        path = names.get(key) or resolve(volumes, *key)
        flag = nocow[key] if key in nocow else nocow_flag(path) if path else None
        path = path or f"(deleted file, subvolume {os.path.relpath(volumes.get(key[0], str(key[0])), mount)})"
        files.append({"path": path, "nocowFile": flag, **entry, "by": [name for name, _ in entry["by"].most_common(3)]})
    files.sort(key=lambda item: (-item["newSpace"] - item["inPlace"], -item["fsyncs"]))
    return {"seconds": round(elapsed, 1), "mount": mount, "device": source, "lostEvents": result.lost, "commits": result.commits,
            "diskBytes": result.disk, "metadataBytes": result.metadata,
            **{name: sum(item["newSpace"] + item["inPlace"] for item in files if item["nocowFile"] is kind)
               for name, kind in (("cowFileBytes", False), ("nocowFileBytes", True), ("unknownFileBytes", None))}, "files": files}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=int, default=60)
    parser.add_argument("--mount", default="/var")
    options = parser.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    print(json.dumps(record(options.seconds, options.mount)))
