#!/usr/bin/env python3
"""TASK-107 slow-storage stall bench (guest side, root). Driven by `just bench-slow-storage`.

Builds a throwaway slow block device that behaves like a USB 2 Bulk-Only flash stick, puts the
same Btrfs the var partition uses on it (compress=zstd, noatime), and measures what a desktop
feels while a cache writer floods it:

  device   null_blk, memory backed, bandwidth limit (--mbps), queue depth 1 (BOT has no
           command queueing), optionally behind dm-delay (--delay-ms per write)
  storm    a WebKit-cache-like writer: many 64 KiB files plus one large file, buffered
  probe    a journald-like writer: 4 KiB write + fsync every 100 ms on the same file system
           (journald's own pattern; its stalls are what froze wayfire in TASK-107)
  beat     a scheduler heartbeat: 20 ms sleeps, overshoot measured
  ui       an interactive writer: 16 KiB buffered write (no fsync) every 100 ms to its own file,
           what a UI process does for a cookie/history/LocalStorage update. A per-device dirty
           cap that throttles every writer (strict_limit) shows up here as blocked write() calls
           (2026-12-17: link clicks froze the desktop on a portable install with a 1.4 MB cap).

Runs the same workload with the policy off (kernel defaults) and on (what
appmage-portable-write-policy.sh applies to a slow var device: strict_limit + max_bytes on the
btrfs-N bdi and the disk bdi, BFQ on the disk). Prints one JSON line with both results.
Nothing outside the throwaway device is touched; everything is removed afterwards.
"""
import argparse
import glob
import json
import os
import statistics
import subprocess
import threading
import time

WORK = "/var/lib/appmage-cache-bench"
NULLB = "/sys/kernel/config/nullb/cachebench"


def sh(*argv, check=True):
    return subprocess.run(argv, check=check, capture_output=True, text=True)


def write(path, value):
    with open(path, "w") as handle:
        handle.write(str(value))


def make_device(args):
    sh("modprobe", "null_blk", "nr_devices=0")
    sh("modprobe", "configfs", check=False)
    if not os.path.isdir("/sys/kernel/config/nullb"):
        sh("mount", "-t", "configfs", "none", "/sys/kernel/config", check=False)
    os.makedirs(NULLB, exist_ok=True)
    for key, value in (("size", args.size_mb), ("blocksize", 4096), ("memory_backed", 1), ("mbps", args.mbps),
                       ("hw_queue_depth", 1), ("submit_queues", 1), ("queue_mode", 2)):
        write(f"{NULLB}/{key}", value)
    write(f"{NULLB}/power", 1)
    index = open(f"{NULLB}/index").read().strip()
    # Recent kernels name the disk after the configfs directory; older ones nullb<index>.
    disk = None
    for _ in range(50):
        disk = next((d for d in (os.path.basename(NULLB), f"nullb{index}") if os.path.exists(f"/dev/{d}")), None)
        if disk:
            break
        time.sleep(0.1)
    if not disk:
        raise RuntimeError("null_blk device did not appear")
    device = f"/dev/{disk}"
    if args.delay_ms > 0:
        sectors = int(open(f"/sys/block/{disk}/size").read())
        table = f"0 {sectors} delay {device} 0 0 {device} 0 {args.delay_ms}"
        sh("dmsetup", "create", "cachebench", "--table", table)
        device = "/dev/mapper/cachebench"
    return disk, device


def remove_device():
    sh("umount", f"{WORK}/mnt", check=False)
    sh("dmsetup", "remove", "cachebench", check=False)
    if os.path.isdir(NULLB):
        write(f"{NULLB}/power", 0)
        os.rmdir(NULLB)


def fresh_fs(device):
    sh("umount", f"{WORK}/mnt", check=False)
    sh("mkfs.btrfs", "-f", "-q", device)
    os.makedirs(f"{WORK}/mnt", exist_ok=True)
    sh("mount", "-t", "btrfs", "-o", "noatime,compress=zstd", device, f"{WORK}/mnt")
    os.makedirs(f"{WORK}/mnt/cache", exist_ok=True)
    os.makedirs(f"{WORK}/mnt/log", exist_ok=True)
    sh("chattr", "+C", f"{WORK}/mnt/cache", check=False)


