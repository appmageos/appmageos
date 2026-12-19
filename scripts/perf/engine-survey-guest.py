#!/usr/bin/env python3
"""Browser engines side by side on one machine (run as root in the instance by `just engine-survey`).

For every page and engine: a fresh browser with a throwaway profile opens an empty page, the survey page is reached by a click,
runs for a few seconds, is scrolled, rests for 10 s and is left again. Measured for each: graphics memory of the machine above
the empty page (peak, at rest, after leaving), pictures that reached the screen (kernel display events, not the page's own
opinion), GPU and CPU load, time from the click to the first picture, and the compositor's slowest answer.
WebKit engines run in WebKit's own MiniBrowser, so no browser's own work is measured. One JSON line per measurement."""
import argparse, base64, fcntl, glob, http.server, json, math, os, pwd, re, shutil, signal, socket, struct, subprocess, sys, threading, time, urllib.parse, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engine_survey_pages as pages

PAGE_PORT, INSPECT_PORT, HOME = 7911, 7912, "/var/lib/engine-survey"
TRACE = "/sys/kernel/tracing/instances/engine-survey"
EVENT = "drm_vblank_event_delivered"
PROBE = """window.__m={raf:[]};window.__scroll=ms=>{const m=window.__m;m.raf=[];const t0=performance.now(),h=Math.min(9000,document.documentElement.scrollHeight-innerHeight);const s=n=>{m.raf.push(n);const t=(performance.now()-t0)/ms;if(t<1){scrollTo({top:h*(t<.5?2*t:2-2*t),behavior:'instant'});requestAnimationFrame(s)}};requestAnimationFrame(s)};0"""
def read(p):
    with open(p) as f: return f.read()
def soft(p):
    try: return read(p)
    except (OSError, UnicodeDecodeError): return ""

