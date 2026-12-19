#!/usr/bin/env python3
"""mesh-bench-agent.py -- the guest-side half of `just mesh-bench`.

Copied to /tmp on each instance by scripts/just/mesh-bench.sh and removed
after the run. Standard library only: the AppMageOS image ships python3 but
not iperf3, so this replaces iperf3 (TCP throughput) and a UDP echo (RTT on
paths where ICMP is not usable, e.g. SLIRP underlays). Every subcommand
writes exactly one JSON object to stdout.

  server  --bind IP --port P --deadline S [--daemonize]
          TCP sink (counts bytes per connection, replies with the count when
          the client half-closes) plus a UDP echo on the same port. Exits by
          itself after S seconds. --daemonize double-forks and prints the pid.
  tcp     --host IP --port P --seconds D --streams N
          Sends for D seconds over N parallel streams; reports the receiver's
          byte count and Mbit/s.
  udprtt  --host IP --port P --count C --interval I
          UDP echo RTT samples; reports p50/p95/p99 and loss.
  ping    --host IP --count C --interval I
          ICMP ping through the system ping binary; reports p50/p95/p99.
  stop    --pid PID
          Stops a server this tool started (checks the cmdline first).
  proc    --name NAME [--seconds S]
          CPU (percent of one core over S seconds) and RSS of the processes
          named NAME (the mesh daemon under test).
  force-relay-on / force-relay-off  --daemon CLI --force-env VAR
          The baseline VPN's forced relay (PF5/PF6): a runtime drop-in in /run
          (gone at reboot) setting VAR=true for CLI.service, then a
          daemon-reload and a restart. Off removes it and restarts (only when
          it was there).
  baseline-status --daemon CLI
          `CLI status --json` with its address fields named meshIp, the shape
          the bench reads for both meshes.
  meshd-status
          appmage-meshd's status and peers (its root-only status socket) in the
          same shape as baseline-status (--backend appmage).
  force-relay-state --daemon CLI --force-env VAR
          Whether CLI.service is active, has the drop-in, and whether the
          running daemon's environment holds VAR=true.

The baseline VPN's command and its force-relay variable are never written in
this repo: the host reads them from .runtime/mesh-bench/baseline.env.
"""
import argparse
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

CHUNK = 256 * 1024


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def percentile(samples, p):
    if not samples:
        return None
    s = sorted(samples)
    k = max(0, min(len(s) - 1, int(round(p / 100.0 * (len(s) - 1)))))
    return round(s[k], 3)


def summarize(rtts_ms, sent):
    return {
        "sent": sent,
        "received": len(rtts_ms),
        "lossPct": round(100.0 * (sent - len(rtts_ms)) / sent, 2) if sent else None,
        "minMs": round(min(rtts_ms), 3) if rtts_ms else None,
        "p50Ms": percentile(rtts_ms, 50),
        "p95Ms": percentile(rtts_ms, 95),
        "p99Ms": percentile(rtts_ms, 99),
        "maxMs": round(max(rtts_ms), 3) if rtts_ms else None,
    }


# ---------------------------------------------------------------- server
def serve_tcp_conn(conn):
    total = 0
    try:
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
        while True:
            data = conn.recv(CHUNK)
            if not data:
                break
            total += len(data)
        conn.sendall(struct.pack("!Q", total))
    except OSError:
        pass
    finally:
        conn.close()


def run_server(args):
    if args.daemonize:
        first = os.fork()
        if first > 0:
            # The intermediate child prints the server's pid; wait for it so
            # the caller sees that line before this process exits.
            os.waitpid(first, 0)
            os._exit(0)
        os.setsid()
        pid = os.fork()
        if pid > 0:
            emit({"ok": True, "pid": pid})
            os._exit(0)
        devnull = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(devnull, fd)
    deadline = time.monotonic() + args.deadline
    tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    tcp.bind((args.bind, args.port))
    tcp.listen(16)
    tcp.settimeout(0.5)
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    udp.bind((args.bind, args.port))
    udp.settimeout(0.5)

    def udp_loop():
        while time.monotonic() < deadline:
            try:
                data, peer = udp.recvfrom(2048)
                udp.sendto(data, peer)
            except socket.timeout:
                continue
            except OSError:
                return

    threading.Thread(target=udp_loop, daemon=True).start()
    while time.monotonic() < deadline:
        try:
            conn, _ = tcp.accept()
        except socket.timeout:
            continue
        threading.Thread(target=serve_tcp_conn, args=(conn,), daemon=True).start()
    if not args.daemonize:
        emit({"ok": True, "stopped": "deadline"})


