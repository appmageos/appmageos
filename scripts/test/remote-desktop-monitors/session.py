# What the tests in this folder share: a compositor, the portal, PipeWire, the input broker's program and the address a
# worker connects to.
import atexit, base64, glob, hashlib, json, os, shutil, signal, socket, struct, subprocess, sys, threading, time

RUN = "/tmp/xdg"
SESSION = "/run/appmage/remote-sessions/test"
CLIENT = "/workspace/subsystems/web-runtime"
SETTINGS = RUN + "/home/.config/desktop-config/display.json"
os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
os.makedirs(SESSION, exist_ok=True)
os.makedirs(RUN + "/gst", exist_ok=True)
os.chmod(RUN, 0o700)
os.environ.update(XDG_RUNTIME_DIR=RUN, HOME=RUN + "/home", XDG_CONFIG_HOME=RUN + "/home/.config", XDG_CURRENT_DESKTOP="wlroots",
                  WLR_BACKENDS="headless", WLR_RENDERER="pixman", GST_PLUGIN_PATH=RUN + "/gst", GST_REGISTRY=RUN + "/gst/registry",
                  XDG_CACHE_HOME=RUN + "/home/.cache")
INPUTD = os.environ.get("INPUTD_BINARY") or RUN + "/appmage-remote-inputd"
os.environ["APPMAGE_REMOTE_INPUTD"] = INPUTD
failures = 0
finished = False
running = []
# The rules the image ships for programs that use PipeWire; PIPEWIRE_RULE is another version of the one for video.
os.makedirs(RUN + "/home/.config/pipewire/client.conf.d", exist_ok=True)
for rule in glob.glob("/workspace/mkosi.extra/usr/share/pipewire/client.conf.d/*.conf"):
    shutil.copy(os.environ.get("PIPEWIRE_RULE") or rule, RUN + "/home/.config/pipewire/client.conf.d/" + os.path.basename(rule))
# The portal's parts under test, and a stand-in for the desktop's dialogs, without which there is no Screenshot portal.
os.makedirs(RUN + "/portals", exist_ok=True)
os.symlink("/workspace/mkosi.extra/usr/share/xdg-desktop-portal/portals/appmage.portal", RUN + "/portals/appmage.portal")
os.symlink("/usr/share/xdg-desktop-portal/portals/wlr.portal", RUN + "/portals/wlr.portal")
open(RUN + "/portals/dialogs.portal", "w").write("[portal]\nDBusName=org.example.dialogs\nInterfaces=org.freedesktop.impl.portal.Access;\n")
os.environ["XDG_DESKTOP_PORTAL_DIR"] = RUN + "/portals"
# Only the screen capture part of the portal; the rest wants a desktop.
open(RUN + "/portals/portals.conf", "w").write(
    "[preferred]\ndefault=none\norg.freedesktop.impl.portal.ScreenCast=appmage\norg.freedesktop.impl.portal.Screenshot=appmage\norg.freedesktop.impl.portal.Access=dialogs\n")


def check(ok, what):
    global failures
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    failures += 0 if ok else 1


@atexit.register
def end():
    for process in list(running):
        stop(process)
    if failures or not finished or os.environ.get("VERBOSE"):
        for name in ("streamd", "inputd", "xdpw", "question", "portal", "wayfire"):
            if os.path.exists(f"{RUN}/{name}.log"):
                print(f"--- {name}\n" + "".join(open(f"{RUN}/{name}.log").readlines()[-30:]))


def start(name, *command):
    process = subprocess.Popen(command, stdout=open(f"{RUN}/{name}.log", "a"), stderr=subprocess.STDOUT)
    running.append(process)
    return process


