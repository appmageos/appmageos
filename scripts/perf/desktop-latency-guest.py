#!/usr/bin/env python3
"""Runs inside the machine, for `just desktop-latency`: how long after a real key or click does the desktop react on the screen?

Every action waits until the screen rests, sends one input through a virtual keyboard or mouse, and takes the times of new
pictures from the kernel (see desktop_latency.py). For our own panels it adds the stations in between, from the marks our
pages already keep: input -> session server -> page -> painted -> screen. It also adds which programs used the processor.
Windows that are already open are minimised meanwhile and brought back; it closes only windows it opened, and puts volume, brightness and toggles back."""
import argparse, glob, http.server, json, os, pwd, re, socket, struct, subprocess, sys, tempfile, threading, time
from desktop_latency import Input, LEFT, RIGHT, EV_ABS, EV_KEY, EV_REL, WHEEL, QUIET, is_quiet, reaction
TRACE, EVENT = "/sys/kernel/tracing/instances/desktop-latency", "drm_vblank_event_delivered"
APPS = {"Files": "org.appmage.Files", "Settings": "org.appmage.Settings", "Assistant": "org.appmage.Agent", "Terminal": "org.appmage.Terminal", "App Center": "org.appmage.AppCenter", "Browser": "org.appmage.Browser", "Text Editor": "org.appmage.TextEditor", "Chat": "org.appmage.Chat"}
FRAMES = "const r=window.__latencyFrames=[];const end=performance.now()+%d;const f=t=>{r.push(t);if(t<end)requestAnimationFrame(f)};requestAnimationFrame(f);return 1"
GAP = "const r=window.__latencyFrames||[];let g=0;for(let i=1;i<r.length;i++)g=Math.max(g,r[i]-r[i-1]);return {gap:Math.round(g),frames:r.length}"


def soft(path):
    try:
        with open(path) as f: return f.read()
    except OSError: return ""
def put(path, value):
    with open(path, "w") as f: f.write(value)


class Screen:
    """the times at which new pictures reached the screen"""
    def __init__(self):
        os.makedirs(TRACE, exist_ok=True); self.times = []
        for f, v in (("trace_clock", "mono"), ("buffer_size_kb", "4096"), (f"events/drm/{EVENT}/enable", "1"), ("tracing_on", "1")): put(f"{TRACE}/{f}", v)
    def read(self):
        self.times += [float(m) for m in re.findall(r" (\d+\.\d+): " + EVENT, soft(TRACE + "/trace"))]; put(TRACE + "/trace", ""); self.times = self.times[-4000:]; return self.times
    def rest(self, limit=12):
        """waits until nothing is drawn; False: something keeps drawing"""
        end = time.monotonic() + limit
        time.sleep(.5)
        while time.monotonic() < end:
            if is_quiet(self.read(), time.monotonic()): return True
            time.sleep(.1)
        return False
    def close(self):
        put(f"{TRACE}/tracing_on", "0"); put(f"{TRACE}/events/drm/{EVENT}/enable", "0"); os.rmdir(TRACE)


def busy():
    """processor time so far, in ms, by program"""
    out = {}
    for d in glob.glob("/proc/[0-9]*"):
        t = soft(d + "/stat")
        if not t: continue
        name = t[t.index("(") + 1:t.rindex(")")]; f = t[t.rindex(")") + 2:].split()
        if name in ("bun", "node", "MainThread", "bun-server"): name = "server: " + (re.findall(r"[\w-]*(?:server|gateway|agent)[\w-]*", soft(d + "/cmdline")) or [name])[-1]
        out[d[6:]] = ("kernel workers" if name.startswith("kworker") else name, (int(f[11]) + int(f[12])) * 10)
    return out


def used(before, after):
    """processor ms by program between two looks; a process that is new counts from its start"""
    out = {}
    for pid, (name, t) in after.items():
        d = t - before.get(pid, ("", 0))[1]
        if d > 0: out[name] = out.get(name, 0) + d
    return dict(sorted(out.items(), key=lambda x: -x[1])[:8])


