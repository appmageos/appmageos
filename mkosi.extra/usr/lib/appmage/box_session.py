"""Desktop services exported to one graphical Box through its own session bus."""
import importlib.util
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
from uuid import UUID

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib


NOTIFICATIONS = "org.freedesktop.Notifications"
NOTICE_PATH = "/org/freedesktop/Notifications"
DBUS = "org.freedesktop.DBus"
DENIED = DBUS + ".Error.AccessDenied"


def denied(message):
    return dbus.exceptions.DBusException(message, name=DENIED)


class Notifications(dbus.service.Object):
    """Translate host IDs. Guest requests can address only their own live notices."""

    def __init__(self, guest, host):
        super().__init__(guest, NOTICE_PATH)
        self.host = dbus.Interface(host.get_object(NOTIFICATIONS, NOTICE_PATH, introspect=False,
                                                   follow_name_owner_changes=True), NOTIFICATIONS)
        self.notices = {}
        self.pending = 0
        self.owners = {}
        self.sequence = 0
        for event in ("ActionInvoked", "ActivationToken", "NotificationClosed"):
            host.add_signal_receiver(getattr(self, "_on_" + event), event, NOTIFICATIONS,
                                     bus_name=NOTIFICATIONS, path=NOTICE_PATH)
        host.add_signal_receiver(self._owner, "NameOwnerChanged", DBUS, bus_name=DBUS,
                                 path="/org/freedesktop/DBus", arg0=NOTIFICATIONS)
        self.name = dbus.service.BusName(NOTIFICATIONS, guest, do_not_queue=True)

    def _owner(self, name, previous, current):
        for nid in list(self.notices):
            self._on_NotificationClosed(nid, 4)

    def _on_ActionInvoked(self, nid, key):
        if nid in self.notices:
            self.ActionInvoked(self.notices[nid], key)

    def _on_ActivationToken(self, nid, token):
        if nid in self.notices:
            self.ActivationToken(self.notices[nid], token)

    def _on_NotificationClosed(self, nid, reason):
        local = self.notices.pop(nid, None)
        if local is not None:
            self.owners.pop(local, None)
            self.NotificationClosed(local, reason)

    def _host_id(self, local, sender):
        if self.owners.get(local) != sender:
            return 0
        for nid, mapped in self.notices.items():
            if mapped == local:
                return nid
        return 0

    @dbus.service.method(NOTIFICATIONS, in_signature="susssasa{sv}i", out_signature="u",
                         async_callbacks=("reply", "error"), sender_keyword="sender")
    def Notify(self, app, replaces, icon, title, body, actions, hints, timeout, reply, error, sender=None):
        # Guest paths, desktop IDs and image URIs are not host identities.
        if len(actions) % 2 or len(actions) > 32 or any(len(item) > 512 for item in actions):
            raise denied("Invalid notification actions")
        old = self._host_id(replaces, sender) if replaces else 0
        if self.pending >= 32 or len(self.notices) + self.pending >= 128:
            raise denied("Too many outstanding notifications")
        safe = {}
        if isinstance(hints.get("urgency"), dbus.Byte) and hints["urgency"] <= 2:
            safe["urgency"] = hints["urgency"]
        for key in ("transient", "resident"):
            if isinstance(hints.get(key), dbus.Boolean):
                safe[key] = hints[key]
        self.pending += 1

        def success(nid):
            self.pending -= 1
            if nid in self.notices:
                local = self.notices[nid]
            elif old and old in self.notices:
                local = self.notices.pop(old)
            else:
                self.sequence = self.sequence % 0xffffffff + 1
                while self.sequence in self.owners:
                    self.sequence = self.sequence % 0xffffffff + 1
                local = self.sequence
            self.notices[nid] = local
            self.owners[local] = sender
            reply(local)

        def failed(exc):
            self.pending -= 1
            error(denied("Desktop notification unavailable"))

        self.host.Notify((str(app)[:96] or "Application") + " (Box)", old, "", title[:512],
                         body[:8192], actions, dbus.Dictionary(safe, signature="sv"), timeout,
                         signature="susssasa{sv}i", reply_handler=success, error_handler=failed, timeout=5)

    @dbus.service.method(NOTIFICATIONS, in_signature="u", out_signature="", async_callbacks=("reply", "error"), sender_keyword="sender")
    def CloseNotification(self, local, reply, error, sender=None):
        nid = self._host_id(local, sender)
        if not nid:
            raise denied("Unknown notification")
        self.host.CloseNotification(nid, signature="u", reply_handler=reply,
                                    error_handler=lambda exc: error(denied("Cannot close notification")), timeout=5)

    @dbus.service.method(NOTIFICATIONS, in_signature="", out_signature="ssss")
    def GetServerInformation(self):
        return "AppMageOS Box", "AppMage", "1.0", "1.3"

    @dbus.service.method(NOTIFICATIONS, in_signature="", out_signature="as")
    def GetCapabilities(self):
        return ["body", "actions", "persistence"]

    @dbus.service.signal(NOTIFICATIONS, signature="us")
    def ActionInvoked(self, nid, key):
        pass

    @dbus.service.signal(NOTIFICATIONS, signature="us")
    def ActivationToken(self, nid, token):
        pass

    @dbus.service.signal(NOTIFICATIONS, signature="uu")
    def NotificationClosed(self, nid, reason):
        pass