# ---- the page server
class Pages(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"; cache = {}; fonts = []
    def log_message(self, *a): pass
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path); q = {k: int(v) for k, v in urllib.parse.parse_qsl(u.query) if v.isdigit()}; name = u.path.strip("/")
        if name == "photo.png":
            kind = "image/png"; body = self.cache.get(self.path) or pages.photo(q["w"], q["h"], q["n"]); self.cache[self.path] = body
        elif name == "video.webm":
            with open(HOME + "/video.webm", "rb") as f: kind, body = "video/webm", f.read()
        elif name.startswith("font/") and self.fonts:
            with open(self.fonts[int(name[5:]) % len(self.fonts)], "rb") as f: kind, body = "font/ttf", f.read()
        elif name in pages.PAGES: kind, body = "text/html", pages.document(name).encode()
        elif name == "empty": kind, body = "text/html", b"<!doctype html><meta charset=utf-8><title>survey empty</title><body style='background:#fff'>"
        else: return self.send_error(404)
        size, first, last = len(body), 0, len(body) - 1; m = re.match(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        if m: first, last = int(m[1]), min(int(m[2] or last), last); body = body[first:last + 1]
        self.send_response(206 if m else 200); self.send_header("Content-Type", kind); self.send_header("Accept-Ranges", "bytes"); self.send_header("Content-Length", str(len(body)))
        if m: self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
        self.end_headers()
        try: self.wfile.write(body)
        except OSError: self.close_connection = True

# ---- talking to the page: WebKit's inspector or Chromium's DevTools
class Page:
    """a short connection to the open page: run(js) returns the value; nothing stays attached while we measure"""
    def __init__(self, path, webkit):
        self.webkit, self.n, self.target, self.b = webkit, 0, None, b""; s = self.s = socket.create_connection(("127.0.0.1", INSPECT_PORT), timeout=20)
        s.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{INSPECT_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n\r\n").encode())
        while b"\r\n\r\n" not in self.b: self.b += self.more()
        head, self.b = self.b.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]: raise OSError("no connection to the page")
        while webkit and not self.target: self.take()
    def more(self):
        c = self.s.recv(1 << 18)
        if not c: raise OSError("the page closed the connection")
        return c
    def need(self, n):
        while len(self.b) < n: self.b += self.more()
        r, self.b = self.b[:n], self.b[n:]; return r
    def take(self):
        text = b""
        while True:
            a, b = self.need(2); n = b & 127
            if n > 125: n = int.from_bytes(self.need(2 if n == 126 else 8), "big")
            part = self.need(n)
            if a & 15 == 8: raise OSError("the page closed the connection")
            if a & 15 > 8: continue
            text += part
            if a & 128: break
        d = json.loads(text)
        if self.webkit:
            t = d["params"]["targetInfo"] if d.get("method") == "Target.targetCreated" else {}
            if t.get("type") == "page" and not t.get("isProvisional"): self.target = t["targetId"]
            if d.get("method") != "Target.dispatchMessageFromTarget": return None
            d = json.loads(d["params"]["message"])
        return d
    def send(self, m):
        d = json.dumps(m).encode(); n = len(d); k = os.urandom(4); size = bytes([128 | n]) if n < 126 else b"\xfe" + struct.pack(">H", n) if n < 65536 else b"\xff" + struct.pack(">Q", n)
        self.s.sendall(b"\x81" + size + k + bytes(c ^ k[i & 3] for i, c in enumerate(d)))
    def run(self, js):
        self.n += 1; n = self.n; m = {"id": n, "method": "Runtime.evaluate", "params": {"expression": js, "returnByValue": True}}
        self.send({"id": 100000 + n, "method": "Target.sendMessageToTarget", "params": {"targetId": self.target, "message": json.dumps(m)}} if self.webkit else m)
        while not ((d := self.take()) and d.get("id") == n): pass
        r = d.get("result", {})
        if "result" not in r or r.get("wasThrown") or r.get("exceptionDetails"): raise RuntimeError(f"page script failed: {str(d)[:300]}")
        return r["result"].get("value")
    def close(self): self.s.close()

# ---- the machine
CARD = next(iter(glob.glob("/sys/class/drm/card*/device/mem_info_gtt_total")), "/none").rsplit("/", 1)[0]
def mem(kind): return int(soft(f"{CARD}/mem_info_{kind}") or 0) >> 20
def cpu_busy():
    v = list(map(int, read("/proc/stat").split("\n")[0].split()[1:9])); return sum(v) - v[3] - v[4], sum(v)
class Watch(threading.Thread):
    """ten looks a second at graphics memory and GPU load, and five questions a second to the compositor"""
    def __init__(self, sock):
        super().__init__(daemon=True); self.rows, self.answers, self.pictures, self.over, self.sock, self.done = [], [], [], 0, sock, False; self.start(); threading.Thread(target=self.ping, daemon=True).start()
    def run(self):
        limit = mem("gtt_total") * .95
        while not self.done:
            g = mem("gtt_used"); self.rows.append((time.monotonic(), g + mem("vram_used"), int(soft(f"{CARD}/gpu_busy_percent") or 0))); self.over = self.over + 1 if g > limit else 0; time.sleep(.1)
    def ping(self):
        def need(n):
            nonlocal b
            while len(b) < n:
                d = c.recv(4096)
                if not d: raise OSError("closed")
                b += d
        try:
            c = socket.socket(socket.AF_UNIX); c.connect(self.sock); c.settimeout(60); n = 2; b = b""
            while not self.done:
                t = time.monotonic(); c.sendall(struct.pack("<III", 1, 12 << 16, n))
                while True:
                    need(8); o, w = struct.unpack_from("<II", b); need(max(8, w >> 16)); b = b[max(8, w >> 16):]
                    if o == n: break
                self.answers.append((time.monotonic() - t) * 1000); n = 2 + (n - 1) % 4000; time.sleep(.2)
        except OSError: self.answers.append(None)
    def between(self, a, b, i): return [r[i] for r in self.rows if a <= r[0] <= b]
class Pointer(threading.Thread):
    """a virtual mouse that moves in small circles, so a new picture is always due: a stop on the screen is a stop the person feels"""
    def __init__(self):
        super().__init__(daemon=True); self.moving = False; f = self.f = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK); code = lambda n, size: 1 << 30 | size << 16 | 0x55 << 8 | n
        for kind in (1, 3): fcntl.ioctl(f, code(100, 4), kind)
        fcntl.ioctl(f, code(101, 4), 272); top = [0] * 64
        for axis in (0, 1): fcntl.ioctl(f, code(103, 4), axis); top[axis] = 65535
        os.write(f, struct.pack("80sHHHHi", b"engine-survey-pointer", 3, 1, 1, 1, 0) + struct.pack("64i", *top) + bytes(768)); fcntl.ioctl(f, 0x55 << 8 | 1); time.sleep(.6); self.start()
    def run(self):
        n = 0
        while True:
            if self.moving:
                n += 1; at = (.4 + .08 * math.cos(n / 60), .45 + .08 * math.sin(n / 60)); now = time.monotonic(); self.late = max(getattr(self, "late", 0), now - getattr(self, "last", now)); self.last = now
                os.write(self.f, b"".join(struct.pack("llHHi", 0, 0, k, c, v) for k, c, v in ((3, 0, int(at[0] * 65535)), (3, 1, int(at[1] * 65535)), (0, 0, 0))))
            else: self.last = time.monotonic()
            time.sleep(.008)
