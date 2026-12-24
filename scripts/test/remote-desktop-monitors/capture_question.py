# Who gets the screen, and after which question: this Python program stands for any program of the person's, the recorder
# for AppMageOS's own captures. Two monitors of different sizes tell which one was shared.
import importlib.util, json, os, shutil, signal, socket, stat, subprocess, sys, threading, time, types
from gi.repository import Gio, GLib
from session import CLIENT, RUN, check, choose_main, compositor, finish, ipc, person, question_program, start, stop, until

spec = importlib.util.spec_from_file_location("media_worker", CLIENT + "/remote-sessiond/media_worker.py")
sys.modules["websockets"] = types.ModuleType("websockets")  # not used here
media_worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media_worker)
SIZES = {(1280, 720): "HEADLESS-1", (800, 600): "HEADLESS-2"}
WLR, OURS = "org.freedesktop.impl.portal.desktop.wlr", "org.freedesktop.impl.portal.desktop.appmage"


def png_size(path):
    head = open(path, "rb").read(24)
    return SIZES.get((int.from_bytes(head[16:20]), int.from_bytes(head[20:24])), "another size")


def other_program():
    """The monitor whose picture this program gets, or None."""
    portal, picture = media_worker.PortalScreenCast(), RUN + "/got.png"
    if os.path.exists(picture):
        os.unlink(picture)
    try:
        session, fd, node = portal.create_stream()
    except Exception as error:
        print("  refused:", error)
        return None
    subprocess.run(["gst-launch-1.0", "-q", "appmagepipewiresrc", f"fd={fd}", f"node-id={node}", "!", "identity", "eos-after=4", "!", "videoconvert",
                    "!", "pngenc", "snapshot=true", "!", "filesink", f"location={picture}"], pass_fds=(fd,), timeout=30, capture_output=True)
    portal.close_session(session)
    os.close(fd)
    return png_size(picture) if os.path.exists(picture) and os.path.getsize(picture) else None


def recorder(name, video="screen", seconds=2, program="/usr/bin/appmage-streamd"):
    return subprocess.Popen([program, "--record-out", f"{RUN}/{name}.mp4", "--record-video", video, "--record-encoder", "software",
                             "--record-max-seconds", str(seconds), "--record-fps", "30"], stdout=subprocess.PIPE, stderr=open(f"{RUN}/{name}.log", "w"), text=True)


def recorded(name, process, limit=40):
    """(monitor, seconds) of a recording of ours, or None."""
    try:
        process.wait(limit)
    except subprocess.TimeoutExpired:
        process.kill()
        return None
    found = subprocess.run(["gst-discoverer-1.0", "-v", f"{RUN}/{name}.mp4"], capture_output=True, text=True).stdout
    value = lambda key: next((line.split(":", 1)[1].strip() for line in found.splitlines() if line.strip().startswith(key)), "")
    if not value("Width"):
        print(open(f"{RUN}/{name}.log").read()[-1500:])
        return None
    h, m, s = value("Duration").split(":")
    return SIZES.get((int(value("Width")), int(value("Height"))), "another size"), int(h) * 3600 + int(m) * 60 + float(s)


def ours(name, video="screen"):
    begun = time.time()
    found = recorded(name, recorder(name, video))
    print(f"  {name}: {found}, {time.time() - begun:.1f} s in all")
    return found and found[0]


def website():
    """What a web page that asks for the screen gets, after the Browser's own question was answered with yes."""
    open(RUN + "/page.html", "w").write("""<script>async function go(){try{const s=await navigator.mediaDevices.getDisplayMedia({video:true});
        const v=document.createElement('video');v.srcObject=s;await v.play();document.title='got '+v.videoWidth+'x'+v.videoHeight}catch(e){document.title='failed '+e.name}}</script>""")
    open(RUN + "/page.py", "w").write(PAGE)
    env = {**os.environ, "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS": "1", "GSK_RENDERER": "cairo", "LIBGL_ALWAYS_SOFTWARE": "1"}
    said = subprocess.run([sys.executable, RUN + "/page.py"], env=env, capture_output=True, text=True, timeout=60)
    return next((line for line in said.stdout.splitlines() if line.startswith(("got", "failed"))), said.stdout + said.stderr[-1500:])