class Desktop:
    def __init__(self, uid, out):
        self.uid, self.out, self.screen, self.input = uid, out, Screen(), Input(); self.surface_of = {}
        self.ipc_path = next(p for p in sorted(glob.glob(f"/run/user/{uid}/wayfire*.socket")))
        size = self.page("shell:panel", "return [screen.width, screen.height]"); self.w, self.h = size
    def ipc(self, method, data=None):
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(10); s.connect(self.ipc_path); b = json.dumps({"method": method, "data": data or {}}).encode(); s.sendall(struct.pack("<I", len(b)) + b); f = s.makefile("rb"); return json.loads(f.read(struct.unpack("<I", f.read(4))[0]))
    def views(self): return self.ipc("appmage/list-views")["views"]
    def cli(self, *args, timeout=25):
        p = subprocess.run(["os-cfg", *args, "--uid", str(self.uid)], capture_output=True, text=True, timeout=timeout)
        if p.returncode: raise RuntimeError(f"os-cfg {args[0]} {args[1]}: " + (p.stderr or p.stdout).strip()[:200])
        return p.stdout
    def page(self, surface, code):
        with tempfile.NamedTemporaryFile("w", suffix=".js") as f: f.write(code); f.flush(); return json.loads(self.cli("ui", "eval", f.name, "--surface", surface))
    def surface(self, app, wait=15):
        end = time.monotonic() + wait
        while time.monotonic() < end:
            for s in json.loads(self.cli("ui", "surfaces")):
                if s.get("appId") == app and s.get("readinessPhase", "ready") == "ready": return s.get("instanceId") or s["surface"]
            time.sleep(.3)
        raise RuntimeError(f"{app}: its page never became ready")
    def place(self, surface, find):
        """the middle of an element, as fractions of the screen; `find` is JavaScript that gives the element. Full-screen surfaces and the top panel only."""
        r = self.page(surface, f"const e={find};if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,innerHeight]")
        if not r or not r[2]: raise LookupError("not on the screen: " + find[:80])
        # An overlay may begin below the top panel: its own zero is then that much further down on the screen.
        top = 0 if surface == "shell:panel" else self.h - r[3]
        return r[0] / self.w, (r[1] + top) / self.h

    def do(self, action, kind, act, limit=2.5, quiet=True, **extra):
        """one measured input; act sends it and returns its time"""
        rests = self.screen.rest() if quiet else True; before = busy(); wall = time.time() - time.monotonic(); at = act(); end = at + limit
        while time.monotonic() < end:
            time.sleep(.1); t = [x for x in self.screen.read() if x > at]
            if t and time.monotonic() - t[-1] > QUIET + .1: break
        stop = time.monotonic(); load = used(before, busy())
        row = {"action": action, "kind": kind, **reaction(self.screen.times, at, stop), "busyMs": load, "at": round((at + wall) * 1000), **extra}
        if not rests: row["screenNeverRests"] = True; row["reactionMs"] = None
        self.write(row); return row
    def aside(self, yes):
        """other people's windows out of the way, and back again; they are never closed"""
        if yes: self.moved = [v["id"] for v in self.views() if not v.get("minimized") and str(v.get("appId") or v.get("app-id") or "") != "com.appmage.shell.desktop"]
        for i in self.moved: self.ipc("wm-actions/set-minimized", {"view_id": i, "state": yes})
        time.sleep(1)
        if yes: self.write({"aside": len(self.moved)})
    def write(self, row):
        with open(self.out, "a") as f: f.write(json.dumps(row) + "\n")
    def stations(self, surface="shell:system_overlay"):
        """our pages' own marks of every panel they showed"""
        for e in self.page(surface, "return (window.__osOpenTimings||[]).filter(e=>e.kind==='surface')"): self.write({"station": e})

    def window(self, app, gone=None, wait=15):
        end = time.monotonic() + wait
        while time.monotonic() < end:
            for v in self.views():
                if app in json.dumps(v) and v["id"] not in (gone or ()): return v
            time.sleep(.01)
        raise RuntimeError(f"{app}: no window")
    def box(self, app): v = self.window(app); return tuple(v[k] for k in ("x", "y", "width", "height"))
    def type(self, text):
        for c in text: self.input.key({" ": "SPACE", "/": "SLASH", ":": "LEFTSHIFT+SEMICOLON"}.get(c, c.upper())); time.sleep(.03)
    def start(self, name, how):
        """from Enter in the launcher to the window and to the app's own 'ready and drawn'"""
        app = APPS[name]; old = {v["id"] for v in self.views()}; self.input.key("LEFTMETA+R"); time.sleep(.7); self.type(name); time.sleep(1.2); seen = {}
        def act():
            at = self.input.key("ENTER")
            try: self.window(app, old); seen["windowMs"] = round((time.monotonic() - at) * 1000)
            except RuntimeError as e: seen["error"] = str(e)
            return at
        row = self.do(f"start {name}", how, act, 12, quiet=False)
        if "error" in seen: self.write({"error": seen["error"], "action": f"start {name}"}); self.input.key("ESC"); return None
        surface = self.surface(app); marks = self.page(surface, "return (window.__osOpenTimings||[]).filter(e=>e.kind!=='surface').slice(-3)"); t = [m["paintedAt"] - row["at"] for m in marks if m.get("paintedAt", 0) > row["at"]]
        self.write({"action": f"start {name}", "kind": how, "appReady": True, "reactionMs": seen["windowMs"], "doneMs": min(t) if t else None, "longestGapMs": None}); return self.window(app)
    def close(self, name):
        app = APPS[name]
        for v in [v for v in self.views() if app in json.dumps(v)]:
            if v["id"] in self.before: continue
            try: self.page(self.surface(app, 3), "setTimeout(()=>(window.__appRequestClose?window.__appRequestClose():window.close()),100);return 1")
            except RuntimeError: pass
        end = time.monotonic() + 6
        while time.monotonic() < end and any(app in json.dumps(v) and v["id"] not in self.before for v in self.views()): time.sleep(.2)
    def drag(self, start, way, steps=70):
        """press, move in small steps, let go"""
        self.input.move(*start); time.sleep(.2); self.input._send(self.input.mouse, (EV_KEY, LEFT, 1)); at = time.monotonic()
        for i in range(1, steps + 1): self.input.move(start[0] + way[0] * i / steps, start[1] + way[1] * i / steps); time.sleep(.012)
        self.input._send(self.input.mouse, (EV_KEY, LEFT, 0)); return at


