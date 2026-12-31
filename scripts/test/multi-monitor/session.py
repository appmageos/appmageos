# Shared by the checks headless.sh runs inside the shell builder: Wayfire on headless outputs, the real shell, stand-in pages.
import glob, http.server, json, os, shutil, socket, struct, subprocess, sys, threading, time, traceback, urllib.parse, zlib

RUN = "/tmp/xdg"
os.makedirs(RUN + "/home", mode=0o700, exist_ok=True)
os.chmod(RUN, 0o700)
os.environ.update(XDG_RUNTIME_DIR=RUN, HOME=RUN + "/home", XDG_CONFIG_HOME=RUN + "/home/.config", WLR_BACKENDS="headless",
                  WLR_RENDERER="pixman", GSK_RENDERER="cairo", LIBGL_ALWAYS_SOFTWARE="1",
                  WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="1", WEBKIT_DISABLE_DMABUF_RENDERER="1")
SETTINGS = os.environ["XDG_CONFIG_HOME"] + "/desktop-config/display.json"
GREEN = (20, 160, 60)
# As in the image (/etc/skel). Without it GTK has no text resolution here and WebKit gives every page a width of 0.
os.makedirs(os.environ["HOME"] + "/.config/gtk-4.0", exist_ok=True)
open(os.environ["HOME"] + "/.config/gtk-4.0/settings.ini", "w").write("[Settings]\ngtk-xft-dpi=98304\n")
failures = 0
routes = {}  # path -> function(query) giving (content type, body), set by a check


def check(ok, what):
    global failures
    sys.stdout.write(("PASS " if ok else "FAIL ") + what + "\n")
    sys.stdout.flush()
    failures += 0 if ok else 1


def png(width, height, colour):
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = (b"\0" + bytes(colour) * width) * height
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


PAGE = """<!doctype html><body style="margin:0;height:100vh;background:url('/wall.png') center/cover"><script>
window.Logger = class { warn(...a) { fetch('/log?' + encodeURIComponent(JSON.stringify(a))); } info() {} error() {} };
</script><script type="module">
import { OutputBackdrops } from "/client/OutputBackdrops.js";
new OutputBackdrops({ onChange: () => fetch('/changed') }).show("url('/wall.png') center/cover no-repeat");
if (location.pathname === "/lock") setInterval(async () => {
  if ((await (await fetch('/unlock')).text()) === "yes") window.webkit.messageHandlers.lock.postMessage(JSON.stringify({ action: "unlock" }));
}, 200);
</script></body>"""


# A page's module that uses the shared package: what the shell's modules here take from it is in this one file.
IMPORTS = """<script type="importmap">{ "imports": { "@appmage/app-sdk/hosting": "/core/LaunchParameters.js" } }</script>"""
CLIENTS = {"/client/": "desktop-shell/src", "/core/": "system-ui-server/src/client", "/components/": "system-ui-server/src/client"}


class Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        kind, body = "text/html", PAGE.encode()
        if path in routes:
            kind, body = routes[path](urllib.parse.parse_qs(self.path.partition("?")[2]))
        elif path == "/wall.png":
            kind, body = "image/png", png(640, 360, GREEN)
        elif client := next((folder for start, folder in CLIENTS.items() if path.startswith(start)), None):
            kind = "text/javascript"
            body = open(f"/workspace/subsystems/web-runtime/apps/{client}" + os.path.normpath(path), "rb").read()
        elif path == "/log":
            sys.stderr.write("page: " + self.path + "\n")
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def ipc(method, data=None):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(10)
    s.connect(glob.glob(RUN + "/wayfire-*.socket")[0])
    p = json.dumps({"method": method, "data": data or {}}).encode()
    s.sendall(struct.pack("<I", len(p)) + p)
    n = struct.unpack("<I", s.recv(4))[0]
    b = b""
    while len(b) < n:
        b += s.recv(n - len(b))
    s.close()
    return json.loads(b)


def surfaces():
    """Per output: [(namespace, layer, width, height)] of the shell's layer surfaces."""
    found = {o["name"]: [] for o in ipc("window-rules/list-outputs")}
    for v in ipc("window-rules/list-views"):
        if v.get("mapped") and v.get("layer") in ("background", "overlay", "lock", "top", "bottom") and v["output-name"] in found:
            found[v["output-name"]].append((v["app-id"], v["layer"], v["geometry"]["width"], v["geometry"]["height"]))
    return found


