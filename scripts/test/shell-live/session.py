"""Wayfire on headless monitors and a stand-in for the session's pages, for the checks in this folder."""
import glob, http.server, json, os, socket, struct, subprocess, sys, threading, time, traceback, urllib.parse

RUN = "/tmp/xdg"
failures = 0
told = {}
cookies = set()  # what requests for pages carried


def check(ok, what):
    global failures
    sys.stdout.write(("PASS " if ok else "FAIL ") + what + "\n")
    sys.stdout.flush()
    failures += 0 if ok else 1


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


def serve(pages):
    """`pages`: path -> html, or a function giving it. A page tells the check something with tell(name, value)."""
    class Site(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            path, _, query = self.path.partition("?")
            cookies.add(self.headers.get("Cookie") or "")
            body = b""
            if path == "/tell":
                told.update((k, json.loads(v[0])) for k, v in urllib.parse.parse_qs(query).items())
            else:
                page = pages.get(path, "")
                body = (page() if callable(page) else page).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    http.server.ThreadingHTTPServer.allow_reuse_address = True
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", 7070), Site).serve_forever, daemon=True).start()


SCRIPT = "const tell = (name, value) => fetch('/tell?' + name + '=' + encodeURIComponent(JSON.stringify(value ?? null)));\n"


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


def compositor(plugins, more=""):
    os.makedirs(RUN + "/home", mode=0o700, exist_ok=True)
    os.chmod(RUN, 0o700)
    os.environ.update(XDG_RUNTIME_DIR=RUN, HOME=RUN + "/home", XDG_CONFIG_HOME=RUN + "/home/.config", WLR_BACKENDS="headless",
                      WLR_HEADLESS_OUTPUTS="1", WLR_RENDERER="pixman", GSK_RENDERER="cairo", LIBGL_ALWAYS_SOFTWARE="1",
                      WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="1", WEBKIT_DISABLE_DMABUF_RENDERER="1")
    with open(RUN + "/wf.ini", "w") as f:
        f.write(f"[core]\nplugins = ipc ipc-rules {plugins}\nbackground_color = 0 0 0 1\n\n[output:HEADLESS-1]\nmode = 1920x1080@60000\nposition = 0,0\n\n{more}")
    process = subprocess.Popen(["wayfire", "-c", RUN + "/wf.ini"], stdout=open(RUN + "/wayfire.log", "w"), stderr=subprocess.STDOUT)
    until(lambda: glob.glob(RUN + "/wayfire-*.socket"))
    os.environ["WAYLAND_DISPLAY"] = next(os.path.basename(p) for p in glob.glob(RUN + "/wayland-*") if not p.endswith(".lock"))
    return process


def shell(*mode, env=None):
    log = open(RUN + "/shell.log", "a")
    return subprocess.Popen(["/shell", *mode], stdout=log, stderr=log, env={**os.environ, **(env or {})})


def finish(process):
    global failures
    if sys.exc_info()[0]:  # called on the way out of a crash, which the exit below would hide
        traceback.print_exc()
        failures += 1
    if failures or os.environ.get("VERBOSE"):
        for name in ("shell.log", "wayfire.log"):
            sys.stdout.write(f"--- {name}\n" + "".join(open(f"{RUN}/{name}").readlines()[-400:]))
    process.terminate()
    sys.exit(1 if failures else 0)
