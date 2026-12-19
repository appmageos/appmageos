"""Private portal stand-in. All paths and responses belong to a disposable fixture."""
import dbus
import dbus.service
from gi.repository import GLib

import box_portal as portal


class Selection(dbus.service.Object):
    @dbus.service.signal(portal.REQUEST, signature="ua{sv}")
    def Response(self, code, results):
        pass

    @dbus.service.method(portal.REQUEST, in_signature="", out_signature="")
    def Close(self):
        self.closed = True
        self.remove_from_connection()


class Desktop(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, portal.ROOT)
        self.name = dbus.service.BusName(portal.DESKTOP, bus)
        self.path = path
        self.code = 0
        self.calls = []
        self.defer = False

    def send(self, parent, value, options, sender, answer):
        self.calls.append((parent, value, options))
        if value == "Box · Cancel":
            answer = {}
        path = portal.request_path(sender, options["handle_token"])
        self.current = Selection(self.connection, path)
        self.current.closed = False
        if not self.defer:
            GLib.timeout_add(50, self.current.Response, 1 if value == "Box · Cancel" else self.code, answer)
        return dbus.ObjectPath(path)

    @dbus.service.method(portal.CHOOSER, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def OpenFile(self, parent, title, options, sender=None):
        return self.send(parent, title, options, sender,
                         {"uris": dbus.Array([self.path.as_uri()], signature="s"), "private": "never forward"})

    @dbus.service.method(portal.CHOOSER, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def SaveFile(self, parent, title, options, sender=None):
        return self.OpenFile(parent, title, options, sender)

    @dbus.service.method(portal.OPEN, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def OpenURI(self, parent, uri, options, sender=None):
        return self.send(parent, uri, options, sender, {})
