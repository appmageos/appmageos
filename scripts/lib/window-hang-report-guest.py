#!/usr/bin/env python3
"""TASK-688 guest side of `just window-hang-report`: per-thread state of the desktop shell's web
processes, sampled twice, plus the shell's own watchdog record. Read-only: it never signals,
stops or restarts anything.

Usage (as root in the guest): window-hang-report-guest.py --uid <uid> [--app <id>] [--secs N] [--ping] [--stack]
"""
import argparse
import json
import os
import subprocess
import time


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return ""


def parse_stat(text):
    try:
        rest = text[text.rindex(")") + 2:].split()
        return rest[0], int(rest[1]), int(rest[11]) + int(rest[12])
    except (ValueError, IndexError):
        return None


def sample(pid):
    stat = parse_stat(read(f"/proc/{pid}/stat"))
    if not stat:
        return None
    threads = {}
    for tid in sorted(os.listdir(f"/proc/{pid}/task"), key=int) if os.path.isdir(f"/proc/{pid}/task") else []:
        t = parse_stat(read(f"/proc/{pid}/task/{tid}/stat"))
        if t:
            threads[int(tid)] = {
                "name": read(f"/proc/{pid}/task/{tid}/comm"),
                "state": t[0],
                "wchan": read(f"/proc/{pid}/task/{tid}/wchan"),
                "ticks": t[2],
            }
    rss = next((l.split()[1] for l in read(f"/proc/{pid}/status").splitlines() if l.startswith("VmRSS:")), "0")
    return {
        "state": stat[0],
        "ppid": stat[1],
        "ticks": stat[2],
        "wchan": read(f"/proc/{pid}/wchan"),
        "syscall": (read(f"/proc/{pid}/syscall").split() or ["?"])[0],
        "rssKb": int(rss),
        "threads": threads,
    }


def uid_of(pid):
    for line in read(f"/proc/{pid}/status").splitlines():
        if line.startswith("Uid:"):
            return int(line.split()[1])
    return -1


def shells(uid):
    out = []
    for name in os.listdir("/proc"):
        if name.isdigit() and read(f"/proc/{name}/comm") == "shell" and uid_of(name) == uid:
            out.append(int(name))
    return sorted(out)


def web_children(shell_pids):
    out = []
    for name in os.listdir("/proc"):
        if not name.isdigit() or not read(f"/proc/{name}/comm").startswith("WebKitWebProces"):
            continue
        st = parse_stat(read(f"/proc/{name}/stat"))
        if st and st[1] in shell_pids:
            out.append(int(name))
    return sorted(out)


def stuck_reason(before, after, pid):
    if after["state"] in ("T", "t"):
        return "stopped"
    main_b = before["threads"].get(pid, {}).get("ticks", before["ticks"])
    main_a = after["threads"].get(pid, {}).get("ticks", after["ticks"])
    if main_a == main_b and "futex" in after["wchan"] and "futex" in before["wchan"]:
        return "main thread waits on a lock (futex) and uses no CPU"
    if after["state"] == "D" and before["state"] == "D":
        return "main thread in uninterruptible wait"
    if after["state"] == "R" and before["state"] == "R" and main_a > main_b + 80:
        return "main thread busy (script or layout loop)"
    return None


def ping_surfaces(uid):
    probe = "/tmp/.window-hang-ping.js"
    with open(probe, "w", encoding="utf-8") as f:
        f.write("return { title: document.title, focus: document.hasFocus(), visibility: document.visibilityState };")
    try:
        raw = subprocess.run(["os-cfg", "ui", "surfaces", "--uid", str(uid)], capture_output=True, text=True, timeout=20).stdout
        data = json.loads(raw)
    except Exception as error:  # noqa: BLE001 -- a report, not a gate
        return {"error": str(error)}
    surfaces = data.get("surfaces", data) if isinstance(data, dict) else data
    result = {}
    for s in surfaces if isinstance(surfaces, list) else []:
        name = s.get("surface")
        if not name or name in result:
            continue
        started = time.time()
        try:
            r = subprocess.run(["os-cfg", "ui", "eval", probe, "--surface", name, "--uid", str(uid)], capture_output=True, text=True, timeout=12)
            text = (r.stdout or r.stderr).strip().splitlines()
            answer = text[-1] if text else ""
            result[name] = {"answers": r.returncode == 0 and "timed out" not in answer, "ms": int((time.time() - started) * 1000), "reply": answer[:200]}
        except subprocess.TimeoutExpired:
            result[name] = {"answers": False, "ms": int((time.time() - started) * 1000), "reply": "no answer in 12 s"}
    os.unlink(probe)
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--uid", type=int, required=True)
    ap.add_argument("--app", default="")
    ap.add_argument("--secs", type=float, default=3.0)
    ap.add_argument("--ping", action="store_true")
    ap.add_argument("--stack", action="store_true", help="eu-stack of each stuck web process (dev image; attaches briefly, never kills)")
    args = ap.parse_args()

    shell_pids = shells(args.uid)
    watch = {}
    for pid in shell_pids:
        doc = read(f"/run/user/{args.uid}/appmage/window-responsiveness-{pid}.json")
        if doc:
            try:
                watch[pid] = json.loads(doc)
            except ValueError:
                watch[pid] = {"unreadable": True}
    pids = web_children(shell_pids)
    before = {p: sample(p) for p in pids}
    time.sleep(args.secs)
    after = {p: sample(p) for p in pids}

    procs = []
    for p in pids:
        b, a = before.get(p), after.get(p)
        if not b or not a:
            continue
        reason = stuck_reason(b, a, p)
        procs.append({
            "pid": p,
            "shellPid": a["ppid"],
            "stuck": bool(reason),
            "reason": reason,
            "state": a["state"],
            "wchan": a["wchan"],
            "syscall": a["syscall"],
            "cpuTicks": a["ticks"] - b["ticks"],
            "rssKb": a["rssKb"],
            "threads": [
                {"tid": tid, **{k: t[k] for k in ("name", "state", "wchan")}, "cpuTicks": t["ticks"] - b["threads"].get(tid, t)["ticks"]}
                for tid, t in a["threads"].items()
            ],
        })
    windows = []
    for pid, doc in watch.items():
        for w in doc.get("windows", []) if isinstance(doc, dict) else []:
            if not args.app or args.app.lower() in (w.get("appId", "") + " " + w.get("window", "")).lower():
                windows.append({**w, "shellPid": pid})
    report = {
        "uid": args.uid,
        "sampledSeconds": args.secs,
        "shellPids": shell_pids,
        "watched": windows,
        "notResponsive": [w for w in windows if w.get("phase") != "Responsive"],
        "lastDiagnosis": {pid: doc.get("lastDiagnosis") for pid, doc in watch.items() if isinstance(doc, dict) and doc.get("lastDiagnosis")},
        "stuckWebProcesses": [p["pid"] for p in procs if p["stuck"]],
        "webProcesses": procs,
    }
    if args.ping:
        report["surfaces"] = ping_surfaces(args.uid)
    if args.stack:
        stacks = {}
        for pid in report["stuckWebProcesses"]:
            try:
                r = subprocess.run(["eu-stack", "-p", str(pid), "-s"], capture_output=True, text=True, timeout=60)
                stacks[pid] = (r.stdout or r.stderr)[-20000:]
            except FileNotFoundError:
                stacks[pid] = "eu-stack is not installed (dev profile adds elfutils from the next image build)"
            except subprocess.TimeoutExpired:
                stacks[pid] = "eu-stack timed out"
        report["stacks"] = stacks
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