def stops(times, spans):
    """the longest time without a new picture, and how many lasted over 0.25 s, within spans in which the pointer moved"""
    g = []
    for a, b in spans: p = [a, *(t for t in times if a <= t <= b), b]; g += [y - x for x, y in zip(p, p[1:])]
    return {"longestStopMs": round(max(g, default=0) * 1000), "stopsOver250Ms": sum(x > .25 for x in g)}
def shown(times, a, b):
    """pictures per second on the screen"""
    return {"perSecond": round(sum(a <= t <= b for t in times) / (b - a), 1)}
def put(p, v):
    with open(p, "w") as f: f.write(v)
def trace_start():
    os.makedirs(TRACE, exist_ok=True)
    for f, v in (("trace_clock", "mono"), ("buffer_size_kb", "8192"), (f"events/drm/{EVENT}/enable", "1"), ("tracing_on", "1")): put(f"{TRACE}/{f}", v)
def pictures(watch):
    """all times at which a new picture reached the screen since this page's measurement began"""
    watch.pictures += [float(m) for m in re.findall(r" (\d+\.\d+): " + EVENT, read(TRACE + "/trace"))]; put(TRACE + "/trace", ""); return watch.pictures
def phase(watch, wait, seconds, act=None):
    """load and pictures during some seconds"""
    c, a = cpu_busy(), time.monotonic()
    if act: act()
    wait(seconds); d, b = cpu_busy(), time.monotonic(); g = watch.between(a, b, 2)
    return {**shown(pictures(watch), a, b), "gpuPercent": round(sum(g) / max(1, len(g))), "cpuPercent": round(100 * (d[0] - c[0]) / max(1, d[1] - c[1]))}

