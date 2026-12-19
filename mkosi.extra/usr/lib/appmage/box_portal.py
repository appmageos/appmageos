"""Forward selected desktop portal requests without exposing host paths or services."""
import json
import os
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit, unquote
from uuid import uuid4

import dbus
import dbus.service
from gi.repository import GLib

DESKTOP = "org.freedesktop.portal.Desktop"
ROOT = "/org/freedesktop/portal/desktop"
REQUEST = "org.freedesktop.portal.Request"
CHOOSER = "org.freedesktop.portal.FileChooser"
OPEN = "org.freedesktop.portal.OpenURI"
CAMERA = "org.freedesktop.portal.Camera"
BUS = "org.freedesktop.DBus"
PROPS = BUS + ".Properties"


def refused(message):
    return dbus.exceptions.DBusException(message, name=BUS + ".Error.AccessDenied")


def request_path(sender, token):
    if not isinstance(token, str) or not re.fullmatch("[A-Za-z0-9_]{1,255}", token):
        raise refused("Invalid portal request token")
    return ROOT + "/request/" + sender[1:].replace(".", "_") + "/" + token


class Grants:
    """The provider writes the same bind sources and destinations used by Podman."""

    def __init__(self, file):
        config = json.loads(file.read_text())
        self.online = config["online"] is True
        self.roots = []
        for entry in config["folders"]:
            source = Path(entry["root"])
            target = Path(entry["target"])
            if (not source.is_absolute() or source == Path("/") or source.resolve(strict=True) != source or
                    ".." in target.parts or not (target == Path("/project") or Path("/files") in target.parents)):
                raise ValueError("Invalid shared directory")
            info = source.stat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
                    str(info.st_dev) != entry["device"] or str(info.st_ino) != entry["inode"]):
                raise ValueError("Shared directory changed")
            self.roots.append((source, target, entry["mode"] == "rw", info))

    def translate(self, uri, save):
        parsed = urlsplit(uri)
        if parsed.scheme != "file" or parsed.netloc or parsed.query or parsed.fragment:
            raise ValueError("Only local files can be shared")
        path = Path(unquote(parsed.path, errors="strict"))
        for root, guest, writable, info in self.roots:
            if not path.is_relative_to(root) or (save and not writable):
                continue
            if not os.path.samestat(info, root.stat()) or path.resolve(strict=False) != path:
                continue
            # Nonrecursive binds do not share nested mounts.
            for parent in [path, *path.parents]:
                if parent == root:
                    break
                if parent.is_mount():
                    raise ValueError("Nested mount")
            if save and not path.exists():
                if not path.parent.is_dir() or path.is_symlink():
                    continue
            elif not (path.is_file() or path.is_dir()):
                continue
            return (guest / path.relative_to(root)).as_uri()
        raise ValueError("Outside the shared folders")


class Pending(dbus.service.Object):
    def __init__(self, portal, sender, token, method):
        self.portal, self.sender, self.method = portal, sender, method
        self.path = request_path(sender, token)
        if self.path in portal.requests or len(portal.requests) >= 32:
            raise refused("Portal request already active or busy")
        super().__init__(portal.connection, self.path)
        portal.requests[self.path] = self
        self.token = "box_" + uuid4().hex
        self.remote = request_path(portal.host.get_unique_name(), self.token)
        self.match = portal.host.add_signal_receiver(self.result, "Response", REQUEST,
                                                     bus_name=DESKTOP, path=self.remote)
        self.timer = GLib.timeout_add_seconds(600, self.expired)

    def send(self, interface, args, options):
        if not self.match:
            return False
        options["handle_token"] = dbus.String(self.token)
        self.portal.host.call_async(DESKTOP, ROOT, interface, self.method, "ssa{sv}",
                                    (*args, options), self.started, self.failed, timeout=10)
        return False

    def started(self, path):
        if path != self.remote:
            self.failed(None)

    def failed(self, exc):
        self.result(2, {})

    def expired(self):
        self.timer = None
        self.cancel()
        self.result(1, {})
        return False

    def cancel(self):
        self.portal.host.call_async(DESKTOP, self.remote, REQUEST, "Close", "", (),
                                    lambda: None, lambda exc: None, timeout=3)

    @dbus.service.method(REQUEST, in_signature="", out_signature="", sender_keyword="sender")
    def Close(self, sender=None):
        if sender != self.sender:
            raise refused("Different portal request owner")
        self.cancel()
        self.finish()

    def finish(self):
        self.match.remove()
        self.match = None
        if self.timer:
            GLib.source_remove(self.timer)
        self.remove_from_connection()
        self.portal.requests.pop(self.path, None)

    def result(self, code, results):
        if not self.match:
            return
        answer = {}
        if code == 0 and self.method != "OpenURI":
            try:
                files = results["uris"]
                if not files:
                    raise ValueError("No selection")
                answer["uris"] = dbus.Array([self.portal.grants.translate(uri, self.method == "SaveFile")
                                              for uri in files], signature="s")
            except (OSError, ValueError, KeyError, TypeError, RuntimeError):
                code = 2
        message = dbus.lowlevel.SignalMessage(self.path, REQUEST, "Response")
        message.set_destination(self.sender)
        message.append(code if code in (0, 1, 2) else 2, answer, signature="ua{sv}")
        self.connection.send_message(message)
        self.finish()


