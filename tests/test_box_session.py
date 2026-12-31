"""Use private buses only, including for the desktop notification service."""
from pathlib import Path
import json
import runpy
import sys
import tempfile
import unittest

import dbus
import dbus.service
from gi.repository import GLib

USR = Path(__file__).resolve().parents[1] / "mkosi.extra/usr"
sys.path.insert(0, str(USR / "lib/appmage"))
import box_session as bridge
import box_tray as tray
import box_portal as portal
if __package__:
    from .box_portal_fixture import Desktop
else:
    from box_portal_fixture import Desktop

desktop = runpy.run_path(str(USR / "share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py"))


class BoxSession(unittest.TestCase):
    def bus(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        daemon, connection = bridge.launch_bus(Path(tmp.name))
        self.addCleanup(daemon.stdout.close)
        self.addCleanup(daemon.wait, 5)
        self.addCleanup(daemon.terminate)
        return self.connection(tmp.name, connection), tmp.name

    def connection(self, folder, bus=None):
        bus = bus or dbus.bus.BusConnection("unix:path=" + folder + "/bus")
        bus.set_exit_on_disconnect(False)
        self.addCleanup(bus.close)
        return bus

    def wait(self, ready):
        ctx = GLib.MainContext.default()
        deadline = GLib.get_monotonic_time() + 3_000_000
        while not ready():
            if GLib.get_monotonic_time() > deadline:
                self.fail("Timed out waiting for bus event")
            if not ctx.iteration(False):
                GLib.usleep(1000)

    def call(self, method, *args, signature="", refused=False):
        replies = []
        method(*args, signature=signature, reply_handler=lambda *values: replies.append(values),
               error_handler=replies.append, timeout=2)
        self.wait(lambda: replies)
        result = replies[0]
        if refused:
            self.assertIsInstance(result, dbus.exceptions.DBusException)
            return result.get_dbus_name()
        if isinstance(result, Exception):
            raise result
        return result

    def test_tray_items_are_pinned_to_the_registering_client(self):
        guest, directory = self.bus()
        host, host_directory = self.bus()
        events = []

        class Watcher(dbus.service.Object):
            @dbus.service.method(tray.WATCH, in_signature="s", out_signature="")
            def RegisterStatusNotifierItem(self, name):
                events.append(name)

        class App(dbus.service.Object):
            status = "Active"

            @dbus.service.method(tray.PROPS, in_signature="s", out_signature="a{sv}")
            def GetAll(self, interface):
                return {"Id": "example", "Title": "Hello", "Status": self.status, "IconName": "/home/secret.png",
                        "IconPixmap": dbus.Array([(1, 1, dbus.ByteArray(b"abcd"))], signature="(iiay)"),
                        "Menu": dbus.ObjectPath("/guest/menu")}

            @dbus.service.method(tray.ITEM, in_signature="ii", out_signature="")
            def Activate(self, x, y):
                events.append(("activate", x, y))

            @dbus.service.signal(tray.ITEM, signature="s")
            def NewStatus(self, status):
                pass

        class Menu(dbus.service.Object):
            @dbus.service.method(tray.MENU, in_signature="iias", out_signature="u(ia{sv}av)")
            def GetLayout(self, parent, depth, properties):
                return 3, (0, {}, [dbus.Struct((7, dbus.Dictionary({"label": "Show", "unexpected": "ignored"}, signature="sv"), dbus.Array([], signature="v")),
                                                signature="ia{sv}av")])

            @dbus.service.method(tray.MENU, in_signature="isvu", out_signature="")
            def Event(self, number, event, data, timestamp):
                events.append((event, number))

        owner = dbus.service.BusName(tray.WATCH, host)
        watcher = Watcher(host, tray.WATCH_PATH)
        gateway = tray.Tray(guest, self.connection(host_directory), lambda: self.connection(host_directory))
        client = self.connection(directory)
        other = self.connection(directory)
        name = dbus.service.BusName("org.example.Guest", client)
        menu = Menu(client, "/guest/menu")
        first = App(client, tray.ITEM_PATH)
        second = App(client, "/other/item")
        def proxy(bus, dest, path, interface):
            return dbus.Interface(bus.get_object(dest, path, introspect=False), interface)
        def register(who, key, **kw):
            return self.call(proxy(who, tray.WATCH, tray.WATCH_PATH, tray.WATCH).RegisterStatusNotifierItem,
                             key, signature="s", **kw)
        self.assertEqual(register(other, name.get_name(), refused=True), bridge.DENIED)
        register(client, name.get_name())
        self.wait(lambda: len(events) == 1)
        register(client, "/other/item")
        register(client, "/other/item")
        self.wait(lambda: len(events) == 2)
        self.assertEqual(len(gateway.items), 2)
        self.assertNotEqual(events[0], events[1])
        self.assertNotIn(name.get_name(), host.list_names())
        props = proxy(host, events[0], tray.ITEM_PATH, tray.PROPS)
        result, = self.call(props.GetAll, tray.ITEM, signature="s")
        self.assertEqual(result["Title"], "Hello")
        self.assertEqual(result["IconName"], "")
        self.assertEqual(bytes(result["IconPixmap"][0][2]), b"abcd")
        self.assertEqual(result["Menu"], tray.MENU_PATH)
        self.call(proxy(host, events[1], tray.ITEM_PATH, tray.ITEM).Activate, 4, 7, signature="ii")
        self.assertEqual(events[-1], ("activate", 4, 7))
        target = proxy(host, events[0], tray.MENU_PATH, tray.MENU)
        rev, layout = self.call(target.GetLayout, 0, -1, [], signature="iias")
        self.assertEqual(rev, 3)
        self.assertEqual(layout[2][0][1], {"label": "Show"})
        self.call(target.Event, 7, "clicked", "", 0, signature="isvu")
        self.assertEqual(events[-1], ("clicked", 7))
        first.status = "Passive"
        first.NewStatus(first.status)
        self.wait(lambda: gateway.items[name.get_name()].properties["Status"] == "Passive")
        self.assertEqual(self.call(props.Get, tray.ITEM, "Status", signature="ss"), ("Passive",))
        del name
        client.close()
        self.wait(lambda: not gateway.items)
        self.assertNotIn(events[0], host.list_names())
        self.assertNotIn(events[1], host.list_names())
        self.assertTrue(owner and watcher and menu and second)

    def test_portal_paths_cancellation_and_uri_policy(self):
        guest, directory = self.bus()
        host, host_dir = self.bus()
        folder = Path(directory) / "shared"
        folder.mkdir()
        document = folder / "hello world.txt"
        document.write_text("only fixture data")
        policy = Path(directory) / "policy.json"
        policy.write_text(json.dumps({"online": True, "folders": [
            {"root": str(folder), "target": "/files/Documents", "device": str(folder.stat().st_dev),
             "inode": str(folder.stat().st_ino), "mode": "ro"}]}))
        grants = portal.Grants(policy)
        fixture = Desktop(host, document)
        bridge_portal = portal.Portal(guest, self.connection(host_dir), grants)
        client = self.connection(directory)
        other = self.connection(directory)
        obj = client.get_object(portal.DESKTOP, portal.ROOT, introspect=False)
        chooser = dbus.Interface(obj, portal.CHOOSER)
        uri = dbus.Interface(obj, portal.OPEN)
        replies, leaks = [], []
        for connection, target in [(client, replies), (other, leaks)]:
            connection.add_signal_receiver(lambda *args, output=target: output.append(args),
                                           "Response", portal.REQUEST, bus_name=portal.DESKTOP)
        def submit(method, value="Select", refused=False):
            return self.call(method, "wayland:untrusted", value,
                             {"handle_token": "action", "current_folder": dbus.ByteArray(b"/outside")},
                             signature="ssa{sv}", refused=refused)
        def response(method, value="Select"):
            path, = submit(method, value)
            self.assertEqual(path, portal.request_path(client.get_unique_name(), "action"))
            self.wait(lambda: replies)
            return replies.pop()

        self.assertEqual(response(chooser.OpenFile), (0, {"uris": ["file:///files/Documents/hello%20world.txt"]}))
        parent, _, options = fixture.calls[0]
        self.assertEqual(parent, "")
        self.assertNotIn("current_folder", options)
        self.assertNotEqual(options["handle_token"], "action")
        self.assertEqual(submit(chooser.SaveFile, refused=True), bridge.DENIED)
        config = json.loads(policy.read_text())
        config["folders"][0]["mode"] = "rw"
        policy.write_text(json.dumps(config))
        bridge_portal.grants = grants = portal.Grants(policy)
        fixture.path = folder / "new file"
        self.assertEqual(response(chooser.SaveFile), (0, {"uris": ["file:///files/Documents/new%20file"]}))
        fixture.path = policy
        self.assertEqual(response(chooser.OpenFile), (2, {}))
        fixture.path = folder / "link"
        fixture.path.symlink_to(policy)
        self.assertEqual(response(chooser.OpenFile), (2, {}))
        fixture.code = 1
        self.assertEqual(response(chooser.OpenFile), (1, {}))
        fixture.code = 0
        for target in ("file:///etc/passwd", "data:text/plain,hi", "https://user:pass@example.org/"):
            self.assertEqual(submit(uri.OpenURI, target, refused=True), bridge.DENIED)
        self.assertEqual(response(uri.OpenURI, "https://example.org/"), (0, {}))
        self.assertTrue(fixture.calls[-1][2]["ask"])
        grants.online = False
        self.assertEqual(submit(uri.OpenURI, "https://example.org/", refused=True), bridge.DENIED)
        fixture.defer = True
        path, = submit(chooser.OpenFile)
        self.wait(lambda: fixture.calls[-1][1].endswith("Select"))
        def cancel(peer, refused):
            control = dbus.Interface(peer.get_object(portal.DESKTOP, path, introspect=False), portal.REQUEST)
            return self.call(control.Close, refused=refused)
        self.assertEqual(cancel(other, True), bridge.DENIED)
        cancel(client, False)
        self.wait(lambda: fixture.current.closed)
        self.assertFalse(bridge_portal.requests)
        self.assertFalse(leaks)
        folder.rename(folder.with_name("replaced"))
        folder.mkdir()
        document.write_text("new")
        with self.assertRaises(ValueError):
            grants.translate(document.as_uri(), False)
        with self.assertRaises(ValueError):
            portal.Grants(policy)

    def test_notification_isolation_and_actions(self):
        host, host_dir = self.bus()
        guest, guest_dir = self.bus()
        name = bridge.NOTIFICATIONS
        native = desktop["NotificationService"](host)
        records = []
        native.Notify.__globals__["post_to_unix_socket"] = lambda path, data: records.append((path, data))
        owner = dbus.service.BusName(name, host)
        native._next_id = 57
        service = bridge.Notifications(guest, self.connection(host_dir))
        client = self.connection(guest_dir)
        peer = self.connection(guest_dir)
        self.assertNotIn("org.freedesktop.secrets", client.list_names())
        self.assertNotIn("org.freedesktop.systemd1", client.list_names())
        self.assertEqual(list(client.list_activatable_names()), [bridge.DBUS])
        def obj(bus):
            return dbus.Interface(bus.get_object(name, bridge.NOTICE_PATH, introspect=False), name)
        app = obj(client)
        actions, tokens, closed = [], [], []
        for event, results in [("ActionInvoked", actions), ("ActivationToken", tokens), ("NotificationClosed", closed)]:
            client.add_signal_receiver(lambda *args, out=results: out.append(args), event, name, bus_name=name)
        def notify(who, replace=0):
            return self.call(who.Notify, "Editor", replace, "/home/private.png", "Title", "Text",
                             ["open", "Open"], {"desktop-entry": "host", "urgency": dbus.Byte(1)},
                             -1, signature="susssasa{sv}i")[0]
        local = notify(app, 56)
        self.assertEqual(records[-1][1]["dbusId"], 57)
        self.assertEqual(records[-1][1]["icon"], "")
        self.assertNotIn("desktop-entry", records[-1][1]["hints"])
        self.assertEqual(notify(app, local), local)
        self.assertEqual(notify(obj(peer), local), local + 1)
        self.assertEqual(records[-1][1]["dbusId"], 58)
        self.assertEqual(self.call(obj(peer).CloseNotification, local, signature="u", refused=True), bridge.DENIED)
        control = dbus.Interface(client.get_object(name, bridge.NOTICE_PATH,
                                introspect=False), "org.appmage.NotificationControl")
        self.assertEqual(self.call(control.InvokeAction, local, "fake", "", signature="uss", refused=True),
                         "org.freedesktop.DBus.Error.UnknownMethod")
        native.ActionInvoked(56, "foreign")
        native.ActivationToken(57, "token")
        native.ActionInvoked(57, "open")
        self.wait(lambda: tokens and actions)
        self.assertEqual(tokens, [(local, "token")])
        self.assertEqual(actions, [(local, "open")])
        self.call(app.CloseNotification, local, signature="u")
        self.wait(lambda: closed)
        self.assertEqual(closed, [(local, 3)])
        self.assertEqual(records[-1][1]["id"], 57)
        self.assertNotIn(57, service.notices)
        # The desktop's notification service restarts: the Box's next notice reaches the new one.
        self.assertTrue(owner)
        host.release_name(name)
        native.remove_from_connection()
        later = self.connection(host_dir)
        again = desktop["NotificationService"](later)
        renamed = dbus.service.BusName(name, later)
        notify(app)
        self.assertEqual(records[-1][1]["dbusId"], again._next_id - 1)
        self.assertTrue(renamed)


if __name__ == "__main__":
    unittest.main()
