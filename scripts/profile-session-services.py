#!/usr/bin/env python3
"""
AppMageOS Session Service Performance Profiler and Bisection Tool

Analyzes user-session-server CPU, thread, and I/O consumption, and
automates bisection across registered services to identify idle CPU regressions.
"""

import sys
import os
import time
import subprocess
import re
import argparse

SERVICES_FILE = "/usr/share/appmage/web-runtime/apps/user-session-server/src/session/services.js"
SERVICES_FILE_LOCAL = os.path.join(os.path.dirname(__file__), "../subsystems/web-runtime/apps/user-session-server/src/session/services.js")

CORE_SERVICES = {
    "OSConfigurationService",
    "OSElevationService",
    "OSIdentityService",
    "OSNotificationService",
    "OSPrivilegedActionService",
    "OSProcessService",
    "OSSessionService",
    "KeyringService"
}

KNOWN_DEPENDENCIES = {
    "OSDesktopInitService": {"DesktopAppRegistryService", "DesktopSessionService", "DesktopWindowService"},
    "FileManagerService": {"DesktopWindowService"},
    "AppCenterService": {"DesktopAppRegistryService"},
    "UiControllerService": {"DesktopSessionService"},
    "UnifiedMailService": {"UserAccountService"},
    "UnifiedContactsService": {"UserAccountService"},
    "UnifiedCalendarService": {"UserAccountService"},
    "UnifiedChatService": {"UserAccountService"},
    "WhatsAppBridgeManager": {"UserAccountService"},
    "OSSupernet": {"PlatformCapabilityService", "Root1ClientService"},
    "RemoteSessionService": {"PlatformCapabilityService", "Root1ClientService"},
    "AgentConnectionService": {"PlatformCapabilityService", "Root1ClientService"}
}

def get_services_file():
    if os.path.exists(SERVICES_FILE):
        return SERVICES_FILE
    if os.path.exists(SERVICES_FILE_LOCAL):
        return SERVICES_FILE_LOCAL
    return SERVICES_FILE

def get_all_services(file_path=None):
    target = file_path or get_services_file()
    with open(target, "r", encoding="utf-8") as f:
        content = f.read()
    matches = re.findall(r'(?://\s*)?registry\.registerService\("([^"]+)"', content)
    seen = set()
    res = []
    for m in matches:
        if m not in seen:
            seen.add(m)
            res.append(m)
    return res

def set_active_services(active_set, file_path=None):
    target = file_path or get_services_file()
    with open(target, "r", encoding="utf-8") as f:
        content = f.read()
    all_services = get_all_services(target)
    for s in all_services:
        content = re.sub(rf'(?://\s*)?registry\.registerService\("{s}"', f'registry.registerService("{s}"', content)
        if s not in active_set and s not in CORE_SERVICES:
            content = content.replace(f'registry.registerService("{s}"', f'// registry.registerService("{s}"')
    with open(target, "w", encoding="utf-8") as f:
        f.write(content)

def get_session_server_pid():
    try:
        out = subprocess.check_output(
            ["pgrep", "-u", os.environ.get("APPMAGE_SESSION_USER", "1000"), "-f", "user-session-server.*runtime.sock"],
            stderr=subprocess.DEVNULL
        ).decode().strip().split("\n")
        return out[0] if out and out[0] else None
    except Exception:
        try:
            out = subprocess.check_output(
                ["pgrep", "-f", "user-session-server.*runtime.sock"],
                stderr=subprocess.DEVNULL
            ).decode().strip().split("\n")
            return out[0] if out and out[0] else None
        except Exception:
            return None