def launch_bus(directory):
    address = "unix:path=" + str(directory / "bus")
    # No service activation, host service directories, TCP or user configuration.
    # The private, read-only bind contains only this socket. ANONYMOUS lets
    # credentials work across rootless user namespaces with different UID maps.
    config = """<busconfig>
      <type>session</type><listen>ADDRESS</listen>
      <auth>EXTERNAL</auth><auth>ANONYMOUS</auth><allow_anonymous/>
      <policy context="default">
        <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
        <deny send_interface="org.freedesktop.DBus.Monitoring"/>
        <deny send_interface="org.freedesktop.DBus" send_member="UpdateActivationEnvironment"/>
      </policy>
      <limit name="max_message_size">4194304</limit>
      <limit name="max_connections_per_user">256</limit>
    </busconfig>""".replace("ADDRESS", address)
    with os.fdopen(os.memfd_create("box-bus"), "wb") as file:
        file.write(config.encode())
        file.seek(0)
        daemon = subprocess.Popen(["/usr/bin/dbus-daemon", "--nofork", "--nopidfile", "--print-address=1",
                                   "--config-file=/proc/self/fd/" + str(file.fileno())],
                                  stdout=subprocess.PIPE, pass_fds=(file.fileno(),), text=True)
    try:
        if not daemon.stdout.readline().startswith(address + ",guid="):
            raise RuntimeError("Private bus did not start")
        return daemon, dbus.bus.BusConnection(address)
    except BaseException:
        daemon.terminate()
        daemon.wait()
        raise


def secret_service(guest, box, transport):
    # Import an independent copy of the desktop adapter. Its object maps,
    # session keys and owner tracking belong only to this private bus.
    source = Path(__file__).resolve().parents[2] / "share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py"
    spec = importlib.util.spec_from_file_location("box_keyring", source)
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    send = transport or adapter.call_node_api

    def scoped(path, data, timeout=10.0):
        if path == "/api/keyring/sync":
            data = {"action": "sync"}
        elif path != "/api/keyring/dbus":
            raise denied("Unsupported keyring operation")
        response = send("/api/keyring/dbus", {**data, "boxId": box}, timeout=timeout)
        if data.get("action") == "unlock" and response and response.get("unlocked"):
            adapter.sync_secrets()
        return response

    adapter.call_node_api = scoped
    adapter.bus = guest
    if guest.request_name("org.freedesktop.secrets", dbus.bus.NAME_FLAG_DO_NOT_QUEUE) != dbus.bus.REQUEST_NAME_REPLY_PRIMARY_OWNER:
        raise RuntimeError("Box keyring unavailable")
    service = adapter.SecretsService(guest)
    guest.add_signal_receiver(adapter.on_name_owner_changed, signal_name="NameOwnerChanged",
                              dbus_interface=DBUS, bus_name=DBUS, path="/org/freedesktop/DBus")
    adapter.sync_secrets()
    return service


def media_request(box, transport, device):
    """A Box app tried to use a device that is off. Machines asks the person."""
    send = transport
    if send is None:
        source = Path(__file__).resolve().parents[2] / "share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py"
        spec = importlib.util.spec_from_file_location("box_media_api", source)
        adapter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(adapter)
        send = adapter.call_node_api
    try:
        send("/api/boxes/media-request", {"boxId": box, "device": device}, timeout=5.0)
    except Exception:  # The request is a hint for the person; the device stays off either way.
        pass


def main(box, transport=None):
    if str(UUID(box)) != box or not os.getuid():
        raise ValueError("Expected a Box owned by a desktop account")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from box_tray import Tray
    from box_portal import Grants, Portal
    from box_audio import BoxAudio, media_policy
    from box_camera import BoxCamera
    notify = os.environ.pop("NOTIFY_SOCKET")
    directory = Path("/run/user") / str(os.getuid()) / ("appmage-box-" + box)
    DBusGMainLoop(set_as_default=True)
    loop = GLib.MainLoop()
    host = dbus.SessionBus()
    grants = Grants(directory / "policy.json")
    daemon, guest = launch_bus(directory / "desktop")
    try:
        refused = lambda device: media_request(box, transport, device)  # noqa: E731
        camera = BoxCamera(box, host)
        try:
            camera.apply(media_policy(directory / "policy.json")["camera"])
        except Exception:  # No permission store: the camera stays off.
            camera.allowed = False
        services = [Notifications(guest, host), Tray(guest, host), Portal(guest, host, grants, camera, refused),
                    secret_service(guest, box, transport)]
        audio = BoxAudio(directory, directory / "policy.json", refused)
        audio.start()

        def reload():
            # Machines changed Sound, Microphone or Camera: restart only the Box's
            # audio server and update its camera permission (live revocation).
            audio.start()
            try:
                camera.apply(media_policy(directory / "policy.json")["camera"])
            except Exception:
                camera.allowed = False
            return True
        guest.set_exit_on_disconnect(False)
        guest.call_on_disconnection(lambda conn: loop.quit())
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, loop.quit)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGHUP, reload)
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as ready:
            ready.connect("\0" + notify[1:] if notify.startswith("@") else notify)
            ready.send(b"READY=1")
        loop.run()
        if daemon.poll() is not None:
            raise RuntimeError("Private bus stopped")
    finally:
        if "audio" in locals():
            audio.stop()
        if "camera" in locals():
            try:  # A stopped Box keeps no camera permission.
                camera.apply(False)
            except Exception:
                pass
        daemon.terminate()
        daemon.wait()


if __name__ == "__main__":
    main(sys.argv[1])