PAGE = """
import gi, os, threading, http.server
gi.require_version("Gtk", "4.0"); gi.require_version("WebKit", "6.0")
from gi.repository import Gtk, WebKit, GLib
os.chdir(os.environ["XDG_RUNTIME_DIR"])
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), http.server.SimpleHTTPRequestHandler)
threading.Thread(target=server.serve_forever, daemon=True).start()
Gtk.init(); loop = GLib.MainLoop(); window = Gtk.Window(); view = WebKit.WebView(); window.set_child(view); window.present()
settings = view.get_settings(); settings.set_enable_media_stream(True); settings.set_enable_webrtc(True); settings.set_media_playback_requires_user_gesture(False)
view.connect("permission-request", lambda _, request: (request.allow(), True)[1])
def titled(*_):
    if (view.get_title() or "").startswith(("got", "failed")): print(view.get_title(), flush=True); loop.quit()
view.connect("notify::title", titled)
view.connect("load-changed", lambda _, event: event == WebKit.LoadEvent.FINISHED and view.evaluate_javascript("go()", -1, None, None, None, None))
view.load_uri(f"http://localhost:{server.server_address[1]}/page.html")
GLib.timeout_add_seconds(40, loop.quit); loop.run()
"""


def screenshot():
    """The portal's answer to this program: (response, address of the picture)."""
    bus, loop, answer = Gio.bus_get_sync(Gio.BusType.SESSION), GLib.MainLoop(), []

    def answered(*signal):
        answer.append(signal[5].unpack())
        loop.quit()

    heard = bus.signal_subscribe(None, "org.freedesktop.portal.Request", "Response", None, None, Gio.DBusSignalFlags.NONE, answered)
    bus.call_sync("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Screenshot", "Screenshot",
                  GLib.Variant("(sa{sv})", ("", {})), None, Gio.DBusCallFlags.NONE, 5000)
    GLib.timeout_add_seconds(15, loop.quit)
    loop.run()
    bus.signal_unsubscribe(heard)
    return (answer[0][0], answer[0][1].get("uri", "")) if answer else (None, "")


choose_main("HEADLESS-1")
desk = parts = compositor([("1280x720", "0,0", "normal"), ("800x600", "1280,0", "normal")])
backend = desk[2]
# Something that moves on each monitor: a still screen sends one picture only.
for name in SIZES.values():
    start("bars", "gst-launch-1.0", "-q", "videotestsrc", "pattern=ball", "!", "video/x-raw,width=320,height=240,framerate=30/1", "!", "waylandsink", "sync=true")
views = lambda: [v for v in ipc("window-rules/list-views") if v.get("mapped") and v.get("role") == "toplevel"]
until(lambda: len(views()) == 2)
for view, output in zip(views(), ipc("window-rules/list-outputs")):
    ipc("window-rules/configure-view", {"id": view["id"], "output_id": output["id"], "geometry": {"x": 50, "y": 50, "width": 320, "height": 240}})
no, yes = {"t": "deny", "code": "NOT_ALLOWED"}, {"t": "allow", "monitor": "HEADLESS-2"}

# 1. Another program: the person decides, and chooses the monitor.
person.says = lambda question: yes
check(other_program() == "HEADLESS-2", "with a yes another program gets the monitor the person chose")
check(len(person.asked) == 1 and person.asked[0]["what"] == "share" and person.asked[0]["program"].startswith("python3"), f"the question names the program ({person.asked})")
check(other_program() == "HEADLESS-2" and len(person.asked) == 2, "the next time it is asked again")
for answer, what in ((no, "a no"), (None, "no answer"), ("nonsense", "nonsense"), ({"t": "allow", "monitor": "HEADLESS-9"}, "a monitor that is not there"),
                     ({"t": "allow"}, "a yes without a monitor"), ({}, "an empty answer")):
    person.says = lambda question: answer
    check(other_program() is None, f"with {what} it gets nothing")