class Load(http.server.BaseHTTPRequestHandler):
    """`--load`: the Browser shows an ordinary page in the left half, and a download writes 8 MB a second to the home folder"""
    PORT, RATE = 7913, 8 << 20
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/file":
            self.send_response(200); self.send_header("Content-Length", str(1 << 30)); self.end_headers(); piece = os.urandom(1 << 20); at = time.monotonic()
            try:
                for i in range(1024): self.wfile.write(piece); time.sleep(max(0, at + (i + 1) * len(piece) / Load.RATE - time.monotonic()))
            except OSError: self.close_connection = True
            return
        text = "<p>" + "An ordinary page with some text, like an article. " * 12 + "</p>"
        body = ("<!doctype html><meta charset=utf-8><title>An ordinary page</title><style>body{font:17px/1.6 sans-serif;max-width:60ch;margin:40px auto}</style><h1>An ordinary page</h1>" + text * 30).encode()
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    @classmethod
    def begin(cls, d):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", cls.PORT), cls); threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        user = pwd.getpwuid(d.uid); cls.file = f"{user.pw_dir}/.cache/desktop-latency.part"; v = d.start("Browser", "warm start")
        if v is None: raise RuntimeError("the Browser did not open; nothing was measured under load")
        time.sleep(3); d.input.key("LEFTCTRL+L"); time.sleep(.5); d.type(f"localhost:{cls.PORT}/page"); d.input.key("ENTER"); time.sleep(3)
        d.ipc("appmage/set-view-geometry", {"id": v["id"], "x": 10, "y": 50, "width": int(d.w * .45), "height": int(d.h * .8)}); d.before = {v["id"] for v in d.views()}; d.loaded = v["id"]
        cls.curl = subprocess.Popen(["sh", "-c", f"while curl -sf -o '{cls.file}' http://127.0.0.1:{cls.PORT}/file; do :; done"], user=d.uid, group=user.pw_gid, start_new_session=True); time.sleep(2)
        if not os.path.exists(cls.file): raise RuntimeError("the download did not start; nothing was measured under load")
    @classmethod
    def end(cls, d):
        if getattr(cls, "curl", None): os.killpg(cls.curl.pid, 15); cls.curl.wait()
        if getattr(cls, "file", None) and os.path.exists(cls.file): os.unlink(cls.file)
        d.before.discard(getattr(d, "loaded", None))

