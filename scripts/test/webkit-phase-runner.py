"""Guest controller for a bounded, interleaved WebKitGTK comparison."""
import fcntl
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import uuid

root = Path(__file__).resolve().parent
phase = runpy.run_path(str(root / "webkit-phases.py"))
libs = {"webkit": "libwebkitgtk-6.0.so.4.19.6", "jsc": "libjavascriptcoregtk-6.0.so.1.8.10"}


def mappings(unit, folder):
    expected = {}
    for key, name in libs.items():
        stat = (folder / name).stat()
        expected[key] = (stat.st_dev, stat.st_ino)
    group = Path("/sys/fs/cgroup/system.slice") / unit
    rows = {}
    for pid in (group / "cgroup.procs").read_text().split():
        proc = Path("/proc") / pid
        try:
            name = (proc / "exe").readlink().name
            kind = {"WebKitWebProcess": "web", "WebKitNetworkProcess": "network"}.get(name)
            if name.startswith("python"):
                kind = "parent"
            if not kind:
                continue
            row = {}
            for line in (proc / "maps").read_text().splitlines():
                parts = line.split(maxsplit=5)
                if len(parts) != 6:
                    continue
                for key, library in libs.items():
                    if parts[5].endswith("/" + library):
                        device = os.makedev(*(int(n, 16) for n in parts[3].split(":")))
                        value = (device, int(parts[4]))
                        if value != expected[key]:
                            raise ValueError("wrong mapped library")
                        row[key] = value
            rows[kind] = row
            if row != expected:
                raise ValueError(f"incomplete {kind} mapping")
        except FileNotFoundError:
            continue
    phase["check_mappings"](rows, expected)
    return expected


def run(index, portal, uid, display):
    trial, site, variant = phase["plan"]()[index]
    url = phase["target_url"](site, portal)
    unit = f"webkit-phases-{uuid.uuid4().hex}.service"
    folder = Path("/usr/lib") if variant == "1.5" else root / variant / "usr/lib"
    args = ["systemd-run", "--quiet", "--collect", "--wait", "--pipe", "--unit=" + unit,
            "--uid=" + uid, "-p", "RuntimeMaxSec=65s", "-p", "UMask=0077",
            "-E", "XDG_RUNTIME_DIR=/run/user/" + uid, "-E", "WAYLAND_DISPLAY=" + display,
            "-E", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/" + uid + "/bus",
            "-E", "GDK_BACKEND=wayland", "-E", "PYTHONDONTWRITEBYTECODE=1"]
    if variant != "1.5":
        for name in [*libs.values(), "webkitgtk-6.0"]:
            args.extend(["-p", f"BindReadOnlyPaths={folder / name}:/usr/lib/{name}"])
    args.extend(["/usr/bin/python3", "-I", str(root / "webkit-phases.py"), url])
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
        try:
            line = child.stdout.readline()
            if not line:
                raise RuntimeError("no measurement")
            sample = json.loads(line)
            verified = mappings(unit, folder)
        finally:
            child.stdin.close()
        if child.wait() != 0:
            raise RuntimeError("probe failed")
    return dict(index=index, trial=trial, site=site, variant=variant, mapping=verified, **sample)


def main(start, end, portal, uid, display, session):
    start, end = int(start), int(end)
    if not 0 <= start < end <= 75 or end - start > 15:
        raise ValueError("batch bounds")
    with (root / "visits.jsonl").open("a+") as journal:
        fcntl.flock(journal, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal.seek(0)
        previous = [json.loads(line) for line in journal]
        if [row["index"] for row in previous] != list(range(start)):
            raise ValueError("journal mismatch")
        for index in range(start, end):
            for cmd, expected in [(["powerprofilesctl", "get"], "balanced"),
                                  (["loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value"], session)]:
                if subprocess.check_output(cmd, text=True).strip() != expected:
                    raise RuntimeError("session or power changed")
            row = run(index, portal, uid, display)
            journal.write(json.dumps(row) + "\n")
            journal.flush()
            os.fsync(journal.fileno())
            sys.stdout.write(json.dumps([index, row["site"], row["variant"], row["error"],
                                         row.get("viewport"), row.get("intervals")]) + "\n")
            sys.stdout.flush()
            if row["error"] or row["viewport"] != [1198, 685, 2]:
                raise RuntimeError("invalid sample")


if __name__ == "__main__":
    main(*sys.argv[1:])
