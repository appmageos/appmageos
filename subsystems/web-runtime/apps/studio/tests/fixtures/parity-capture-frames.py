"""Drives parity-capture.py's grab timing with stand-ins for GTK (no display needed): the screen must not be grabbed
until the window has presented PRESENTED_FRAMES new frames after the page settled. Prints one JSON result."""
import importlib.util
import json
import sys
import types

idle = []
class _Any:
    def __getattr__(self, name):
        return _Any()
    def __call__(self, *a, **k):
        return _Any()
glib = types.SimpleNamespace(SOURCE_CONTINUE=True, SOURCE_REMOVE=False, idle_add=lambda f: idle.append(f), Error=Exception)
class Application:
    def __init__(self, *a, **k):
        pass
repo = types.SimpleNamespace(Gdk=_Any(), Gio=_Any(), GLib=glib, Graphene=_Any(), Gsk=_Any(), Gtk=types.SimpleNamespace(Application=Application), WebKit=_Any())
gi = types.ModuleType("gi"); gi.require_version = lambda *a: None; gi.repository = repo
sys.modules["gi"] = gi; sys.modules["gi.repository"] = repo

spec = importlib.util.spec_from_file_location("capture", sys.argv[1])
cap = importlib.util.module_from_spec(spec); spec.loader.exec_module(cap)

grabs, events = [], []
cap.GRIM = "/usr/bin/grim"
cap.subprocess = types.SimpleNamespace(run=lambda args, **k: grabs.append(args[0]) if args[0] == cap.GRIM else None, SubprocessError=Exception)
cap.os = types.SimpleNamespace(path=cap.os.path, unlink=lambda f: None)
cap.emit = lambda event, **f: events.append(event)

class Widget:
    def __init__(self): self.cbs = []; self.draws = 0
    def queue_draw(self): self.draws += 1
    def add_tick_callback(self, cb): self.cbs.append(cb)
class Clock:
    def __init__(self, n): self.n = n
    def get_frame_counter(self): return self.n
class View(Widget):
    def call_async_javascript_function_finish(self, res):
        return types.SimpleNamespace(to_string=lambda: json.dumps({"t": 1, "settled": True, "videos": []}))

app = cap.Capture({"width": 64, "height": 36, "times": [1.0], "out": "/tmp", "url": "x"})
app.view = View(); app.view_box = {"x": 0, "y": 0, "w": 64, "h": 36}
app.next = lambda: None
app.on_seeked(app.view, None)
log = {"afterSeek": len(grabs)}
def tick(n):
    for cb in list(app.view.cbs):
        if cb(app.view, Clock(n)) is False: app.view.cbs.remove(cb)
    while idle: idle.pop(0)()
tick(1); tick(1)  # the same frame twice counts once
log["afterOneFrame"] = len(grabs)
tick(2)
log["afterTwoFrames"] = len(grabs)
tick(3)
log["afterThreeFrames"] = len(grabs)
log["frames"] = events.count("frame")
log["draws"] = app.view.draws
print(json.dumps(log))