def stop(process):
    process.terminate()
    try:
        process.wait(5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    running.remove(process)


def until(test, seconds=15):
    end = time.time() + seconds
    while time.time() < end:
        if test():
            return True
        time.sleep(0.1)
    return False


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


def cursor():
    pos = ipc("window-rules/get_cursor_position")["pos"]
    return round(pos["x"]), round(pos["y"])


class Signaling:
    """The address a worker connects to: keeps what it says, and says things to it."""

    def __init__(self):
        self.said = []
        self.heard = lambda message: None
        self.client = None
        self.patience = None  # seconds of silence after which it cuts a connection, as proxies do
        self.server = socket.create_server(("127.0.0.1", 4036))
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            client, _ = self.server.accept()
            threading.Thread(target=self.talk, args=(client,), daemon=True).start()

    def talk(self, client):
        f = client.makefile("rb")
        key = ""
        while (line := f.readline().strip()):
            if line.lower().startswith(b"sec-websocket-key:"):
                key = line.split(b":", 1)[1].strip().decode()
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        client.sendall(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode())
        self.client = client
        client.settimeout(self.patience)
        while len(head := self.next(f, client)) == 2:
            size = head[1] & 127
            if size > 125:
                size = struct.unpack(">H" if size == 126 else ">Q", f.read(2 if size == 126 else 8))[0]
            mask = f.read(4)
            body = bytes(b ^ mask[i % 4] for i, b in enumerate(f.read(size)))
            if head[0] & 15 == 1:
                self.said.append(json.loads(body))
                self.heard(self.said[-1])

    @staticmethod
    def next(f, client):
        try:
            return f.read(2)
        except TimeoutError:
            client.shutdown(socket.SHUT_RDWR)
            return b""

    def say(self, message):
        body = json.dumps(message).encode()
        try:
            self.client.sendall(bytes([0x81, 126]) + struct.pack(">H", len(body)) + body)
        except OSError:
            pass  # the viewer still talks for a moment after a hang-up

    def hang_up(self):
        self.client.shutdown(socket.SHUT_RDWR)

    def last(self, kind):
        return next((m for m in reversed(self.said) if m["type"] == kind), None)


class Person:
    """Stands in for the session server's question about the screen (system-ui-server, ScreenShare.js): answers what `says`
    returns, as text, and keeps the questions. `says` of None: hangs up without an answer."""

    def __init__(self, says=lambda question: {"t": "allow", "monitor": "HEADLESS-1"}):
        self.says, self.asked = says, []
        path = RUN + "/appmage-screen-share/question.sock"
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        if os.path.exists(path):
            os.unlink(path)
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(path)
        self.server.listen()
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            client, _ = self.server.accept()
            threading.Thread(target=self.talk, args=(client,), daemon=True).start()

    def talk(self, client):
        with client:
            question = json.loads(client.makefile().readline())
            self.client = client  # of the latest question
            self.asked.append(question)
            answer = self.says(question)
            if answer is not None:
                client.sendall(((answer if isinstance(answer, str) else json.dumps(answer)) + "\n").encode())


def question_program():
    process = start("question", "/usr/bin/appmage-streamd", "--capture-portal")
    until(lambda: subprocess.run(["busctl", "--user", "status", "org.freedesktop.impl.portal.desktop.appmage"], capture_output=True).returncode == 0, 10)
    return process


def in_wayfire(transform):
    """Wayfire writes 90_flipped where Wayland says flipped-90."""
    return "_".join(reversed(transform.split("-")))


def compositor(outputs, plugins="ipc ipc-rules appmage-a11y"):
    for old in glob.glob(RUN + "/way*"):
        os.unlink(old)
    os.environ["WLR_HEADLESS_OUTPUTS"] = str(len(outputs))
    with open(RUN + "/wf.ini", "w") as f:
        f.write(f"[core]\nplugins = {plugins}\nxwayland = false\n")
        for i, (mode, position, transform) in enumerate(outputs, 1):
            f.write(f"\n[output:HEADLESS-{i}]\nmode = {mode}@60000\nposition = {position}\ntransform = {in_wayfire(transform)}\n")
    process = start("wayfire", "wayfire", "-c", RUN + "/wf.ini")
    until(lambda: glob.glob(RUN + "/wayfire-*.socket"))
    os.environ["WAYLAND_DISPLAY"] = next(os.path.basename(p) for p in glob.glob(RUN + "/wayland-*") if not p.endswith(".lock"))
    backend = start("xdpw", "/usr/lib/xdg-desktop-portal-wlr", "-r")
    # A portal that starts before its backend has no ScreenCast at all.
    subprocess.run(["gdbus", "wait", "--session", "--timeout", "30", "org.freedesktop.impl.portal.desktop.wlr"], check=True)
    return [process, backend, question_program(), start("portal", "/usr/lib/xdg-desktop-portal", "-r")]


def choose_main(name):
    json.dump({"mainMonitor": name}, open(SETTINGS, "w"))


subprocess.run(["sh", "-c", f"cc -O2 -fPIC -shared {CLIENT}/remote-capture/gst_appmage_pipewire_src.c -o {RUN}/gst/libgstappmagepipewire.so "
                "$(pkg-config --cflags --libs gstreamer-1.0 gstreamer-base-1.0 gstreamer-video-1.0 libpipewire-0.3)"], check=True)
# The magnifier plugin: the worker has it repaint a still screen. PLUGINS names more of ours.
os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-a11y {os.environ.get('PLUGINS', '')} >/dev/null"], check=True)
if not os.environ.get("INPUTD_BINARY"):
    subprocess.run(["/workspace/scripts/build-remote-input.sh", INPUTD], check=True)
media_servers = [start("pipewire", "pipewire"), start("wireplumber", "wireplumber"), start("pipewire-pulse", "pipewire-pulse")]
until(lambda: os.path.exists(RUN + "/pulse/native"))
signaling = Signaling()
json.dump({"sessionId": "test", "agentManagerUrl": "http://127.0.0.1:4036", "signalingToken": "t", "mode": "shadow", "waylandDisplay": "wayland-1"},
          open(SESSION + "/descriptor.json", "w"))


def worker():
    signaling.said.clear()
    process = start("streamd", "/streamd", "--session-id", "test")
    until(lambda: signaling.last("worker-ready"), 20)
    return process


def shared():
    try:
        return json.load(open(RUN + "/appmage/capture-chooser.json"))["chosen"].split(" ")[1]
    except (OSError, ValueError, AttributeError, IndexError):
        return None


class Viewer:
    """viewer.py: what it says goes to the worker, and the other way round."""

    def __init__(self):
        self.packets, self.state, self.picture = 0, None, None
        self.process = subprocess.Popen([sys.executable, os.path.dirname(os.path.abspath(__file__)) + "/viewer.py"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        signaling.heard = self.hear
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            message = json.loads(line)
            if message["type"] in ("state", "packets", "picture"):
                setattr(self, message["type"], message[message["type"]])
            else:
                signaling.say(message)

    def hear(self, message):
        if message["type"] in ("answer", "ice-candidate"):
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()

    def input(self, **message):
        self.process.stdin.write(json.dumps({"type": "input", "input": message}) + "\n")
        self.process.stdin.flush()

    def vanish(self):
        """Off the network without a goodbye."""
        self.process.send_signal(signal.SIGSTOP)

    def close(self):
        signaling.heard = lambda message: None
        self.process.kill()
        self.process.wait()


def finish():
    global finished
    finished = True
    sys.exit(1 if failures else 0)
person = Person()