# Many questions in one sign-in: the program that asks stays idle between them, and a question whose program is gone goes away at once.
person.says = lambda question: no
portal = media_worker.PortalScreenCast()
for turn in range(150):
    try:
        portal.create_stream()
    except Exception:
        pass
used = lambda: sum(int(n) for n in open(f"/proc/{backend.pid}/stat").read().rsplit(")", 1)[1].split()[11:13]) / os.sysconf("SC_CLK_TCK")
time.sleep(1)
before = used()
time.sleep(5)
check(used() - before < 0.5, f"after 150 questions the program that asks is idle ({used() - before:.1f} s of processor time in 5 s)")
gone, person.asked[:] = [], []


def wait_for_the_end(question):
    person.client.settimeout(20)
    try:
        gone.append(time.time() if person.client.recv(1) == b"" else None)
    except TimeoutError:
        gone.append(None)


person.says = wait_for_the_end
asking = subprocess.Popen([sys.executable, "-c", f"""import importlib.util, sys, types
sys.modules["websockets"] = types.ModuleType("websockets")
spec = importlib.util.spec_from_file_location("media_worker", {CLIENT + "/remote-sessiond/media_worker.py"!r})
worker = importlib.util.module_from_spec(spec); spec.loader.exec_module(worker); worker.PortalScreenCast().create_stream()"""])
check(until(lambda: person.asked), "a program asks once more")
time.sleep(1)
asking.kill()
ended = time.time()
until(lambda: gone, 21)
check(bool(gone and gone[0]) and gone[0] - ended < 2, f"its question goes away when it ends ({gone and gone[0] and round(gone[0] - ended, 1)} s)")
person.asked[:] = []

# 2. Our own captures: no question, the monitor they name.
person.says, person.asked[:] = (lambda question: no), []
check(ours("main") == "HEADLESS-1", "our recording shows the main monitor")
check(ours("second", "screen:HEADLESS-2") == "HEADLESS-2", "our recording shows the monitor it names")
check(person.asked == [], "nobody is asked about our own captures")

# 3. Pretending to be ours.
os.makedirs(RUN + "/appmage/capture-requests", exist_ok=True)
os.makedirs(RUN + "/appmage/capture-offers", exist_ok=True)
json.dump({"type": "output", "name": "HEADLESS-2"}, open(RUN + "/appmage/capture-requests/0-1.json", "w"))
offer = socket.socket(socket.AF_UNIX)
offer.bind(RUN + "/appmage/capture-offers/1-0.sock")
offer.listen()


def offers():
    while True:
        try:
            client = offer.accept()[0]
            client.sendall(b'{"type": "output", "name": "HEADLESS-2"}\n')
            client.close()
        except OSError:
            return


threading.Thread(target=offers, daemon=True).start()
os.environ["APPMAGE_STREAMD"] = "/usr/bin/appmage-streamd"
check(other_program() is None and len(person.asked) == 1, "a target it names itself doesn't get a program past the question")
call = lambda bus, method, signature, *arguments: subprocess.run(["busctl", "--user", "call", bus, "/org/freedesktop/portal/desktop",
    "org.freedesktop.impl.portal.ScreenCast", method, signature, *arguments], capture_output=True, text=True).stdout.strip()
call(WLR, "CreateSession", "oosa{sv}", "/a/r", "/a/s", "", "0")
check(call(WLR, "SelectSources", "oosa{sv}", "/a/r2", "/a/s", "", "1", "types", "u", "1").startswith("ua{sv} 1"), "the wlr backend's chooser doesn't take its word either")
handle = "/org/freedesktop/portal/desktop/request/1_1/t"
check(call(OURS, "CreateSession", "oosa{sv}", handle, "/org/freedesktop/portal/desktop/session/1_1/t", "", "0").startswith("ua{sv} 2"), "only the portal may use our backend")
check(ours("besides", "screen:HEADLESS-1") == "HEADLESS-1", "our own recording isn't misled by it")
offer.close()
shutil.copy("/usr/bin/appmage-streamd", RUN + "/appmage-streamd")
found = recorded("copy", recorder("copy", program=RUN + "/appmage-streamd"))
check(not found and len(person.asked) == 2, f"a copy of our program, with the same bytes, is another program ({found}, {len(person.asked)})")
person.asked[:] = []
for turn in range(3):
    both = [recorder(f"both{turn}-{name}", "screen:" + name) for name in SIZES.values()]
    found = [recorded(f"both{turn}-{name}", process) for name, process in zip(SIZES.values(), both)]
    check([f and f[0] for f in found] == list(SIZES.values()), f"two recordings that start together each show their own monitor ({found})")

