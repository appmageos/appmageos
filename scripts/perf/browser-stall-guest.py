#!/usr/bin/env python3
"""What the machine does while the Browser follows links. Run by `just browser-stall`, as root.

It records everything at once, so a freeze can be matched to its cause:
  ticker     a thread that only sleeps 20 ms, in locked memory: a gap means this thread was not run
             (compare with steal: the host did not run the VM)
  psi        CPU, I/O and memory pressure
  blocked    tasks in D state by name and kernel wait function, sampled every 100 ms
  syncs      fsync/fdatasync/sync_file_range/syncfs per process with their duration (tracefs)
  fences     GPU fence waits (tracefs dma_fence)
  gpu        longest pause between virtio-gpu commands (tracefs; only meaningful while pages animate)
  processes  CPU time and write_bytes per process, kernel threads included
  disk       flushes and bytes of the disk behind /var
  compositor a Wayland client asks the compositor for a reply every 50 ms: its main loop, which also moves
             the pointer, answers. A late answer is a freeze.
  freezes    kernel stacks and wait functions of the compositor, the shell and WebKit, and of every task in
             D state, taken while an answer is late
  memory     per second: major faults, refaults, swap, dirty and writeback memory
  throttled  writers paused by balance_dirty_pages, and their pause (tracefs)
  bios       bytes queued to disks by task and kind (R read, W write, M metadata, S sync), tracefs
  btrfs      transaction commits and their time
  pages      per page: load time and the longest pause between animation frames (the page reports it)

Pages come from a local server in this process and click their own link, so no tool starts during
the run. Script clicks are not a person's clicks, and every site is loopback: tracking prevention
may do less than on the real web. --sites <n> takes each next page from another loopback address, which
the Browser treats as another site. --record-only records while a person browses.
--download-mb starts one download of that size, at 20 MB/s, on the first page.
Uses its own trace instance and removes it. Prints one JSON line.
"""
import argparse
import collections
import ctypes
import http.server
import json
import os
import re
import socket
import struct
import subprocess
import threading
import time

TRACE = "/sys/kernel/tracing/instances/appmage-stall"
SYNC_CALLS = ("fsync", "fdatasync", "sync_file_range", "syncfs", "sync")
EVENTS = [f"syscalls/sys_{edge}_{call}" for call in SYNC_CALLS for edge in ("enter", "exit")] + [
    "dma_fence/dma_fence_wait_start", "dma_fence/dma_fence_wait_end", "virtio_gpu/virtio_gpu_cmd_queue",
    "writeback/balance_dirty_pages", "block/block_bio_queue"]
KEY_TASKS = ("wayfire", "shell", "WebKitWebProces", "WebKitNetworkPr", "WebKitGPUProces", "Xwayland")
VMSTAT = ("pgmajfault", "workingset_refault_file", "workingset_refault_anon", "pswpin", "pswpout", "pgpgin", "pgpgout")
LATE = 0.2
LINE = re.compile(r"^\s*(?P<comm>.+)-(?P<tid>\d+)\s+\(\s*(?P<tgid>[\d-]+)\)\s+\[\d+\]\s+\S+\s+(?P<ts>[\d.]+): (?P<event>\w+)(?P<rest>.*)$")


def read(path, default=""):
    try:
        with open(path) as handle:
            return handle.read()
    except OSError:
        return default


def write(path, text):
    with open(path, "w") as handle:
        handle.write(text)


def psi():
    out = {}
    for kind in ("cpu", "io", "memory"):
        match = re.search(r"some .*total=(\d+)", read(f"/proc/pressure/{kind}"))
        out[kind] = int(match.group(1)) if match else 0
    return out


def cpu_times():
    fields = [int(v) for v in read("/proc/stat").split("\n", 1)[0].split()[1:]]
    return {"steal": fields[7], "iowait": fields[4], "idle": fields[3], "total": sum(fields[:8])}


def var_disk():
    source = subprocess.run(["findmnt", "-no", "SOURCE", "-T", "/var/lib"], capture_output=True, text=True).stdout
    name = os.path.basename(os.path.realpath(source.split("[")[0].strip()))
    node = os.path.realpath(f"/sys/class/block/{name}")
    return os.path.basename(os.path.dirname(node)) if os.path.exists(f"{node}/partition") else name


