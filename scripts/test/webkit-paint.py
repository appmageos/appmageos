"""Paired diagnostic traces for default and requested GPU tile painting."""
from collections import Counter
import fcntl
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import time
import uuid

root = Path(__file__).resolve().parent
phase = runpy.run_path(str(root / "webkit-phases.py"))


def plan():
    return [(trial, site, count) for trial in range(5) for j, site in enumerate((1, 2, 4))
            for count in ((2, 0) if (trial + j) % 2 else (0, 2))]


def workers(group):
    counts = Counter()
    try:
        for pid in (group / "cgroup.procs").read_text().split():
            proc = Path("/proc") / pid
            if (proc / "exe").readlink().name != "WebKitWebProcess":
                continue
            for name in (proc / "task").glob("*/comm"):
                thread = name.read_text().strip()
                if thread in ("SkiaCPUWorker", "SkiaGPUWorker"):
                    counts[thread] += 1
    except FileNotFoundError:
        pass
    return counts


def trace(index, uid, display, paired=False):
    if paired:
        trial, site, engine = phase["trace_plan"]()[index]
        count = 0
    else:
        trial, site, count = plan()[index]
    unit = "webkit-paint-" + uuid.uuid4().hex + ".service"
    group = Path("/sys/fs/cgroup/system.slice") / unit
    args = ["systemd-run", "--collect", "--quiet", "--wait", "--unit=" + unit, "--uid=" + uid,
            "-p", "RuntimeMaxSec=45s", "-p", "UMask=0077", "-p", "StandardError=null",
            "-E", "XDG_RUNTIME_DIR=/run/user/" + uid, "-E", "WAYLAND_DISPLAY=" + display,
            "-E", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/" + uid + "/bus",
            "-E", "GDK_BACKEND=wayland"]
    if count:
        # WebKitGTK 2.54.3 uses CPU workers to record deferred display lists
        # even with accelerated buffers. Switch to direct GPU workers.
        args.extend(["-E", "WEBKIT_SKIA_ENABLE_DDL=0",
                     "-E", "WEBKIT_SKIA_GPU_PAINTING_THREADS=" + str(count)])
    file = root / (("paired-" if paired else "paint-") + str(index) + ".json")
    args.extend(["-p", "StandardOutput=truncate:" + str(file)])
    url = phase["TRACE_SITES"][site] if paired else phase["SITES"][site]
    if paired and engine == "chrome":
        args.extend(["-E", "WEBKIT_BENCH_CHROME=" + os.environ["WEBKIT_BENCH_CHROME"],
                     "/usr/bin/python3", "-I", str(root / "webkit-parity.py"), url, "chrome", "trace"])
    else:
        args.extend(["/usr/bin/python3", "-I", str(root / "webkit-timeline.py"), url])
    peak = Counter()
    with subprocess.Popen(args) as child:
        while child.poll() is None:
            peak |= workers(group)
            time.sleep(.2)
        if child.returncode:
            raise RuntimeError("capture failed")
    data = json.loads(file.read_text())
    n = data["timing"]
    if paired:
        row = dict(index=index, trial=trial, site=site, engine=engine)
        if n["blocked"] or (n.get("status") or 0) >= 400:
            return dict(row, excluded="blocked")
        if n["hidden"] or not phase["trace_viewport"](n["viewport"]):
            raise ValueError("invalid visibility or viewport")
        return dict(row, **phase["after_paint"](data["events"], n))
    if n["blocked"] or n["hidden"] or n["viewport"] != [1198, 685, 2]:
        raise ValueError("invalid sample")
    fcp, = (a for k, a, _ in data["events"] if k == "FirstContentfulPaint")
    offset = fcp - n["fcp"]
    times = {kind: round(phase["coverage"]([(a-offset, b-offset) for k, a, b in data["events"]
                                          if k == kind], 0, n["load"]), 2)
             for kind in ("Paint", "Layout", "RecalculateStyles", "Composite")}
    return dict(index=index, trial=trial, site=site, requested=count or None, workers=peak,
                load=n["load"], fcp=n["fcp"], times=times,
                phases=phase["summarize_trace"](data["events"], n))


def main(start, end, uid, display, session):
    paired = start.startswith("paired-")
    start = start.removeprefix("paired-")
    start, end = int(start), int(end)
    if not 0 <= start < end <= (50 if paired else 30):
        raise ValueError("batch bounds")
    with (root / ("paired.jsonl" if paired else "painting.jsonl")).open("a+") as journal:
        fcntl.flock(journal, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal.seek(0)
        rows = [json.loads(line) for line in journal]
        if [item["index"] for item in rows] != list(range(start)):
            raise ValueError("journal mismatch")
        denied = {item["site"] for item in rows if item.get("excluded") == "blocked"}
        for i in range(start, end):
            if subprocess.check_output(["loginctl","show-seat","seat0","-p","ActiveSession","--value"],
                                       text=True).strip() != session or subprocess.check_output(
                        ["powerprofilesctl","get"], text=True).strip() != "balanced":
                raise RuntimeError("session or power changed")
            if paired:
                trial, site, engine = phase["trace_plan"]()[i]
                if site in denied:
                    row = dict(index=i, trial=trial, site=site, engine=engine, excluded="blocked")
                else:
                    row = trace(i, uid, display, True)
                    if row.get("excluded"):
                        denied.add(site)
            else:
                row = trace(i, uid, display)
            journal.write(json.dumps(row) + "\n")
            journal.flush()
            os.fsync(journal.fileno())


if __name__ == "__main__":
    main(*sys.argv[1:])