# 4. A picture.
person.says, person.asked[:] = (lambda question: no), []
code, address = screenshot()
check(code == 1 and not address and not os.path.exists("/tmp/out.png"), f"with a no a program gets no picture ({code}, {address})")
check([q["what"] for q in person.asked] == ["picture"], f"it was asked about a picture ({person.asked})")
person.says = lambda question: yes
code, address = screenshot()
file = address.removeprefix("file://")
check(bool(file) and png_size(file) == "HEADLESS-2", f"with a yes it gets the chosen monitor's picture ({code}, {address})")
check(bool(file) and [stat.S_IMODE(os.stat(p).st_mode) for p in (os.path.dirname(file), file)] == [0o700, 0o600], "which is the person's alone")
check(screenshot()[1] not in ("", address) and not os.path.exists("/tmp/out.png"), "and the next picture has another name")

# A website: the Browser's question names the site, this one the program, so for now two questions for one share.
person.asked[:] = []


def wlr_runs():
    """The wlr backend ends itself on any PipeWire error; the service manager starts it again, and so does this."""
    if parts[1].poll() is not None:
        print("  the wlr backend ended and is started again")
        parts[1] = start("xdpw", "/usr/lib/xdg-desktop-portal-wlr", "-r")
        until(lambda: subprocess.run(["busctl", "--user", "status", WLR], capture_output=True).returncode == 0, 10)


found = website()
# Whether the page then plays the picture depends on WebKit and its GStreamer parts, not on this.
check([q["what"] for q in person.asked] == ["share"], f"a website's request arrives here too, once ({found}, {person.asked})")
wlr_runs()
person.says = lambda question: no
found = website()
wlr_runs()
check(found.startswith("failed") and len(person.asked) == 2, f"and after a no it gets nothing ({found})")

# 5. An open question holds nothing up.
answered = threading.Event()
person.says = lambda question: answered.wait(30) and no
running = recorder("meanwhile", seconds=6)
time.sleep(2)
got = []
waiting = threading.Thread(target=lambda: got.append(other_program()))
waiting.start()
check(ours("during") == "HEADLESS-1", "our recording starts while a question is open")
found = recorded("meanwhile", running)
check(bool(found) and found[1] > 5, f"a recording that runs goes on meanwhile ({found})")
answered.set()
waiting.join(40)
check(got == [None], "and the question's answer still counts")

# 6. Without the question's program: ours go on, nobody else gets the screen.
person.says = lambda question: yes
running = recorder("crash", seconds=8)
time.sleep(4)
backend.send_signal(signal.SIGKILL)
stop(backend)
check(ours("without") == "HEADLESS-1", "our recording starts when the question can't run")
found = recorded("crash", running)
check(bool(found) and found[1] > 7, f"and one that ran goes on ({found})")
check(other_program() is None, "another program gets nothing then")
backend = question_program()
check(other_program() == "HEADLESS-2", "once it runs again, a yes counts again")
check(ours("again") == "HEADLESS-1", "and our recording goes the usual way")
backend.send_signal(signal.SIGSTOP)
check(ours("hanging") == "HEADLESS-1", "our recording starts when the question hangs")
backend.send_signal(signal.SIGCONT)
person.server.shutdown(socket.SHUT_RDWR)
person.server.close()
check(other_program() is None, "without the session server another program gets nothing")
check(ours("last") == "HEADLESS-1", "and our recording still starts")
nodes = lambda: subprocess.run(["pw-cli", "ls", "Node"], capture_output=True, text=True).stdout.count('"xdg-desktop-portal-wlr"')
check(until(lambda: nodes() == 0, 5), f"no capture is left open ({nodes()})")
finish()
