#!/usr/bin/env python3
"""Does a session server collect system bus connections or open files? Read-only, run as root on the instance.

One connection left open per call used up an account's bus allowance in 17 hours (a test laptop, 2026-12-17) and the bus then
cut off the compositor. That only shows after hours of use, so this looks at the totals now and at the growth over a
window. Prints one JSON line. Host side: `just session-leaks --instance <name>` (scripts/just/session-leaks.sh)."""
import argparse
import json
import os
import re
import subprocess
import time

# A session server keeps one shared connection plus one for each service that watches signals (about five).
LIMITS = {"busConnections": 20, "busGrowthPerHour": 4, "openFiles": 2048, "openFilesGrowthPerHour": 60, "accountBusFilesLeftPercent": 50, "compositorCpuPercent": 90}


def read(path):
    try:
        with open(path) as handle:
            return handle.read()
    except OSError:
        return ""


def plain(value):
    return value.get("data") if isinstance(value, dict) and "data" in value else value


def parse_stats(reply):
    """dbus-broker's GetStats reply -> (connections per pid, {uid: (files left, files allowed)})."""
    stats = {key: plain(value) for key, value in json.loads(reply)["data"][0].items()}
    per_pid, accounts = {}, {}
    for key, value in stats.items():
        if key.endswith("PeerAccounting"):
            for _name, credentials, _usage in value:
                pid = plain(credentials.get("ProcessID"))
                per_pid[pid] = per_pid.get(pid, 0) + 1
        elif key.endswith("UserAccounting"):
            for uid, quota, _users in value:
                for name, left, allowed in quota:
                    if name == "Fds":
                        accounts[uid] = (left, allowed)
    return per_pid, accounts


def bus():
    run = subprocess.run(["busctl", "--system", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus",
                          "org.freedesktop.DBus.Debug.Stats", "GetStats"], capture_output=True, text=True, timeout=30)
    if run.returncode:
        raise SystemExit("the system bus gave no statistics (run as root, dbus-broker): " + run.stderr.strip())
    return parse_stats(run.stdout)


def cpu_ticks(pid):
    stat = read(f"/proc/{pid}/stat")
    fields = stat[stat.rindex(")") + 2:].split() if stat else []
    return int(fields[11]) + int(fields[12]) if fields else 0


def processes():
    """The session servers (main process of user-session-server@<uid>.service) and the compositors."""
    servers, compositors = [], []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        if read(f"/proc/{pid}/comm").strip() == "wayfire":
            compositors.append(int(pid))
        unit = re.search(r"user-session-server@(\d+)\.service$", read(f"/proc/{pid}/cgroup").strip())
        if unit and subprocess.run(["systemctl", "show", "-P", "MainPID", f"user-session-server@{unit[1]}.service"],
                                   capture_output=True, text=True).stdout.strip() == pid:
            servers.append((int(pid), int(unit[1])))
    return servers, compositors


def sample(servers, compositors):
    per_pid, accounts = bus()
    return {
        "at": time.monotonic(),
        "servers": {pid: {"busConnections": per_pid.get(pid, 0), "openFiles": len(os.listdir(f"/proc/{pid}/fd")),
                          "filesLeft": accounts.get(uid)} for pid, uid in servers if os.path.isdir(f"/proc/{pid}/fd")},
        "compositors": {pid: cpu_ticks(pid) for pid in compositors},
    }


def verdict(result, limits=LIMITS):
    """Why this fails; empty when it passes. A short window is not scaled up into a growth failure by one connection."""
    out = []
    for server in result["servers"]:
        who = f"session server of uid {server['uid']}"
        if server["busConnections"] > limits["busConnections"]:
            out.append(f"{who}: {server['busConnections']} system bus connections > {limits['busConnections']}")
        if server["busGrowth"] > 1 and server["busGrowth"] / result["hours"] > limits["busGrowthPerHour"]:
            out.append(f"{who}: system bus connections grew by {server['busGrowth']} in {result['hours'] * 60:.0f} min")
        if server["openFiles"] > limits["openFiles"]:
            out.append(f"{who}: {server['openFiles']} open files > {limits['openFiles']}")
        if server["openFilesGrowth"] > 10 and server["openFilesGrowth"] / result["hours"] > limits["openFilesGrowthPerHour"]:
            out.append(f"{who}: open files grew by {server['openFilesGrowth']} in {result['hours'] * 60:.0f} min")
        if server["filesLeftPercent"] is not None and server["filesLeftPercent"] < limits["accountBusFilesLeftPercent"]:
            out.append(f"uid {server['uid']}: {server['filesLeftPercent']}% of its system bus allowance is left")
    for compositor in result["compositors"]:
        if compositor["cpuPercent"] > limits["compositorCpuPercent"]:
            out.append(f"compositor {compositor['pid']} used {compositor['cpuPercent']}% of a core for the whole window (it may have lost the system bus)")
    return out


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--minutes", type=float, default=30)
    minutes = args.parse_args().minutes
    servers, compositors = processes()
    if not servers:
        raise SystemExit("no session server is running")
    first = sample(servers, compositors)
    time.sleep(minutes * 60)
    last = sample(servers, compositors)
    seconds, hertz = last["at"] - first["at"], os.sysconf("SC_CLK_TCK")
    result = {"hours": seconds / 3600, "servers": [], "compositors": [
        {"pid": pid, "cpuPercent": round(100 * (last["compositors"][pid] - first["compositors"][pid]) / hertz / seconds, 1)} for pid in compositors]}
    for pid, uid in servers:
        if pid not in first["servers"] or pid not in last["servers"]:
            raise SystemExit(f"the session server of uid {uid} restarted during the window; run this again")
        a, b = first["servers"][pid], last["servers"][pid]
        up = subprocess.run(["ps", "-o", "etimes=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        left = b["filesLeft"]
        result["servers"].append({"uid": uid, "pid": pid, "upHours": round(int(up or 0) / 3600, 2),
                                  "busConnections": b["busConnections"], "busGrowth": b["busConnections"] - a["busConnections"],
                                  "openFiles": b["openFiles"], "openFilesGrowth": b["openFiles"] - a["openFiles"],
                                  "filesLeftPercent": round(100 * left[0] / left[1]) if left else None})
    result["failures"] = verdict(result)
    result["ok"] = not result["failures"]
    print(json.dumps(result))


if __name__ == "__main__":
    main()