# which of a page's never-ending animations still run, and whether anyone could see them
ANIMATIONS = """const t={endless:0,seen:0,outside:0,transparent:0,names:{}};for(const a of document.getAnimations()){const k=a.effect&&a.effect.getTiming?a.effect.getTiming():{};
if(a.playState!=='running'||k.iterations!==Infinity)continue;t.endless++;const e=a.effect.target;if(!e)continue;const r=e.getBoundingClientRect();
const out=!r.width||!r.height||r.right<0||r.bottom<0||r.left>innerWidth||r.top>innerHeight;let o=1;for(let p=e;p&&p.nodeType===1;p=p.parentElement){const c=getComputedStyle(p);o*=c.visibility==='hidden'?0:Number(c.opacity)}
t[out?'outside':o<.02?'transparent':'seen']++;const n=(a.animationName||'script')+(out?' (outside)':o<.02?' (transparent)':'');t.names[n]=(t.names[n]||0)+1}
return {hidden:document.hidden,...t}"""
def animations(d):
    """after the idle measurement, per page of ours: does it know that it is hidden, and what still moves?"""
    for s in json.loads(d.cli("ui", "surfaces")):
        name = s.get("instanceId") or s["surface"]
        try: d.write({"animations": d.page(name, ANIMATIONS), "surface": s.get("appId") or s["surface"]})
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as e: d.write({"animations": None, "surface": name, "why": str(e)[:120]})

def panels(d, n):
    for name, key in (("launcher", "LEFTMETA+R"), ("quick settings", "LEFTMETA+S"), ("notifications", "LEFTMETA+N"), ("shortcut sheet", "LEFTMETA+SLASH"), ("workspace overview", "LEFTMETA+W")):
        for _ in range(n):
            d.do(f"{name}: open by key", "panel", lambda: d.input.key(key))
            if name == "launcher":
                for c in "SET": d.do("launcher: type a letter", "key", lambda: d.input.key(c))
            d.do(f"{name}: close by Esc", "panel", lambda: d.input.key("ESC"))
    for name, find in (("launcher", "document.querySelector('.bi-grid-3x3-gap-fill')?.closest('button,[role=button],.os-panel-applet,div')"), ("calendar", r"[...document.querySelectorAll('*')].filter(e=>!e.children.length&&/\d{1,2}:\d\d/.test(e.textContent)).pop()"), ("quick settings", "[...document.querySelectorAll('.bi-chevron-down')].pop()")):
        at = d.place("shell:panel", find); d.input.move(*at); time.sleep(.6)
        for _ in range(n):
            d.do(f"{name}: open by click", "panel", d.input.click); d.do(f"{name}: close by Esc", "panel", lambda: d.input.key("ESC"))
    d.input.move(.5, .6); time.sleep(.5)
    for _ in range(n): d.do("desktop menu: open", "panel", lambda: d.input.click(RIGHT)); d.do("desktop menu: close by Esc", "panel", lambda: d.input.key("ESC"))
    d.stations()