def disk_stat(name):
    fields = [int(v) for v in read(f"/sys/class/block/{name}/stat").split()]
    return {"writes": fields[4], "bytes": fields[6] * 512, "flushes": fields[15] if len(fields) > 15 else None}


def processes():
    out = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        stat = read(f"/proc/{pid}/stat")
        if not stat:
            continue
        tail = stat[stat.rindex(")") + 2:].split()
        comm = stat[stat.index("(") + 1:stat.rindex(")")]
        written = re.search(r"^write_bytes: (\d+)", read(f"/proc/{pid}/io"), re.M)
        out[(pid, tail[19])] = (comm, int(tail[11]) + int(tail[12]), int(written.group(1)) if written else 0, int(tail[9]))
    return out


def vm_counters():
    found = dict(line.split() for line in read("/proc/vmstat").splitlines())
    memory = dict(re.findall(r"^(\w+):\s+(\d+)", read("/proc/meminfo"), re.M))
    return {k: int(found.get(k, 0)) for k in VMSTAT}, {k: int(memory.get(k, 0)) // 1024 for k in ("MemAvailable", "Dirty", "Writeback", "SwapFree")}


def btrfs_commits():
    out = {}
    for name in os.listdir("/sys/fs/btrfs") if os.path.isdir("/sys/fs/btrfs") else []:
        stats = dict(re.findall(r"^(\w+) (\d+)", read(f"/sys/fs/btrfs/{name}/commit_stats"), re.M))
        if stats:
            out[name] = {k: int(v) for k, v in stats.items()}
    return out


class Recorder:
    def __init__(self, uid=None):
        self.uid, self.asked, self.pings, self.late, self.freezes, self.memory = uid, None, 0, [], [], []
        self.ping_error = None
        self.stop = threading.Event()
        self.gaps, self.blocked, self.samples = [], collections.Counter(), 0

    def tick(self):
        last, steal = time.monotonic(), cpu_times()["steal"]
        while not self.stop.is_set():
            time.sleep(0.02)
            now = time.monotonic()
            if now - last > 0.15:
                current = cpu_times()["steal"]
                self.gaps.append({"at": round(time.time(), 3), "ms": round((now - last) * 1000), "stealTicks": current - steal})
                steal = current
                now = time.monotonic()
            last = now

    def ping(self):
        """wl_display.sync on the compositor's own socket: answered by the loop that handles input."""
        try:
            folder = f"/run/user/{self.uid}"
            name = sorted(n for n in os.listdir(folder) if re.fullmatch(r"wayland-\d+", n))[0]
            link = socket.socket(socket.AF_UNIX)
            link.connect(f"{folder}/{name}")
            buffer, number = b"", 2
            while not self.stop.is_set():
                self.asked = time.monotonic()
                link.sendall(struct.pack("=IHHI", 1, 0, 12, number))
                answered = False
                while not answered:
                    while len(buffer) < 8 or len(buffer) < struct.unpack_from("=H", buffer, 6)[0]:
                        chunk = link.recv(4096)
                        if not chunk:
                            raise OSError("compositor closed the connection")
                        buffer += chunk
                    target, opcode, size = struct.unpack_from("=IHH", buffer)
                    if target == 1 and opcode == 0:
                        raise OSError("compositor reported a protocol error")
                    answered = target == number and opcode == 0
                    buffer = buffer[size:]
                waited = time.monotonic() - self.asked
                self.asked, self.pings = None, self.pings + 1
                if waited > 0.1:
                    self.late.append({"at": round(time.time() - waited, 3), "ms": round(waited * 1000)})
                number = 2 if number > 1_000_000 else number + 1
                time.sleep(0.05)
        except (OSError, IndexError) as error:
            self.ping_error, self.asked = str(error), None

    def stacks(self, waited):
        rows = []
        for pid in filter(str.isdigit, os.listdir("/proc")):
            name = read(f"/proc/{pid}/comm").strip()
            try:
                tids = os.listdir(f"/proc/{pid}/task")
            except OSError:
                continue
            for tid in tids:
                stat = read(f"/proc/{pid}/task/{tid}/stat")
                state = stat[stat.rindex(")") + 2:][:1] if stat else ""
                if state in ("D", "R") or (name in KEY_TASKS and tid == pid):
                    stack = [re.sub(r"^\[<0>\] |\+0x.*$", "", row) for row in read(f"/proc/{pid}/task/{tid}/stack").splitlines()[:14]]
                    rows.append({"pid": int(pid), "process": name, "thread": stat[stat.index("(") + 1:stat.rindex(")")], "state": state,
                                 "wait": read(f"/proc/{pid}/task/{tid}/wchan"), "stack": stack})
        self.freezes.append({"at": round(time.time(), 3), "waitedMs": round(waited * 1000), "steal": cpu_times()["steal"], "psi": psi(), "tasks": rows})

    def memory_series(self):
        before, _ = vm_counters()
        while not self.stop.wait(1):
            now, levels = vm_counters()
            self.memory.append({"at": round(time.time(), 1), **{k: now[k] - before[k] for k in now}, **levels})
            before = now

    def watch(self):
        while not self.stop.wait(0.1):
            self.samples += 1
            asked = self.asked
            if asked and time.monotonic() - asked > LATE and len(self.freezes) < 150:
                self.stacks(time.monotonic() - asked)
            for pid in filter(str.isdigit, os.listdir("/proc")):
                try:
                    tids = os.listdir(f"/proc/{pid}/task")
                except OSError:
                    continue
                for tid in tids:
                    stat = read(f"/proc/{pid}/task/{tid}/stat")
                    if stat and stat[stat.rindex(")") + 2:][:1] == "D":
                        comm = stat[stat.index("(") + 1:stat.rindex(")")]
                        self.blocked[(comm, read(f"/proc/{pid}/task/{tid}/wchan"))] += 1


def trace_start():
    os.makedirs(TRACE, exist_ok=True)
    write(f"{TRACE}/tracing_on", "0")
    write(f"{TRACE}/trace", "")
    write(f"{TRACE}/buffer_size_kb", "8192")
    write(f"{TRACE}/options/record-tgid", "1")
    write(f"{TRACE}/trace_clock", "mono")
    missing = []
    for event in EVENTS:
        try:
            write(f"{TRACE}/events/{event}/enable", "1")
        except OSError:
            missing.append(event)
    write(f"{TRACE}/tracing_on", "1")
    return missing


def trace_stop():
    write(f"{TRACE}/tracing_on", "0")
    text = read(f"{TRACE}/trace")
    overrun = sum(int(v) for cpu in os.listdir(f"{TRACE}/per_cpu")
                  for v in re.findall(r"^overrun: (\d+)", read(f"{TRACE}/per_cpu/{cpu}/stats"), re.M))
    os.rmdir(TRACE)
    return text, overrun


def add(table, key, ms):
    row = table.setdefault(key, {"count": 0, "ms": 0.0, "maxMs": 0.0})
    row["count"] += 1
    row["ms"] = round(row["ms"] + ms, 1)
    row["maxMs"] = round(max(row["maxMs"], ms), 1)


def parse_trace(text, names):
    open_calls, syncs, fences, paused, bios = {}, {}, {}, {}, collections.Counter()
    last_command, longest_pause, commands = None, 0.0, 0
    for line in text.splitlines():
        match = LINE.match(line)
        if not match:
            continue
        ts, event, tid = float(match["ts"]), match["event"], match["tid"]
        who = f"{names.get(match['tgid'], '?')}/{match['comm'].strip()}"
        if event == "virtio_gpu_cmd_queue":
            commands += 1
            if last_command is not None:
                longest_pause = max(longest_pause, ts - last_command)
            last_command = ts
        elif event.startswith("dma_fence_wait"):
            if event.endswith("start"):
                open_calls[(tid, "fence")] = ts
            elif (tid, "fence") in open_calls:
                add(fences, who, (ts - open_calls.pop((tid, "fence"))) * 1000)
        elif event == "balance_dirty_pages":
            pause = re.search(r"\bpause=(-?\d+)", match["rest"])
            if pause and int(pause.group(1)) > 0:
                add(paused, who, int(pause.group(1)))
        elif event == "block_bio_queue":
            bio = re.match(r":?\s*[\d,]+ (\w+) \d+ \+ (\d+) \[(.*)\]", match["rest"])
            if bio:
                bios[(re.sub(r"/.*", "", bio.group(3)) if bio.group(3).startswith("kworker") else bio.group(3), bio.group(1))] += int(bio.group(2)) * 512
        elif event.startswith("sys_"):
            # "sys_fsync(fd: 5)" on entry, "sys_fsync -> 0x0" on return.
            call = event[4:]
            if "->" not in match["rest"]:
                open_calls[(tid, call)] = ts
            elif (tid, call) in open_calls:
                add(syncs, f"{who} {call}", (ts - open_calls.pop((tid, call))) * 1000)
    return {"syncs": syncs, "fences": fences, "throttled": paused,
            "bios": [{"task": t, "kind": k, "bytes": n} for (t, k), n in bios.most_common(30)],
            "gpu": {"commands": commands, "longestPauseMs": round(longest_pause * 1000)}}


PAGE = """<!doctype html><title>Page {n}</title><link rel=icon href=/icon{n}.png>
<style>#m{{width:80px;height:80px;background:#37f;animation:a 1s linear infinite alternate}}
@keyframes a{{to{{transform:translateX(600px)}}}}img{{width:90px}}</style><div id=m></div>
<a id=next href={next_url}>next</a>{images}{scripts}<script>
let last=performance.now(),gap=0;(function f(t){{gap=Math.max(gap,t-last);last=t;requestAnimationFrame(f)}})(last);
for(let i=0;i<20;i++)localStorage.setItem('k'+i,'{n}'.repeat(500));document.cookie='c{n}=1;max-age=9999';
addEventListener('load',()=>{{const t=performance.getEntriesByType('navigation')[0];{download}
setTimeout(async()=>{{await fetch('/report',{{method:'POST',body:JSON.stringify({{page:{n},loadMs:Math.round(t.loadEventStart),
frameGapMs:Math.round(gap)}})}});if({n}<{pages})document.getElementById('next').click()}},{dwell})}});</script>"""
DOWNLOAD = "const d=document.createElement('a');d.href='/download.bin';d.download='appmage-stall-test.bin';document.body.append(d);d.click();"


def serve(pages, dwell, download_mb=0, sites=1):
    results, finished, sent = [], threading.Event(), {"bytes": 0}
    blob = os.urandom(60_000)
    script = b"/*" + b"x" * 200_000 + b"*/"

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def head(self, length, kind, cache):
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", cache)
            self.end_headers()

        def reply(self, body, kind, cache):
            self.head(len(body), kind, cache)
            self.wfile.write(body)

        def download(self):
            self.head(download_mb * 1_000_000, "application/octet-stream", "no-store")
            chunk = os.urandom(200_000)
            for _ in range(download_mb * 5):
                self.wfile.write(chunk)
                sent["bytes"] += len(chunk)
                time.sleep(0.01)

        def do_GET(self):
            if self.path.startswith("/page/"):
                n = int(self.path.rsplit("/", 1)[1])
                next_url = f"http://127.0.0.{n % sites + 1}:{servers[0].server_address[1]}/page/{n + 1}"
                body = PAGE.format(n=n, next_url=next_url, pages=pages, dwell=dwell,
                                   download=DOWNLOAD if download_mb and n == 1 else "",
                                   images="".join(f"<img src=/i/{n}/{i}.bin>" for i in range(40)),
                                   scripts="".join(f"<script src=/s/{n}/{i}.js></script>" for i in range(5)))
                self.reply(body.encode(), "text/html; charset=utf-8", "no-store")
            elif self.path == "/download.bin" and download_mb:
                self.download()
            elif self.path.endswith(".js"):
                self.reply(script, "text/javascript", "max-age=86400")
            else:
                self.reply(blob, "image/png", "max-age=86400")

        def do_POST(self):
            results.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.reply(b"{}", "application/json", "no-store")
            if results[-1]["page"] >= pages:
                finished.set()

    servers = []
    for site in range(1, sites + 1):
        port = servers[0].server_address[1] if servers else 0
        servers.append(http.server.ThreadingHTTPServer((f"127.0.0.{site}", port), Handler))
        servers[-1].daemon_threads = True
        threading.Thread(target=servers[-1].serve_forever, daemon=True).start()
    return servers, results, finished, sent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uid", required=True)
    parser.add_argument("--pages", type=int, default=15)
    parser.add_argument("--dwell-ms", type=int, default=2500)
    parser.add_argument("--download-mb", type=int, default=0)
    parser.add_argument("--sites", type=int, default=1, choices=range(1, 21), metavar="1-20")
    parser.add_argument("--record-only", type=int, default=0, metavar="SECONDS")
    args = parser.parse_args()
    ctypes.CDLL(None).mlockall(3)
    disk, recorder = var_disk(), Recorder(args.uid)
    servers, results, sent = [], [], {"bytes": 0}
    if not args.record_only:
        servers, results, finished, sent = serve(args.pages, args.dwell_ms, args.download_mb, args.sites)
    missing = trace_start()
    started = time.time()
    try:
        before = (psi(), cpu_times(), disk_stat(disk), processes(), time.monotonic(), btrfs_commits())
        threads = [threading.Thread(target=work) for work in (recorder.tick, recorder.watch, recorder.memory_series)]
        pinger = threading.Thread(target=recorder.ping, daemon=True)
        pinger.start()
        for thread in threads:
            thread.start()
        complete = True
        try:
            if args.record_only:
                time.sleep(args.record_only)
            else:
                subprocess.run(["os-cfg", "rpc", "call", "OsBrowserRpc.openTab", json.dumps(
                    {"url": f"http://127.0.0.1:{servers[0].server_address[1]}/page/1"}), "--uid", args.uid],
                    check=True, stdout=subprocess.DEVNULL, timeout=60)
                complete = finished.wait(args.pages * (args.dwell_ms / 1000 + 30))
        finally:
            recorder.stop.set()
            for thread in threads:
                thread.join()
        after = (psi(), cpu_times(), disk_stat(disk), processes(), time.monotonic(), btrfs_commits())
    finally:
        text, overrun = trace_stop()
        for server in servers:
            server.shutdown()
    names = {pid: value[0] for source in (before[3], after[3]) for (pid, _start), value in source.items()}
    rows = []
    for key, (comm, ticks, written, faults) in after[3].items():
        _comm, old_ticks, old_written, old_faults = before[3].get(key, (comm, 0, 0, 0))
        rows.append({"pid": int(key[0]), "comm": comm, "cpuMs": (ticks - old_ticks) * 10, "writeBytes": written - old_written,
                     "majorFaults": faults - old_faults})
    print(json.dumps({
        "startedAt": round(started, 3), "complete": complete, "seconds": round(after[4] - before[4], 1), "disk": disk,
        "downloadBytesSent": sent["bytes"], "pages": results,
        "tickerGaps": recorder.gaps, "stealTicks": after[1]["steal"] - before[1]["steal"],
        "psiMs": {kind: round((after[0][kind] - before[0][kind]) / 1000) for kind in after[0]},
        "diskWrites": {k: after[2][k] - before[2][k] for k in after[2] if after[2][k] is not None},
        "blocked": [{"comm": c, "wait": w, "samples": n} for (c, w), n in recorder.blocked.most_common(25)],
        "blockedSampleCount": recorder.samples, **parse_trace(text, names),
        "compositor": {"pings": recorder.pings, "error": recorder.ping_error, "late": recorder.late},
        "freezes": recorder.freezes, "memory": recorder.memory,
        "btrfs": {k: {f: v[f] - before[5].get(k, {}).get(f, 0) if f != "max_commit_ms" else v[f] for f in v} for k, v in after[5].items()},
        "topMajorFaults": [r for r in sorted(rows, key=lambda r: -r["majorFaults"])[:12] if r["majorFaults"] > 0],
        "topCpu": sorted(rows, key=lambda r: -r["cpuMs"])[:12],
        "topWriters": [r for r in sorted(rows, key=lambda r: -r["writeBytes"])[:12] if r["writeBytes"] > 0],
        "traceMissing": missing, "traceLost": overrun}))


if __name__ == "__main__":
    main()