def bdis(disk, device):
    out = []
    for fsdir in glob.glob("/sys/fs/btrfs/*"):
        members = os.listdir(f"{fsdir}/devices") if os.path.isdir(f"{fsdir}/devices") else []
        name = os.path.basename(os.path.realpath(device))
        if name in members and os.path.exists(f"{fsdir}/bdi"):
            out.append(os.path.realpath(f"{fsdir}/bdi"))
    for name in {disk, os.path.basename(os.path.realpath(device))}:
        if os.path.exists(f"/sys/class/block/{name}/bdi"):
            out.append(os.path.realpath(f"/sys/class/block/{name}/bdi"))
    return list(dict.fromkeys(out))


GLOBAL_DIRTY = ("dirty_bytes", "dirty_background_bytes", "dirty_ratio", "dirty_background_ratio")


def read_global_dirty():
    return {k: open(f"/proc/sys/vm/{k}").read().strip() for k in GLOBAL_DIRTY}


def restore_global_dirty(saved):
    # The *_bytes and *_ratio knobs are exclusive: writing one zeroes the other, so restore the
    # nonzero one of each pair.
    for kind in ("dirty", "dirty_background"):
        if saved[f"{kind}_bytes"] != "0":
            write(f"/proc/sys/vm/{kind}_bytes", saved[f"{kind}_bytes"])
        else:
            write(f"/proc/sys/vm/{kind}_ratio", saved[f"{kind}_ratio"])


def policy(disk, device, on, max_bytes, scheduler="bfq", strict=True, global_bytes=None):
    """off: kernel defaults. on: per-bdi max_bytes (+ strict_limit unless strict=False).
    global_bytes=(dirty, background): system-wide vm.dirty_bytes/dirty_background_bytes instead."""
    applied = {}
    for bdi in bdis(disk, device):
        write(f"{bdi}/strict_limit", 1 if on and strict and max_bytes else 0)
        write(f"{bdi}/max_ratio", 100)
        if on and max_bytes:
            write(f"{bdi}/max_bytes", max_bytes)
        applied[os.path.basename(bdi)] = {k: open(f"{bdi}/{k}").read().strip() for k in ("strict_limit", "max_bytes")}
    if on and global_bytes:
        write("/proc/sys/vm/dirty_bytes", global_bytes[0])
        write("/proc/sys/vm/dirty_background_bytes", global_bytes[1])
    applied["vm"] = read_global_dirty()
    write(f"/sys/block/{disk}/queue/scheduler", scheduler if on else "none")
    applied["scheduler"] = open(f"/sys/block/{disk}/queue/scheduler").read().strip()
    return applied


def pct(values, p):
    if not values:
        return None
    values = sorted(values)
    return round(values[min(len(values) - 1, int(len(values) * p))] * 1000, 1)


def run_once(args, disk, device, on, max_bytes=None, scheduler="bfq", label=None, strict=True, global_bytes=None):
    fresh_fs(device)
    saved = read_global_dirty()
    try:
        return _run(args, disk, device, on, max_bytes, scheduler, label, strict, global_bytes)
    finally:
        restore_global_dirty(saved)