def switches(d, n):
    for up, down, name in (("VOLUMEUP", "VOLUMEDOWN", "volume key"), ("BRIGHTNESSDOWN", "BRIGHTNESSUP", "brightness key")):
        for i in range(n): d.do(name, "switch", lambda: d.input.key(down if i % 2 else up)); time.sleep(.4)
        if n % 2: d.input.key(down)
        time.sleep(2.5)
    d.input.key("LEFTMETA+S"); time.sleep(1.5)
    for name, sel in (("quick settings: night light", "#toggle-night-light"), ("quick settings: volume slider", "#volume-slider"), ("quick settings: brightness slider", "#brightness-slider")):
        try: x, y = d.place("shell:system_overlay", f"document.querySelector('{sel}')")
        except LookupError as e: d.write({"error": str(e), "action": name}); continue
        for i in range(n + n % 2): step = .012 if "slider" in name and i % 2 else 0; d.input.move(x + step, y); d.do(name, "switch", d.input.click)
    d.input.key("ESC")

def apps(d, n, how):
    """each app closed -> started; with `cold` this is the first start since login"""
    for name in APPS:
        if d.only and not re.search(d.only, name) or name == "Browser" and hasattr(d, "loaded"): continue
        for _ in range(n):
            if d.start(name, how + " start") is None: break
            time.sleep(1); d.close(name)

def windows(d, n):
    for name in ("Files", "Settings"): d.start(name, "warm start"); time.sleep(1)
    for _ in range(n): d.do("switch windows: Alt+Tab", "window", lambda: d.input.key("LEFTALT+TAB"))
    for _ in range(n):
        d.do("workspace: next", "window", lambda: d.input.key("LEFTCTRL+LEFTALT+RIGHT")); d.do("workspace: back", "window", lambda: d.input.key("LEFTCTRL+LEFTALT+LEFT"))
        d.do("maximise", "window", lambda: d.input.key("LEFTMETA+UP")); d.do("restore size", "window", lambda: d.input.key("LEFTMETA+UP"))
        d.do("show desktop", "window", lambda: d.input.key("LEFTMETA+D")); d.do("show windows again", "window", lambda: d.input.key("LEFTMETA+D"))
    app = APPS["Files"]; icon = f"document.querySelector('.os-dock-icon[data-app-id=\"{app}\"]')"
    try: spot = d.place("shell:panel", icon)
    except LookupError as e: d.write({"error": str(e), "action": "dock"}); spot = None
    if spot:
        for _ in range(n):
            d.input.move(.5, .97); d.screen.rest(); d.do("dock: pointer on an icon, preview", "motion", lambda: d.input.move(*spot), 2); time.sleep(.3)
            d.do("dock: bring a running app forward", "window", d.input.click); d.do("minimise", "window", lambda: d.input.key("LEFTMETA+DOWN")); d.do("dock: bring back a minimised app", "window", d.input.click)
    page = d.surface(app)
    for i in range(n):
        s = 1 if i % 2 == 0 else -1; x, y, w, h = d.box(app)
        d.do("move a window", "motion", lambda: d.drag(((x + w * .45) / d.w, (y + 14) / d.h), (.08 * s, .05 * s)), 3)
        x, y, w, h = d.box(app)
        d.page(page, FRAMES % 2500); d.do("resize a window", "motion", lambda: d.drag(((x + w - 1) / d.w, (y + h - 1) / d.h), (-.08 * s, -.08 * s)), 3); d.write({"action": "resize a window", "pageFrames": d.page(page, GAP)})
    d.stations()
    for name in ("Files", "Settings"): d.close(name)