def sample_process_metrics(pid, duration=5.0):
    if not pid:
        return {"ok": False, "error": "PID not found"}
    
    stat_path = f"/proc/{pid}/stat"
    io_path = f"/proc/{pid}/io"
    if not os.path.exists(stat_path):
        return {"ok": False, "error": f"Process {pid} not found"}

    def read_stat():
        if not os.path.exists(stat_path):
            return None, None
        try:
            with open(stat_path, "r", encoding="utf-8") as f:
                fields = f.read().split()
                utime = int(fields[13])
                stime = int(fields[14])
                rss_pages = int(fields[23])
                return utime + stime, rss_pages
        except Exception:
            return None, None

    def read_io():
        if not os.path.exists(io_path):
            return 0, 0, 0, 0
        try:
            with open(io_path, "r", encoding="utf-8") as f:
                d = {}
                for line in f:
                    parts = line.strip().split(": ")
                    if len(parts) == 2:
                        d[parts[0]] = int(parts[1])
                return d.get("rchar", 0), d.get("wchar", 0), d.get("syscr", 0), d.get("syscw", 0)
        except Exception:
            return 0, 0, 0, 0

    t0 = time.time()
    ticks0, rss0 = read_stat()
    if ticks0 is None:
        return {"ok": False, "error": "Process died before sampling started"}
    rchar0, wchar0, syscr0, syscw0 = read_io()

    time.sleep(duration)

    t1 = time.time()
    ticks1, rss1 = read_stat()
    if ticks1 is None:
        return {"ok": False, "error": "Process died during sampling"}
    rchar1, wchar1, syscr1, syscw1 = read_io()

    ticks_per_sec = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
    elapsed = t1 - t0
    cpu_percent = ((ticks1 - ticks0) / ticks_per_sec) / elapsed * 100.0
    page_size = os.sysconf("SC_PAGE_SIZE")
    rss_mb = (rss1 * page_size) / (1024 * 1024)

    # Threads
    threads = []
    task_dir = f"/proc/{pid}/task"
    if os.path.exists(task_dir):
        try:
            for tid in os.listdir(task_dir):
                try:
                    with open(f"{task_dir}/{tid}/comm", "r", encoding="utf-8") as f:
                        comm = f.read().strip()
                    threads.append({"tid": tid, "comm": comm})
                except Exception:
                    pass
        except Exception:
            pass

    return {
        "ok": True,
        "pid": pid,
        "duration_sec": elapsed,
        "cpu_percent": round(cpu_percent, 2),
        "rss_mb": round(rss_mb, 1),
        "read_bytes_per_sec": round((rchar1 - rchar0) / elapsed, 0),
        "write_bytes_per_sec": round((wchar1 - wchar0) / elapsed, 0),
        "syscr_per_sec": round((syscr1 - syscr0) / elapsed, 1),
        "syscw_per_sec": round((syscw1 - syscw0) / elapsed, 1),
        "thread_count": len(threads),
        "threads": threads
    }

def restart_and_sample(duration=5.0):
    try:
        out = subprocess.check_output(
            ["systemctl", "list-units", "--type=service", "--state=active", "--no-legend", "--plain", "user-session-server@*.service"],
            text=True
        ).strip().split()
        unit = out[0] if out else "user-session-server@953"
        subprocess.run(["systemctl", "restart", unit], check=True)
    except Exception:
        subprocess.run(["systemctl", "--user", "restart", "user-session-server"], check=False)
    
    time.sleep(2.5)
    pid = get_session_server_pid()
    if not pid:
        return {"ok": False, "error": "user-session-server did not start"}
    return sample_process_metrics(pid, duration=duration)

def cmd_measure(args):
    pid = get_session_server_pid()
    metrics = sample_process_metrics(pid, duration=args.duration)
    if not metrics.get("ok"):
        print(f"Error: {metrics.get('error')}")
        return 1
    print(f"=== user-session-server Performance (PID {metrics['pid']}) ===")
    print(f"CPU Utilization: {metrics['cpu_percent']}% over {metrics['duration_sec']:.1f}s")
    print(f"Resident Memory: {metrics['rss_mb']} MB")
    print(f"I/O Read Rate:   {metrics['read_bytes_per_sec']/1024:.1f} KB/s ({metrics['syscr_per_sec']} reads/s)")
    print(f"I/O Write Rate:  {metrics['write_bytes_per_sec']/1024:.1f} KB/s ({metrics['syscw_per_sec']} writes/s)")
    print(f"Thread Count:    {metrics['thread_count']}")
    return 0

