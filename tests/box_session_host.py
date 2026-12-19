"""A disposable desktop session for rootless guest tests. No live desktop connection."""
from pathlib import Path
import os
import json
import http.client
import runpy
import signal
import socket
import subprocess
import sys

import dbus
import dbus.service
from gi.repository import GLib

usr = Path(__file__).resolve().parents[1] / "mkosi.extra/usr"
sys.path.insert(0, str(usr / "lib/appmage"))

if sys.argv[1] == "--bridge":
    import box_session

    class Connection(http.client.HTTPConnection):
        def connect(self):
            self.sock = socket.socket(socket.AF_UNIX)
            self.sock.settimeout(self.timeout)
            self.sock.connect(sys.argv[3])

    def transport(path, data, timeout):
        client = Connection("localhost", timeout=timeout)
        try:
            client.request("POST", path, json.dumps(data))
            return json.load(client.getresponse())
        finally:
            client.close()

    box_session.main(sys.argv[2], transport)
    sys.exit(0)

from box_portal_fixture import Desktop
module = runpy.run_path(str(usr / "share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py"))
bus = dbus.SessionBus()
name = dbus.service.BusName("org.freedesktop.Notifications", bus)
portal = Desktop(bus, Path(sys.argv[2]))
notifications = module["NotificationService"](bus)


class Watcher(dbus.service.Object):
    @dbus.service.method("org.kde.StatusNotifierWatcher", in_signature="s", out_signature="")
    def RegisterStatusNotifierItem(self, service):
        GLib.idle_add(self.select, service)

    def select(self, service):
        obj = bus.get_object(service, "/StatusNotifierItem", introspect=False)
        props = dbus.Interface(obj, "org.freedesktop.DBus.Properties").GetAll("org.kde.StatusNotifierItem")
        assert props["Title"] == "Box demo"
        assert bytes(props["IconPixmap"][0][2]) == bytes([255, 42, 10, 88])
        dbus.Interface(obj, "org.kde.StatusNotifierItem").Activate(4, 7, signature="ii")
        menu = dbus.Interface(bus.get_object(service, props["Menu"], introspect=False), "com.canonical.dbusmenu")
        revision, layout = menu.GetLayout(0, -1, [], signature="iias")
        assert revision == 2 and layout[2][0][1]["label"] == "Open"
        menu.Event(layout[2][0][0], "clicked", dbus.String(""), 0, signature="isvu")
        return False


watch = dbus.service.BusName("org.kde.StatusNotifierWatcher", bus)
watcher = Watcher(bus, "/StatusNotifierWatcher")


def record(path, data):
    if path == "/api/notification":
        GLib.timeout_add(100, notifications.ActionInvoked, data["dbusId"], "open")
    return True


notifications.Notify.__globals__["post_to_unix_socket"] = record
loop = GLib.MainLoop()
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, loop.quit)
GLib.io_add_watch(sys.stdin, GLib.IO_HUP | GLib.IO_IN, lambda *_: loop.quit())
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as ready:
    address = "box-test-" + sys.argv[1]
    ready.bind("\0" + address)
    ready.settimeout(5)
    process = subprocess.Popen([sys.executable, "-I", "-B", __file__, "--bridge", sys.argv[1], sys.argv[3]],
                               stdout=sys.stderr, env={**os.environ, "NOTIFY_SOCKET": "@" + address})
    try:
        assert ready.recv(256) == b"READY=1"
        sys.stdout.write("ready\n")
        sys.stdout.flush()
        loop.run()
    finally:
        process.terminate()
        process.wait(timeout=5)