def boxes(output):
    """The shell's layer surfaces on an output: [(layer, x, y, width, height)] in its logical pixels."""
    return [(v["layer"], *(round(v["geometry"][key]) for key in ("x", "y", "width", "height"))) for v in ipc("window-rules/list-views")
            if v.get("mapped") and v["output-name"] == output and v.get("layer") in ("background", "overlay", "lock", "top", "bottom")]


def until(test, seconds=25):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if test():
                return True
        except (KeyError, IndexError):
            pass
        time.sleep(0.2)
    return False


def backdrop(output, size, layer):
    return lambda: any(n == "appmage-backdrop" and l == layer and (w, h) == size for n, l, w, h in surfaces().get(output, []))


def colour(output, at=None):
    """The colour of one pixel of what is really on the monitor: the middle, or `at` (x, y)."""
    subprocess.run(["grim", "-t", "ppm", "-o", output, RUN + "/shot.ppm"], check=True)
    data = open(RUN + "/shot.ppm", "rb").read()
    _, size, _, pixels = data.split(b"\n", 3)
    w, h = map(int, size.split())
    x, y = at or (w // 2, h // 2)
    at = (y * w + x) * 3
    return tuple(pixels[at:at + 3])


def shows(output, wanted, what):
    if shutil.which("grim"):
        ok = until(lambda: all(abs(a - b) < 12 for a, b in zip(colour(output), wanted)), 20)
        check(ok, f"{what}: {output} shows the wallpaper (read {colour(output)})")
    else:
        sys.stdout.write(f"SKIP {what}: no grim to read {output}'s pixels\n")


def memory(pid):
    """Proportional memory of the shell and its web processes, in MB: (shell, web)."""
    children = subprocess.run(["ps", "-eo", "pid,comm"], capture_output=True, text=True).stdout
    pss = lambda p: int(next(l for l in open(f"/proc/{p}/smaps_rollup") if l.startswith("Pss:")).split()[1]) / 1024
    web = [int(l.split()[0]) for l in children.splitlines() if "WebKitWebProces" in l]
    return pss(pid), sum(pss(p) for p in web)


def settled(pid):
    """Memory once it stopped moving: the shell prepares a spare page some seconds after it starts."""
    time.sleep(20)
    last = memory(pid)
    for _ in range(10):
        time.sleep(3)
        now = memory(pid)
        if abs(now[0] - last[0]) + abs(now[1] - last[1]) < 1:
            break
        last = now
    return now


def start(mode):
    log = open(RUN + "/shell.log", "a")
    return subprocess.Popen(["/shell", *mode], stdout=log, stderr=log)


def add_output(width, height):
    before = set(surfaces())
    ipc("wayfire/create-headless-output", {"width": width, "height": height})
    return next(iter(set(surfaces()) - before))


def compositor(outputs, plugins="ipc ipc-rules", more=""):
    """Wayfire with these outputs from the start: [(mode, position, scale)], named HEADLESS-1, HEADLESS-2, ..."""
    http.server.ThreadingHTTPServer.allow_reuse_address = True
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", 7070), Site).serve_forever, daemon=True).start()
    os.environ["WLR_HEADLESS_OUTPUTS"] = str(len(outputs))
    with open(RUN + "/wf.ini", "w") as f:
        f.write(f"[core]\nplugins = {plugins}\nbackground_color = 0 0 0 1\n")
        for i, (mode, position, scale) in enumerate(outputs, 1):
            f.write(f"\n[output:HEADLESS-{i}]\nmode = {mode}@60000\nposition = {position}\nscale = {scale}\n")
        f.write(more)
    process = subprocess.Popen(["wayfire", "-c", RUN + "/wf.ini"], stdout=open(RUN + "/wayfire.log", "w"), stderr=subprocess.STDOUT)
    until(lambda: glob.glob(RUN + "/wayfire-*.socket"))
    os.environ["WAYLAND_DISPLAY"] = next(os.path.basename(p) for p in glob.glob(RUN + "/wayland-*") if not p.endswith(".lock"))
    return process


def finish(process):
    """Prints the logs of a failed run, stops the compositor and ends with the result."""
    global failures
    if sys.exc_info()[0]:  # called on the way out of a crash, which the exit below would hide
        traceback.print_exc()
        failures += 1
    if failures or os.environ.get("VERBOSE"):
        for name in filter(lambda log: os.path.exists(f"{RUN}/{log}"), ("shell.log", "wayfire.log")):
            sys.stdout.write(f"--- {name}\n" + "".join(open(f"{RUN}/{name}").readlines()[-60:]))
    process.terminate()
    sys.exit(1 if failures else 0)