# ---------------------------------------------------------------- clients
def run_tcp(args):
    results = [None] * args.streams
    payload = os.urandom(CHUNK)

    errors = []

    def one(i):
        try:
            one_stream(i)
        except OSError as exc:
            errors.append(f"stream {i}: {type(exc).__name__}: {exc}")

    def one_stream(i):
        s = socket.create_connection((args.host, args.port), timeout=10)
        # Slow paths (SLIRP, relays) drain the socket buffer long after the
        # send window; the receiver's count over the full time is the result.
        s.settimeout(args.seconds * 3 + 60)
        start = time.monotonic()
        end = start + args.seconds
        while time.monotonic() < end:
            s.sendall(payload)
        s.shutdown(socket.SHUT_WR)
        ack = b""
        while len(ack) < 8:
            part = s.recv(8 - len(ack))
            if not part:
                break
            ack += part
        elapsed = time.monotonic() - start
        s.close()
        received = struct.unpack("!Q", ack)[0] if len(ack) == 8 else 0
        results[i] = (received, elapsed)

    threads = [threading.Thread(target=one, args=(i,)) for i in range(args.streams)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if errors or any(r is None for r in results):
        emit({"ok": False, "error": "; ".join(errors)})
        return 1
    total = sum(r[0] for r in results)
    elapsed = max(r[1] for r in results)
    emit({
        "ok": True,
        "streams": args.streams,
        "seconds": round(elapsed, 3),
        "bytes": total,
        "mbps": round(total * 8 / elapsed / 1e6, 1),
    })
    return 0


def run_udprtt(args):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(1.0)
    rtts = []
    for seq in range(args.count):
        sent_at = time.monotonic()
        s.sendto(struct.pack("!Id", seq, sent_at), (args.host, args.port))
        while True:
            try:
                data, _ = s.recvfrom(2048)
            except socket.timeout:
                break
            if len(data) >= 12 and struct.unpack("!I", data[:4])[0] == seq:
                rtts.append((time.monotonic() - sent_at) * 1000.0)
                break
        time.sleep(args.interval)
    out = summarize(rtts, args.count)
    out["ok"] = True
    emit(out)
    return 0


def run_ping(args):
    cmd = ["ping", "-n", "-c", str(args.count), "-i", str(args.interval), "-W", "2", args.host]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=args.count * (args.interval + 2) + 30)
    rtts = [float(m) for m in re.findall(r"time=([0-9.]+) ms", proc.stdout)]
    out = summarize(rtts, args.count)
    out["ok"] = proc.returncode in (0, 1)
    emit(out)
    return 0


def run_stop(args):
    try:
        with open(f"/proc/{args.pid}/cmdline", "rb") as f:
            cmdline = f.read().decode(errors="replace")
    except OSError:
        emit({"ok": True, "stopped": False, "reason": "not running"})
        return 0
    if "mesh-bench-agent.py" not in cmdline or "server" not in cmdline:
        emit({"ok": False, "error": "pid is not a mesh-bench server"})
        return 1
    os.kill(args.pid, signal.SIGTERM)
    emit({"ok": True, "stopped": True})
    return 0


