#!/usr/bin/env python3
"""Log and write budget, measured inside a running instance (structured-logging-standard.md,
"Log and write budget").

Read-only: it reads cgroup io.stat, /proc/diskstats and the journal, sleeps for the window and
reads them again. It changes no setting and restarts nothing, so it is safe on a machine someone
is using. Prints one JSON line (the last line of output) with per-hour rates:

  logBytesPerHour    bytes written to disk by systemd-journald (its cgroup)
  osStateBytesPerHour bytes written by every other cgroup except third-party app scopes and
                      their launch units (app-flatpak-*.scope, app-*.scope, run-*.service)
  thirdPartyBytesPerHour, unattributedBytesPerHour (kernel/filesystem metadata), diskBytesPerHour
  journalLines, journalJsonBytes and the top writers / loggers for the window.

Usage: write-budget-guest.py [--minutes 10] [--budget /tmp/write-budget.json]
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

CGROUP_ROOT = "/sys/fs/cgroup"
DEV_JOURNAL_CONF = "/etc/systemd/journald.conf.d/30-appmage-dev-verbose.conf"
THIRD_PARTY = re.compile(r"/(app-flatpak-[^/]*\.scope|app-[^/]*\.scope|run-[^/]*\.service)(/|$)")


def leaf_writes():
    """wbytes of every deepest cgroup that has io.stat. cgroup v2 io.stat is recursive, so a cgroup
    is summed only when none of its children have io.stat; a subtree without the io controller
    (a user manager's own units) is then counted at its nearest accounted ancestor."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(CGROUP_ROOT):
        if "io.stat" not in filenames:
            continue
        accounted_below = False
        for sub, _dirs, files in os.walk(dirpath):
            if sub != dirpath and "io.stat" in files:
                accounted_below = True
                break
        if accounted_below:
            continue
        total = 0
        try:
            with open(os.path.join(dirpath, "io.stat")) as fh:
                for line in fh:
                    m = re.search(r"\bwbytes=(\d+)", line)
                    if m:
                        total += int(m.group(1))
        except OSError:
            continue
        out[dirpath[len(CGROUP_ROOT):] or "/"] = total
    return out


def process_writes():
    """write_bytes per live process (includes children it has reaped, e.g. an install it ran)."""
    out = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/io") as fh:
                wb = next(int(line.split()[1]) for line in fh if line.startswith("write_bytes"))
            with open(f"/proc/{pid}/cmdline", "rb") as fh:
                cmd = fh.read().replace(b"\0", b" ").decode(errors="replace").strip()[:100]
            if not cmd:
                continue  # a kernel thread (filesystem workers): counted as unattributed
            with open(f"/proc/{pid}/cgroup") as fh:
                cgroup = next((line.split("::", 1)[1].strip() for line in fh if line.startswith("0::")), "/")
            out[pid] = (wb, cmd, cgroup)
        except (OSError, StopIteration, ValueError):
            continue
    return out


def var_device():
    src = subprocess.run(["findmnt", "-n", "-o", "SOURCE", "-T", "/var"], capture_output=True, text=True).stdout.strip()
    src = re.sub(r"\[.*\]$", "", src)
    dev = os.path.basename(os.path.realpath(src)) if src else ""
    # A partition's writes are counted on its parent disk too; report the partition itself.
    return dev


def disk_written(dev):
    with open("/proc/diskstats") as fh:
        for line in fh:
            f = line.split()
            if len(f) > 9 and f[2] == dev:
                return int(f[9]) * 512
    raise SystemExit(f"write-budget: no disk statistics for the /var device {dev!r}")


def journal_cursor():
    r = subprocess.run(["journalctl", "-n", "0", "--show-cursor", "--no-pager", "-q"], capture_output=True, text=True)
    m = re.search(r"cursor: (\S+)", r.stdout)
    return m.group(1) if m else None


def journal_since(cursor):
    args = ["journalctl", "-o", "json", "--no-pager"] + (["--after-cursor", cursor] if cursor else ["--since", "-1min"])
    r = subprocess.run(args, capture_output=True, text=True)
    lines, size, per = 0, 0, {}
    for raw in r.stdout.splitlines():
        try:
            e = json.loads(raw)
        except ValueError:
            continue
        key = f'{e.get("_SYSTEMD_USER_UNIT") or e.get("_SYSTEMD_UNIT") or "-"} | {e.get("SYSLOG_IDENTIFIER") or e.get("_COMM") or "?"}'
        msg = e.get("MESSAGE")
        n = len(msg) if isinstance(msg, str) else len(raw)
        lines += 1
        size += n
        c = per.setdefault(key, [0, 0])
        c[0] += 1
        c[1] += n
    top = sorted(per.items(), key=lambda kv: -kv[1][1])[:12]
    return lines, size, [{"source": k, "lines": v[0], "messageBytes": v[1]} for k, v in top]


def classify(path):
    if path.endswith("/systemd-journald.service"):
        return "log"
    if THIRD_PARTY.search(path):
        return "thirdParty"
    return "os"


def over_budget(result, budget):
    """Why this window fails its budget; empty when it passes."""
    mb = 1024 * 1024
    failures = []
    if result["logBytesPerHour"] > budget["logMBPerHour"] * mb:
        failures.append(f'logs {result["logBytesPerHour"] / mb:.1f} MB/h > {budget["logMBPerHour"]} MB/h')
    if result["osStateBytesPerHour"] > budget["osStateMBPerHour"] * mb:
        failures.append(f'OS app state {result["osStateBytesPerHour"] / mb:.1f} MB/h > {budget["osStateMBPerHour"]} MB/h')
    if result["unattributedBytesPerHour"] > budget["osStateMBPerHour"] * mb:
        failures.append(f'{result["unattributedBytesPerHour"] / mb:.1f} MB/h written by no named writer '
                        f'(limit {budget["osStateMBPerHour"]} MB/h): the app-state figure is incomplete')
    if result["journalLinesPerHour"] > budget["journalLinesPerHour"]:
        failures.append(f'journal {result["journalLinesPerHour"]} lines/h > {budget["journalLinesPerHour"]} lines/h')
    return failures


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=10.0)
    ap.add_argument("--budget", default="")
    args = ap.parse_args()
    dev = var_device()
    before, procs0, disk0, cursor = leaf_writes(), process_writes(), disk_written(dev), journal_cursor()
    t0 = time.monotonic()
    time.sleep(max(1.0, args.minutes * 60))
    after, procs1, disk1 = leaf_writes(), process_writes(), disk_written(dev)
    seconds = time.monotonic() - t0
    lines, msg_bytes, loggers = journal_since(cursor)

    # Two views of the same writes: cgroup io.stat (complete where the io controller is enabled)
    # and per-process write_bytes (works everywhere, misses processes that exited unreaped).
    # Each class takes the larger.
    proc_sums = {"log": 0, "os": 0, "thirdParty": 0}
    proc_deltas = []
    for pid, (wb, cmd, cgroup) in procs1.items():
        d = wb - procs0.get(pid, (0,))[0]  # a process started in the window counts from zero
        if d <= 0:
            continue
        proc_sums[classify(cgroup)] += d
        proc_deltas.append((d, pid, cmd, cgroup))
    proc_deltas.sort(reverse=True)
    sums = {"log": 0, "os": 0, "thirdParty": 0}
    deltas = []
    for path, value in after.items():
        d = value - before.get(path, 0)  # a cgroup born in the window counts from zero
        if d <= 0:
            continue
        sums[classify(path)] += d
        deltas.append((d, path))
    deltas.sort(reverse=True)
    sums = {k: max(v, proc_sums[k]) for k, v in sums.items()}
    disk = disk1 - disk0
    per_hour = 3600.0 / seconds
    result = {
        "seconds": round(seconds, 1),
        "device": dev,
        "logBytesPerHour": int(sums["log"] * per_hour),
        "osStateBytesPerHour": int(sums["os"] * per_hour),
        "thirdPartyBytesPerHour": int(sums["thirdParty"] * per_hour),
        "diskBytesPerHour": int(disk * per_hour),
        "unattributedBytesPerHour": int(max(0, disk - sum(sums.values())) * per_hour),
        "journalLinesPerHour": int(lines * per_hour),
        "journalMessageBytesPerHour": int(msg_bytes * per_hour),
        "topWriters": [{"cgroup": p, "class": classify(p), "bytes": d} for d, p in deltas[:12]],
        "topLoggers": loggers,
        "topProcesses": [{"pid": pid, "bytes": d, "cmd": cmd, "class": classify(cg)} for d, pid, cmd, cg in proc_deltas[:12]],
    }
    failures = []
    if args.budget:
        with open(args.budget) as fh:
            budgets = json.load(fh)
        # Dev images store info-level lines (30-appmage-dev-verbose.conf); release images notice+.
        profile = "dev" if os.path.exists(DEV_JOURNAL_CONF) else "release"
        budget = dict(budgets[profile], profile=profile)
        failures = over_budget(result, budget)
        result["budget"] = budget
    result["failures"] = failures
    result["ok"] = not failures
    print(json.dumps(result))
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