class Portal(dbus.service.Object):
    def __init__(self, guest, host, grants, camera=None, on_refused=None):
        super().__init__(guest, ROOT)
        self.name = dbus.service.BusName(DESKTOP, guest, do_not_queue=True)
        self.host, self.grants = host, grants
        self.camera, self.on_refused = camera, on_refused or (lambda device: None)
        self.requests = {}
        guest.add_signal_receiver(self.disconnected, "NameOwnerChanged", BUS,
                                  bus_name=BUS, path="/org/freedesktop/DBus")

    def disconnected(self, name, old, new):
        if name.startswith(":") and not new:
            for pending in list(self.requests.values()):
                if pending.sender == name:
                    pending.Close(name)

    def submit(self, method, sender, value, options):
        token = options.get("handle_token", "guest_" + uuid4().hex)
        if method == "OpenURI":
            parsed = urlsplit(value)
            if (not self.grants.online or len(value) > 8192 or parsed.scheme not in ("http", "https")
                    or not parsed.hostname or parsed.username is not None or re.search(r"[\\\s\x00-\x1f]", value)):
                raise refused("Only web links from an online Box can be opened")
            interface = OPEN
            safe = {"ask": dbus.Boolean(True)}
        else:
            if not any(writable or method == "OpenFile" for _, _, writable, _ in self.grants.roots):
                raise refused("Share a suitable folder in Machines before choosing files")
            interface = CHOOSER
            value = "Box · " + value[:160]
            safe = {k: options[k] for k in ("multiple", "directory") if method == "OpenFile"
                    and isinstance(options.get(k), dbus.Boolean)}
            filename = options.get("current_name")
            if (method == "SaveFile" and isinstance(filename, str) and filename not in (".", "..")
                    and re.fullmatch(r"[^/\\\x00-\x1f]{1,255}", filename)):
                safe["current_name"] = filename
        pending = Pending(self, sender, token, method)
        # Return the local request handle before dispatch. Host parent window
        # identifiers, activation tokens and paths are never supplied by guests.
        GLib.idle_add(pending.send, interface, ("", value), safe)
        return dbus.ObjectPath(pending.path)

    @dbus.service.method(CHOOSER, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def OpenFile(self, parent, title, options, sender=None):
        return self.submit("OpenFile", sender, title, options)

    @dbus.service.method(CHOOSER, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def SaveFile(self, parent, title, options, sender=None):
        return self.submit("SaveFile", sender, title, options)

    @dbus.service.method(OPEN, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def OpenURI(self, parent, uri, options, sender=None):
        return self.submit("OpenURI", sender, uri, options)

    def camera_allowed(self):
        return bool(self.camera and self.camera.allowed)

    @dbus.service.method(CAMERA, in_signature="a{sv}", out_signature="o", sender_keyword="sender")
    def AccessCamera(self, options, sender=None):
        # Machines' per-Box Camera setting decides; a Box app never sees a host dialog.
        path = request_path(sender, options.get("handle_token", "guest_" + uuid4().hex))
        allowed = self.camera_allowed()
        if not allowed:
            self.on_refused("camera")

        def respond():
            message = dbus.lowlevel.SignalMessage(path, REQUEST, "Response")
            message.set_destination(sender)
            message.append(dbus.UInt32(0 if allowed else 2), dbus.Dictionary({}, signature="sv"), signature="ua{sv}")
            self.connection.send_message(message)
            return False
        GLib.idle_add(respond)
        return dbus.ObjectPath(path)

    @dbus.service.method(CAMERA, in_signature="a{sv}", out_signature="h")
    def OpenPipeWireRemote(self, options):
        if not self.camera_allowed():
            self.on_refused("camera")
            raise refused("Camera is off for this Box. Allow it in Machines.")
        try:
            fd = self.camera.open_remote()
        except (OSError, RuntimeError, ValueError) as error:
            raise refused("Camera unavailable") from error
        try:
            return dbus.types.UnixFd(fd)
        finally:
            os.close(fd)

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface == CAMERA and self.camera:
            return {"version": dbus.UInt32(1), "IsCameraPresent": dbus.Boolean(self.camera.present())}
        if interface not in (CHOOSER, OPEN):
            raise refused("Unsupported portal")
        return {"version": dbus.UInt32(1)}

    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, key):
        values = self.GetAll(interface)
        if key not in values:
            raise refused("Unknown portal property")
        return values[key]