def cmd_reset(args):
    all_services = get_all_services()
    set_active_services(set(all_services))
    print(f"Restored all {len(all_services)} services to active.")
    metrics = restart_and_sample(duration=args.duration)
    print(f"Restarted user-session-server: PID {metrics.get('pid')} -> {metrics.get('cpu_percent')}% CPU")

def cmd_isolate(args):
    target_services = set(args.services)
    set_active_services(target_services)
    print(f"Active services: {CORE_SERVICES | target_services}")
    metrics = restart_and_sample(duration=args.duration)
    print(f"Isolated run: PID {metrics.get('pid')} -> {metrics.get('cpu_percent')}% CPU (Memory: {metrics.get('rss_mb')} MB)")

def cmd_bisect(args):
    all_services = get_all_services()
    plugins = [s for s in all_services if s not in CORE_SERVICES]
    print(f"Bisecting {len(plugins)} plugin services against core baseline...")

    try:
        # 1. Baseline Core
        set_active_services(set())
        core_metrics = restart_and_sample(duration=3.0)
        print(f"1. Core baseline: {core_metrics.get('cpu_percent', 0.0)}% CPU")

        # 2. Test each service with its known dependencies
        results = {}
        for p in plugins:
            active = {p}
            if p in KNOWN_DEPENDENCIES:
                active.update(KNOWN_DEPENDENCIES[p])

            set_active_services(active)
            m = restart_and_sample(duration=3.5)
            if not m.get("ok"):
                print(f"  - {p:30s} -> [SERVICE ERROR: {m.get('error')}]")
                results[p] = None
                continue

            cpu = m.get("cpu_percent", 0.0)
            results[p] = cpu
            flag = "⚠️ HIGH" if cpu > 3.0 else "✓ OK"
            print(f"  - {p:30s} -> {cpu:5.2f}% CPU  [{flag}]")
    finally:
        # Always restore all services on completion or error
        set_active_services(set(all_services))
        restart_and_sample(duration=2.0)

    print("\n=== Bisection Complete ===")
    culprits = [p for p, cpu in results.items() if cpu is not None and cpu > 3.0]
    if culprits:
        print(f"Culprit service(s) identified (>3% idle CPU): {culprits}")
    else:
        print("All individual services passed idle baseline.")

def main():
    parser = argparse.ArgumentParser(description="AppMageOS Session Service Performance Profiler")
    subparsers = parser.add_subparsers(dest="command")

    p_measure = subparsers.add_parser("measure", help="Measure live CPU and I/O metrics")
    p_measure.add_argument("--duration", "-d", type=float, default=5.0, help="Sampling duration in seconds")

    p_reset = subparsers.add_parser("reset", help="Restore all services and restart server")
    p_reset.add_argument("--duration", "-d", type=float, default=3.0)

    p_isolate = subparsers.add_parser("isolate", help="Enable only specific services (+ core)")
    p_isolate.add_argument("services", nargs="+", help="Service names to enable")
    p_isolate.add_argument("--duration", "-d", type=float, default=5.0)

    p_bisect = subparsers.add_parser("bisect", help="Automated bisection across all plugin services")
    p_bisect.add_argument("--duration", "-d", type=float, default=3.5)

    args = parser.parse_args()
    if not args.command:
        args.command = "measure"
        args.duration = 5.0

    if args.command == "measure":
        return cmd_measure(args)
    elif args.command == "reset":
        return cmd_reset(args)
    elif args.command == "isolate":
        return cmd_isolate(args)
    elif args.command == "bisect":
        return cmd_bisect(args)

if __name__ == "__main__":
    sys.exit(main() or 0)
