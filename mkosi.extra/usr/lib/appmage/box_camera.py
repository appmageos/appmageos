"""Camera for one Box through the desktop camera portal, never a camera device.

Each Box has its own application ID (org.appmage.Box.b<hex>). The camera
portal knows a host application by the name of its systemd unit, so the
remote is opened from a short-lived scope named after that ID. The portal and
the session manager then give the remote only camera streams, and only while
the permission store says "yes" for that ID. Machines' Camera setting writes
that entry: turning it off is seen by the session manager at once and removes
the Box's access to camera streams it already has open.
"""
import os
import re
import secrets
import socket
import subprocess
import sys
from uuid import UUID

STORE = "org.freedesktop.impl.portal.PermissionStore"
STORE_PATH = "/org/freedesktop/impl/portal/PermissionStore"
DESKTOP = "org.freedesktop.portal.Desktop"
ROOT = "/org/freedesktop/portal/desktop"
CAMERA = "org.freedesktop.portal.Camera"


def app_id(box):
    return "org.appmage.Box.b" + UUID(box).hex


def scope_unit(box):
    # xdg-desktop-portal reads the ID back from app-<ID>-<random>.scope.
    return "app-" + app_id(box) + "-cam" + secrets.token_hex(4) + ".scope"


class BoxCamera:
    def __init__(self, box, host, run=subprocess.run):
        self.box = str(UUID(box))
        self.host = host
        self.run = run
        self.allowed = None

    def apply(self, allowed):
        """Record the Box's camera permission where the portal and session manager read it."""
        import dbus
        allowed = allowed is True
        if allowed == self.allowed:
            return
        store = dbus.Interface(self.host.get_object(STORE, STORE_PATH, introspect=False), STORE)
        store.SetPermission("devices", True, "camera", app_id(self.box),
                            dbus.Array(["yes" if allowed else "no"], signature="s"), timeout=5)
        self.allowed = allowed

    def present(self):
        import dbus
        try:
            props = dbus.Interface(self.host.get_object(DESKTOP, ROOT, introspect=False),
                                   "org.freedesktop.DBus.Properties")
            return bool(props.Get(CAMERA, "IsCameraPresent", timeout=5))
        except dbus.exceptions.DBusException:
            return False

    def open_remote(self):
        """A PipeWire remote limited to camera streams, as a file descriptor."""
        if not self.allowed:
            raise PermissionError("Camera is off for this Box")
        parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        try:
            os.set_inheritable(child.fileno(), True)
            result = self.run(["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect",
                               "--unit=" + scope_unit(self.box), "--",
                               "/usr/bin/python3", "-I", "-B", os.path.abspath(__file__), "--remote", str(child.fileno())],
                              pass_fds=(child.fileno(),), timeout=15, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            child.close()
            if result.returncode != 0:
                raise RuntimeError("Camera unavailable")
            parent.settimeout(1)
            _, fds, _, _ = socket.recv_fds(parent, 16, 1)
            if len(fds) != 1:
                raise RuntimeError("Camera unavailable")
            return fds[0]
        finally:
            child.close()
            parent.close()


def remote_main(fd):
    """Runs inside the Box's app scope: ask the portal, hand the remote back."""
    import dbus
    channel = socket.socket(fileno=fd)
    bus = dbus.SessionBus()
    portal = dbus.Interface(bus.get_object(DESKTOP, ROOT, introspect=False), CAMERA)
    remote = portal.OpenPipeWireRemote(dbus.Dictionary({}, signature="sv"), timeout=10)
    taken = remote.take()
    try:
        socket.send_fds(channel, [b"c"], [taken])
    finally:
        os.close(taken)
        channel.close()


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--remote" or not re.fullmatch(r"[0-9]{1,4}", sys.argv[2]):
        sys.exit(2)
    remote_main(int(sys.argv[2]))