def inside(d, n):
    """scrolling and typing in our apps"""
    for name in ("Files", "Settings", "App Center", "Chat"):
        if d.start(name, "warm start") is None: continue
        time.sleep(2); x, y, w, h = d.box(APPS[name]); page = d.surface(APPS[name]); d.input.move((x + w * .6) / d.w, (y + h * .6) / d.h); time.sleep(.5)
        def wheel(way):
            at = time.monotonic()
            for _ in range(15): d.input.wheel(way); time.sleep(.04)
            return at
        for i in range(n): d.page(page, FRAMES % 2000); d.do(f"scroll in {name}", "motion", lambda: wheel(1 if i % 2 else -1), 3); d.write({"action": f"scroll in {name}", "pageFrames": d.page(page, GAP)})
        d.close(name)
    for name in ("Text Editor", "Assistant"):
        if d.start(name, "warm start") is None: continue
        time.sleep(2); page = d.surface(APPS[name]); r = d.page(page, "const e=[...document.querySelectorAll('textarea,[contenteditable=true],.cm-content')].filter(e=>e.getClientRects().length&&e.getBoundingClientRect().width>80).pop();if(!e)return null;e.focus();const r=e.getBoundingClientRect();return [r.x+Math.min(60,r.width/2),r.y+Math.min(16,r.height/2)]")
        if r:
            x, y, *_ = d.box(APPS[name]); d.input.move((x + r[0]) / d.w, (y + r[1]) / d.h); d.input.click(); time.sleep(.5)
            for i in range(n): d.do(f"type in {name}", "key", lambda: d.input.key("ABCDEFGHIJ"[i % 10]), 1)
            for _ in range(n): d.input.key("BACKSPACE"); time.sleep(.02)
        else: d.write({"error": "no place to type found", "action": f"type in {name}"})
        d.close(name)

PARTS = {"panels": panels, "switches": switches, "windows": windows, "inside": inside}
def main():
    a = argparse.ArgumentParser(); a.add_argument("--uid", type=int, required=True); a.add_argument("--out", required=True); a.add_argument("--rounds", type=int, default=20); a.add_argument("--parts", default="idle,panels,switches,warm,windows,inside"); a.add_argument("--only"); a.add_argument("--load", action="store_true"); o = a.parse_args()
    d = Desktop(o.uid, o.out); d.only = o.only; d.before = {v["id"] for v in d.views()}; light = {p: soft(p).strip() for p in glob.glob("/sys/class/backlight/*/brightness")}
    try:
        d.write({"screen": [d.w, d.h], "rounds": o.rounds, "parts": o.parts, "load": o.load}); d.aside(True)
        if o.load: Load.begin(d)
        for part in o.parts.split(","):
            print("part", part, flush=True)
            try:
                if part == "idle":
                    d.input.move(.5, .6); d.screen.rest(); d.screen.times.clear(); b = busy(); time.sleep(20); n = len(d.screen.read()); d.write({"idle20s": {"pictures": n, "busyMs": used(b, busy())}}); animations(d)
                elif part in ("cold", "warm"): apps(d, 1 if part == "cold" else max(1, o.rounds // 4), part)
                else: PARTS[part](d, o.rounds)
            except (RuntimeError, LookupError, OSError, ValueError, subprocess.TimeoutExpired) as e: d.write({"error": f"{type(e).__name__}: {e}"[:300], "action": part}); print("  ended early:", str(e)[:200], flush=True); d.input.key("ESC")
    finally:
        if o.load: Load.end(d)
        for name in APPS: d.close(name)
        for p, v in light.items():
            if soft(p).strip() != v: put(p, v)
        d.aside(False); d.screen.close()
    print("desktop-latency complete", flush=True)
if __name__ == "__main__": main()