def _run(args, disk, device, on, max_bytes, scheduler, label, strict, global_bytes):
    applied = policy(disk, device, on, args.max_bytes if max_bytes is None else max_bytes, scheduler, strict, global_bytes)
    sh("sync")
    write("/proc/sys/vm/drop_caches", 3)
    stop = threading.Event()
    fsyncs, beats, reads, ui = [], [], [], []
    storm = {}

    def probe():
        fd = os.open(f"{WORK}/mnt/log/journal", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        block = b"j" * 4096
        while not stop.is_set():
            t = time.monotonic()
            os.write(fd, block)
            os.fsync(fd)
            fsyncs.append(time.monotonic() - t)
            time.sleep(0.1)
        os.close(fd)

    def beat():
        while not stop.is_set():
            t = time.monotonic()
            time.sleep(0.02)
            beats.append(time.monotonic() - t - 0.02)

    def reader():
        # A UI-ish read: stat + open + read a small file on the same fs (wayfire/shell config).
        path = f"{WORK}/mnt/log/config.ini"
        with open(path, "w") as handle:
            handle.write("x" * 2048)
        while not stop.is_set():
            t = time.monotonic()
            os.stat(path)
            with open(path) as handle:
                handle.read()
            reads.append(time.monotonic() - t)
            time.sleep(0.1)

    def ui_writer():
        block = b"u" * 16384
        i = 0
        while not stop.is_set():
            t = time.monotonic()
            with open(f"{WORK}/mnt/log/ui{i % 64:02d}", "wb") as handle:
                handle.write(block)
            ui.append(time.monotonic() - t)
            i += 1
            time.sleep(0.1)

    def writer():
        t = time.monotonic()
        chunk = os.urandom(64 * 1024)
        written = 0
        for i in range(args.small_files):
            with open(f"{WORK}/mnt/cache/rec{i:05d}", "wb") as handle:
                handle.write(chunk)
            written += len(chunk)
        big = os.urandom(1024 * 1024)
        with open(f"{WORK}/mnt/cache/blob", "wb") as handle:
            for _ in range(args.big_mb):
                handle.write(big)
                written += len(big)
        storm["writtenMB"] = round(written / 1048576, 1)
        storm["bufferedSeconds"] = round(time.monotonic() - t, 2)
        t2 = time.monotonic()
        os.sync()
        storm["syncSeconds"] = round(time.monotonic() - t2, 2)
        storm["totalSeconds"] = round(time.monotonic() - t, 2)

    threads = [threading.Thread(target=f, daemon=True) for f in (probe, beat, reader, ui_writer)]
    for th in threads:
        th.start()
    time.sleep(2)
    w = threading.Thread(target=writer)
    w.start()
    w.join(timeout=args.timeout)
    time.sleep(2)
    stop.set()
    for th in threads:
        th.join(timeout=60)
    return {
        "policy": label or ("on" if on else "off"), "applied": applied, "storm": storm,
        "fsyncMs": {"n": len(fsyncs), "p50": pct(fsyncs, .5), "p95": pct(fsyncs, .95), "p99": pct(fsyncs, .99),
                    "max": pct(fsyncs, 1.0), "over1s": sum(1 for v in fsyncs if v > 1.0)},
        "readMs": {"p99": pct(reads, .99), "max": pct(reads, 1.0)},
        "uiWriteMs": {"n": len(ui), "p50": pct(ui, .5), "p95": pct(ui, .95), "p99": pct(ui, .99), "max": pct(ui, 1.0),
                      "over100ms": sum(1 for v in ui if v > 0.1)},
        "heartbeatOvershootMs": {"p99": pct(beats, .99), "max": pct(beats, 1.0)},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mbps", type=int, default=8)
    parser.add_argument("--delay-ms", type=int, default=0)
    parser.add_argument("--size-mb", type=int, default=3072)
    parser.add_argument("--small-files", type=int, default=3000)
    parser.add_argument("--big-mb", type=int, default=256)
    parser.add_argument("--max-bytes", type=int, default=2 * 1024 * 1024)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--only", choices=("off", "on"))
    # Extra policy variants, comma-separated: "<max_bytes>:<scheduler>" (strict_limit on),
    # "<max_bytes>:<scheduler>:nostrict" (per-bdi max_bytes without strict_limit), or
    # "global:<dirty_bytes>:<background_bytes>:<scheduler>" (system-wide dirty limits, no bdi cap).
    parser.add_argument("--variants", default="")
    args = parser.parse_args()
    os.makedirs(WORK, exist_ok=True)
    disk, device = make_device(args)
    try:
        runs = [run_once(args, disk, device, on) for on in (False, True) if args.only in (None, "on" if on else "off")]
        for variant in filter(None, args.variants.split(",")):
            parts = variant.split(":")
            if parts[0] == "global":
                runs.append(run_once(args, disk, device, True, 0, parts[3], label=variant,
                                     global_bytes=(int(parts[1]), int(parts[2]))))
            else:
                runs.append(run_once(args, disk, device, True, int(parts[0]), parts[1], label=f"on:{variant}",
                                     strict=not (len(parts) > 2 and parts[2] == "nostrict")))
    finally:
        remove_device()
    print(json.dumps({"bench": "slow-storage-stall", "kernel": os.uname().release, "mbps": args.mbps,
                      "delayMs": args.delay_ms, "maxBytes": args.max_bytes, "runs": runs}))


if __name__ == "__main__":
    main()