# ---- the browsers
class Session:
    def __init__(self, uid):
        self.user = pwd.getpwuid(uid); self.run_dir = f"/run/user/{uid}"; self.wayland = next(os.path.basename(p) for p in sorted(glob.glob(self.run_dir + "/wayland-*")) if not p.endswith(".lock") and glob.glob(f"{self.run_dir}/wayfire-{os.path.basename(p)}-*"))
        self.env = {"HOME": self.user.pw_dir, "USER": self.user.pw_name, "XDG_RUNTIME_DIR": self.run_dir, "WAYLAND_DISPLAY": self.wayland, "DBUS_SESSION_BUS_ADDRESS": f"unix:path={self.run_dir}/bus", "PATH": "/usr/local/bin:/usr/bin", "LANG": "C.UTF-8"}
    def popen(self, argv, env):
        with open(HOME + "/browser.log", "wb") as log: return subprocess.Popen(argv, env={**self.env, **env}, user=self.user.pw_uid, group=self.user.pw_gid, extra_groups=os.getgrouplist(self.user.pw_name, self.user.pw_gid), cwd="/", stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    def ipc(self, method, data=None):
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(10); s.connect(f"{self.run_dir}/wayfire-{self.wayland}-.socket"); b = json.dumps({"method": method, "data": data or {}}).encode(); s.sendall(struct.pack("<I", len(b)) + b); f = s.makefile("rb"); return json.loads(f.read(struct.unpack("<I", f.read(4))[0]))
    def windows(self): return {v["id"] for v in self.ipc("appmage/list-views")["views"]}
def engine(name):
    """installed | arch-<version> | own-<version>, each with -msaa<n> and/or -release; or chromium -> (is it WebKit, command, environment)"""
    if name == "chromium":
        base = ["chromium"] if shutil.which("chromium") else ["flatpak", "run", "--user", "org.chromium.Chromium"]
        return False, base + ["--user-data-dir={profile}", f"--remote-debugging-port={INSPECT_PORT}", "--no-first-run", "--no-default-browser-check", "--disable-sync", "--ozone-platform=wayland", "{url}"], {}
    version, samples, release = re.fullmatch(r"(.+?)(?:-msaa(\d+))?(-release)?", name).groups(); env = {"WEBKIT_INSPECTOR_HTTP_SERVER": f"127.0.0.1:{INSPECT_PORT}", **{f"XDG_{k}_HOME": "{profile}/" + k.lower() for k in ("DATA", "CACHE", "CONFIG")}}
    if samples: env["WEBKIT_SKIA_MSAA_SAMPLE_COUNT"] = samples
    if release: env["WEBKIT_RELEASE_HIDDEN_PAGE_MEMORY"] = "1"  # our patch 0018
    browser = ["/usr/lib/webkitgtk-6.0/MiniBrowser", "--geometry=1500x790", "--enable-developer-extras=true", "{url}"]
    if version == "installed": return True, browser, env
    root = f"{HOME}/engines/{version}"; lib = f"{root}/usr/lib"
    if not os.path.isdir(lib): raise SystemExit(f"engine {version} is not on this machine; nothing was measured")
    bind = ["bwrap", "--dev-bind", "/", "/"]
    for f in glob.glob(f"{lib}/libwebkitgtk-6.0.so.*.*.*") + glob.glob(f"{lib}/libjavascriptcoregtk-6.0.so.*.*.*"): bind += ["--ro-bind", f, os.path.realpath("/usr/lib/" + re.sub(r"(\.so\.\d+).*", r"\1", os.path.basename(f)))]
    if os.path.isdir(f"{root}/extra"): env["LD_LIBRARY_PATH"] = f"{root}/extra/usr/lib"
    return True, bind + ["--ro-bind", f"{lib}/webkitgtk-6.0", "/usr/lib/webkitgtk-6.0", "--"] + browser, env
class Browser:
    def __init__(self, session, name):
        self.webkit, argv, env = engine(name); self.session = session; flatpak = argv[0] == "flatpak"
        self.profile = f"{session.user.pw_dir}/.var/app/org.chromium.Chromium/engine-survey" if flatpak else f"{HOME}/profiles/run"
        shutil.rmtree(self.profile, ignore_errors=True); os.makedirs(self.profile); os.chown(self.profile, session.user.pw_uid, session.user.pw_gid)
        fill = lambda t: t.replace("{profile}", self.profile).replace("{url}", f"http://127.0.0.1:{PAGE_PORT}/empty"); before = session.windows(); self.p = session.popen([fill(a) for a in argv], {k: fill(v) for k, v in env.items()})
        try:
            end = time.monotonic() + 40
            while not (new := session.windows() - before):
                if time.monotonic() > end or self.ended(): raise RuntimeError("the browser opened no window: " + soft(HOME + "/browser.log")[-300:])
                time.sleep(.2)
            session.ipc("appmage/set-view-geometry", {"id": max(new), "x": 18, "y": 44, "width": 1500, "height": 790}); self.find(True).close()
        except BaseException: self.stop(); raise
    def ended(self): return self.p.poll() is not None
    def listing(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{INSPECT_PORT}/" + ("" if self.webkit else "json"), timeout=5) as r: t = r.read().decode()
        if self.webkit: return re.findall(r'targeturl">(.*?)</div>.*?(/socket/[^\'"&]+)', t, re.S)
        return [(x["url"], "/" + x["webSocketDebuggerUrl"].split("/", 3)[3]) for x in json.loads(t) if x["type"] == "page"]
    def find(self, empty, wait=45):
        """the page on screen; looked up again each time, because it can move to another process"""
        end = time.monotonic() + wait; why = "no page listed"
        while time.monotonic() < end:
            if self.ended(): raise RuntimeError(f"the browser ended by itself (code {self.p.returncode}): " + soft(HOME + "/browser.log")[-200:])
            try:
                for url, path in self.listing():
                    if url.startswith("http") and url.endswith(f":{PAGE_PORT}/empty") == empty: return Page(path, self.webkit)
            except (OSError, ValueError) as e: why = str(e)
            time.sleep(.25)
        raise TimeoutError(why)
    def go(self, url, from_empty):
        """clicks a link shortly after we have let go of the page; returns the time of the click"""
        p = self.find(from_empty); at = p.run("setTimeout(()=>{const a=document.createElement('a');a.href=%s;document.body.append(a);a.click()},400);performance.timeOrigin+performance.now()+400" % json.dumps(url)); p.close(); return at / 1000
    def stop(self):
        """ends exactly the processes of this run: they carry its throwaway profile"""
        mine = [int(p) for p in filter(str.isdigit, os.listdir("/proc")) if int(p) != os.getpid() and self.profile in soft(f"/proc/{p}/cmdline") + soft(f"/proc/{p}/environ")]
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for p in {*mine, self.p.pid}:
                if p != self.p.pid or self.p.poll() is None:
                    try: os.kill(p, sig)
                    except OSError: pass
            time.sleep(1.5); self.p.poll()
        shutil.rmtree(self.profile, ignore_errors=True)
def level(watch, cap=12):
    """the graphics memory once it stands still"""
    end = time.monotonic() + cap
    while time.monotonic() < end:
        v = [r[1] for r in watch.rows[-15:]]
        if len(v) == 15 and max(v) - min(v) < 8: break
        time.sleep(.2)
    return watch.rows[-1][1]
def measure(session, pointer, name, page, url):
    out = {"page": page, "engine": name}; watch = Watch(f"{session.run_dir}/{session.wayland}"); browser = None; spans = []; pointer.late = 0; pictures(watch); watch.pictures.clear()
    def move(on):
        pointer.moving = on
        if on: time.sleep(.1); spans.append([time.monotonic(), None])
        elif spans and spans[-1][1] is None: spans[-1][1] = time.monotonic()
    def wait(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if watch.over > 50: raise MemoryError("graphics memory stayed at the machine's limit for 5 s; page given up")
            time.sleep(.1)
    try:
        wait(2); browser = Browser(session, name); base = out["baseMB"] = level(watch); start = time.monotonic(); move(True); click = browser.go(url, True); wait(1.5); p = browser.find(False); end = time.monotonic() + 20
        while time.monotonic() < end and p.run("document.readyState") != "complete": wait(.2)
        first = p.run("(()=>{const e=performance.getEntriesByType('paint').find(x=>x.name=='first-contentful-paint');return e?performance.timeOrigin+e.startTime:0})()"); p.run(PROBE); out["pixelRatio"] = p.run("devicePixelRatio"); can = p.run("document.documentElement.scrollHeight>innerHeight*1.3"); p.close()
        out["firstPictureMs"] = round(first - click * 1000) if first else None; wait(1.5); out["running"] = phase(watch, wait, 4)
        if can:
            p = browser.find(False); out["scrolling"] = phase(watch, wait, 4.3, lambda: p.run("__scroll(4500);0")); wait(.5); t = json.loads(p.run("JSON.stringify(__m.raf.map(Math.round))")); p.close(); out["scrolling"]["pageLongestGapMs"] = max((y - x for x, y in zip(t, t[1:])), default=None)
        move(False); wait(7); out["resting"] = phase(watch, wait, 3); out["restMB"] = watch.rows[-1][1] - base; out["peakMB"] = max(watch.between(start, time.monotonic(), 1)) - base
        move(True); browser.go(f"http://127.0.0.1:{PAGE_PORT}/empty", False); wait(5); move(False); wait(5); browser.find(True).close(); out["leftMB"] = watch.rows[-1][1] - base
    except (OSError, RuntimeError, MemoryError, ValueError) as e: out["error"] = f"{type(e).__name__}: {e}"[:300]
    finally:
        move(False); out.update(stops(pictures(watch), spans)); out["pointerLateMs"] = round(pointer.late * 1000)
        if browser: browser.stop()
        watch.done = True
    a = watch.answers; out["highestMB"] = max(r[1] for r in watch.rows); out["slowestAnswerMs"] = None if None in a or not a else round(max(a)); return out
def steepest(rows, span):
    """the most memory that was added within any `span` seconds; rows are (time, MB)"""
    best = first = 0
    for t, mb in rows:
        while rows[first][0] < t - span: first += 1
        best = max(best, mb - min(r[1] for r in rows if rows[first][0] <= r[0] <= t))
    return best
def fill(session, name, page, url, percent):
    """how fast a page takes graphics memory: its processes are ended at `percent` of the limit, well before anything else fails"""
    out = {"page": page, "engine": name, "endAtPercent": percent, "limitMB": mem("gtt_total")}; end_at = mem("gtt_total") * percent / 100; browser = Browser(session, name); rows = []
    try:
        time.sleep(2); out["baseMB"] = mem("gtt_used"); mine = lambda: [int(p) for p in filter(str.isdigit, os.listdir("/proc")) if browser.profile in soft(f"/proc/{p}/environ")]
        browser.go(url, True); start = time.monotonic(); hit = None; pids = []; looked = 0
        while time.monotonic() < start + 25 and (hit is None or time.monotonic() < hit + 4):
            now = time.monotonic(); used = mem("gtt_used"); rows.append((now, used))
            if hit is None and used >= end_at:
                for p in pids or mine():
                    try: os.kill(p, signal.SIGKILL)
                    except OSError: pass
                hit = now; out["reachedAfterMs"] = round((now - start) * 1000)
            elif hit is None and now - looked > .5: pids = mine(); looked = now
            time.sleep(.01)
        out.update(highestMB=max(r[1] for r in rows), steepest100Ms=steepest(rows, .1), steepest250Ms=steepest(rows, .25), steepest1s=steepest(rows, 1), endMB=rows[-1][1])
        if hit: out["overshootMB"] = out["highestMB"] - next(r[1] for r in rows if r[0] >= hit); out["backAfterMs"] = next((round((t - hit) * 1000) for t, mb in rows if t > hit and mb < out["baseMB"] + 100), None)
    except (OSError, RuntimeError, ValueError) as e: out["error"] = f"{type(e).__name__}: {e}"[:300]
    finally: browser.stop()
    return out
def main():
    p = argparse.ArgumentParser(); p.add_argument("--uid", type=int, required=True); p.add_argument("--engines", required=True); p.add_argument("--pages", default="(?!hog-).*"); p.add_argument("--sites", action="store_true"); p.add_argument("--runs", type=int, default=1); p.add_argument("--fill", type=int); p.add_argument("--out", required=True); a = p.parse_args()
    if not CARD.startswith("/sys") or not os.path.exists(f"/sys/kernel/tracing/events/drm/{EVENT}"): raise SystemExit("needs an AMD graphics driver and drm trace events; nothing was measured")
    os.makedirs(HOME + "/profiles", exist_ok=True); os.chmod(HOME, 0o755); os.chmod(HOME + "/profiles", 0o755); Pages.fonts = sorted(glob.glob("/usr/share/fonts/**/*.[to]tf", recursive=True))[:6]
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PAGE_PORT), Pages); threading.Thread(target=server.serve_forever, daemon=True).start(); session = Session(a.uid); engines = a.engines.split(",")
    for e in engines: engine(e)
    todo = [(n, u) for n, u in (pages.SITES if a.sites else {n: f"http://127.0.0.1:{PAGE_PORT}/{n}" for n in pages.PAGES}).items() if re.fullmatch(a.pages, n)]
    if not todo: raise SystemExit("no page has that name; nothing was measured")
    trace_start(); pointer = Pointer()
    try:
        with open(a.out, "a") as f:
            for run in range(1, a.runs + 1):
                for i, (name, url) in enumerate(todo):
                    k = (i + run) % len(engines)
                    for e in engines[k:] + engines[:k]: r = json.dumps({"run": run, "at": time.strftime("%H:%M:%S"), "limitMB": mem("gtt_total") + mem("vram_total"), **(fill(session, e, name, url, a.fill) if a.fill else measure(session, pointer, e, name, url))}); f.write(r + "\n"); f.flush(); print(r, flush=True)
    finally: os.rmdir(TRACE)
    print("engine-survey complete", flush=True)
if __name__ == "__main__": main()