def proc_sample(name):
    ticks, rss_kb, pids = 0, 0, []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/comm") as f:
                if f.read().strip() != name:
                    continue
            with open(f"/proc/{entry}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            ticks += int(fields[11]) + int(fields[12])
            with open(f"/proc/{entry}/status") as f:
                m = re.search(r"VmRSS:\s+(\d+)", f.read())
            rss_kb += int(m.group(1)) if m else 0
            pids.append(int(entry))
        except OSError:
            continue
    return ticks, rss_kb, pids


def run_proc(args):
    hz = os.sysconf("SC_CLK_TCK")
    t0, _, pids = proc_sample(args.name)
    start = time.monotonic()
    time.sleep(args.seconds)
    t1, rss_kb, pids1 = proc_sample(args.name)
    elapsed = time.monotonic() - start
    emit({
        "ok": bool(pids1),
        "name": args.name,
        "pids": pids1,
        "seconds": round(elapsed, 2),
        "cpuPct": round(100.0 * (t1 - t0) / hz / elapsed, 3) if pids1 else None,
        "rssMb": round(rss_kb / 1024.0, 1) if pids1 else None,
    })
    return 0


FORCE_RELAY_DROPIN = "zz-mesh-bench-force-relay.conf"


def run_argv(argv):
    p = subprocess.run(argv, capture_output=True, text=True, timeout=120)
    return p.returncode, (p.stdout + p.stderr).strip()


def force_relay(on, daemon, force_env, dropin_dir=None, run=run_argv):
    unit = f"{daemon}.service"
    dropin_dir = dropin_dir or f"/run/systemd/system/{unit}.d"
    path = os.path.join(str(dropin_dir), FORCE_RELAY_DROPIN)
    if on:
        os.makedirs(str(dropin_dir), exist_ok=True)
        with open(path, "w") as f:
            f.write(f"[Service]\nEnvironment={force_env}=true\n")
        changed = True
    else:
        changed = os.path.exists(path)
        if changed:
            os.remove(path)
    if changed:
        for argv in (["systemctl", "daemon-reload"], ["systemctl", "restart", unit]):
            rc, out = run(argv)
            if rc != 0:
                return {"ok": False, "forceRelay": on, "changed": changed, "error": f"{' '.join(argv)}: {out[:300]}"}
    return {"ok": True, "forceRelay": on, "changed": changed}


def force_relay_state(daemon, force_env, run=run_argv, environ_path=lambda pid: f"/proc/{pid}/environ"):
    rc, out = run(["systemctl", "show", f"{daemon}.service", "-p", "ActiveState", "-p", "MainPID", "-p", "DropInPaths"])
    if rc != 0:
        return {"ok": False, "error": out[:300]}
    props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    pid = int(props.get("MainPID", "0") or 0)
    env_forced = False
    if pid:
        try:
            with open(environ_path(pid), "rb") as f:
                env_forced = f"{force_env}=true".encode() in f.read().split(b"\0")
        except OSError:
            pass
    return {"ok": True, "active": props.get("ActiveState") == "active", "dropIn": FORCE_RELAY_DROPIN in props.get("DropInPaths", ""),
            "envForceRelay": env_forced, "pid": pid}


MESHD_STATUS_SOCK = "/run/appmage/mesh/status.sock"
# WireGuard rekeys every 2 minutes on a live session: no handshake for 3 is idle.
MESHD_IDLE_MS = 180_000


def meshd_query(op, path=MESHD_STATUS_SOCK):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(5)
    s.connect(path)
    with s:
        s.sendall((json.dumps({"op": op}) + "\n").encode())
        return json.loads(s.makefile().readline())


def meshd_status(query=meshd_query, now_ms=lambda: int(time.time() * 1000)):
    status, peers = query("status"), query("peers")
    v4 = lambda addrs: next((a for a in addrs or [] if ":" not in a), "")
    relay = (status.get("relay") or {}).get("edge") or ""
    details = []
    for p in peers.get("peers") or []:
        live = now_ms() - (p.get("lastHandshakeMs") or 0) < MESHD_IDLE_MS
        direct = p.get("path") == "direct"
        details.append({
            "meshIp": v4(p.get("addresses")).split("/")[0],
            "status": "Connected" if live else "Idle",
            "connectionType": "P2P" if direct else "Relayed",
            "iceCandidateType": {"remote": p.get("endpoint") or ""},
            "relayAddress": "" if direct else relay,
            "latency": 0,
        })
    return {
        "ok": bool(status.get("ok")),
        "daemonVersion": "appmage-meshd",
        "meshIp": v4(status.get("addresses")),
        "state": status.get("state"),
        "peers": {"total": len(details), "connected": sum(d["status"] == "Connected" for d in details), "details": details},
    }


def baseline_status(daemon, run=run_argv):
    rc, out = run([daemon, "status", "--json"])
    if rc != 0:
        return {"ok": False, "error": out[:300]}
    st = json.loads(out)
    key = f"{daemon}Ip"
    st["meshIp"] = st.pop(key, "")
    for d in (st.get("peers") or {}).get("details") or []:
        d["meshIp"] = d.pop(key, "")
    st["ok"] = True
    return st


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("server")
    p.add_argument("--bind", required=True)
    p.add_argument("--port", type=int, default=5201)
    p.add_argument("--deadline", type=float, default=300)
    p.add_argument("--daemonize", action="store_true")
    p = sub.add_parser("tcp")
    p.add_argument("--host", required=True)
    p.add_argument("--port", type=int, default=5201)
    p.add_argument("--seconds", type=float, default=30)
    p.add_argument("--streams", type=int, default=1)
    p = sub.add_parser("udprtt")
    p.add_argument("--host", required=True)
    p.add_argument("--port", type=int, default=5201)
    p.add_argument("--count", type=int, default=200)
    p.add_argument("--interval", type=float, default=0.05)
    p = sub.add_parser("ping")
    p.add_argument("--host", required=True)
    p.add_argument("--count", type=int, default=200)
    p.add_argument("--interval", type=float, default=0.2)
    p = sub.add_parser("proc")
    p.add_argument("--name", required=True)
    p.add_argument("--seconds", type=float, default=10)
    p = sub.add_parser("stop")
    p.add_argument("--pid", type=int, required=True)
    for name in ("force-relay-on", "force-relay-off", "force-relay-state"):
        p = sub.add_parser(name)
        p.add_argument("--daemon", required=True)
        p.add_argument("--force-env", required=True)
    p = sub.add_parser("baseline-status")
    p.add_argument("--daemon", required=True)
    sub.add_parser("meshd-status")
    args = ap.parse_args()
    try:
        return {
            "server": run_server,
            "tcp": run_tcp,
            "udprtt": run_udprtt,
            "ping": run_ping,
            "stop": run_stop,
            "proc": run_proc,
            "force-relay-on": lambda a: emit(force_relay(True, a.daemon, a.force_env)),
            "force-relay-off": lambda a: emit(force_relay(False, a.daemon, a.force_env)),
            "force-relay-state": lambda a: emit(force_relay_state(a.daemon, a.force_env)),
            "baseline-status": lambda a: emit(baseline_status(a.daemon)),
            "meshd-status": lambda a: emit(meshd_status()),
        }[args.cmd](args) or 0
    except Exception as exc:  # one JSON object on every path
        emit({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
