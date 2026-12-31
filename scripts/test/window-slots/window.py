# A plain window: window.py <title> [app id]. Used by check.py.
import signal, sys
import gi
gi.require_version("Gtk", "4.0")
from gi.repository import GLib, Gtk
GLib.set_prgname(sys.argv[2] if len(sys.argv) > 2 else "slot-window")
signal.signal(signal.SIGTERM, signal.SIG_DFL)
Gtk.init()
loop = GLib.MainLoop()
window = Gtk.Window(title=sys.argv[1], default_width=640, default_height=400)
window.connect("close-request", lambda *_: loop.quit())
window.connect("notify::is-active", lambda *_: print(sys.argv[1], "has" if window.is_active() else "lost", "the keyboard", flush=True))
window.present()
loop.run()
