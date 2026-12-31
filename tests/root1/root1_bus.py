"""A small Root1 on a private bus: the real authorization table and dispatch, stand-in methods.

``python3 root1_bus.py`` starts the service in a child process, makes the calls a computer in use
makes at the same time and prints what was answered, and when, as JSON (test_lanes.py reads it)."""
import json
import os
import pathlib
import subprocess
import sys
import threading
import time

import dbus
import dbus.mainloop.glib
import dbus.service

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import authorization, polkit  # noqa: E402
from real_dbus import signature  # noqa: E402

NAME, PATH = "org.appmage.TestRoot1", "/org/appmage/TestRoot1"
SLOW = 4


POLKIT, POLKIT_PATH, AUTHORITY = "org.freedesktop.PolicyKit1", "/org/freedesktop/PolicyKit1/Authority", "org.freedesktop.PolicyKit1.Authority"


class Polkit(dbus.service.Object):
    """polkit in a process of its own, with the real method's signature. The firewall's question goes to a person who
    does not answer, one action is refused, one fails, and the rest is allowed."""

    @dbus.service.method(AUTHORITY, in_signature=signature(AUTHORITY, "CheckAuthorization", "in"),
                         out_signature=signature(AUTHORITY, "CheckAuthorization", "out"), async_callbacks=("reply", "error"))
    def CheckAuthorization(self, _subject, action, _details, _flags, _cancel, reply, error):
        if action == "org.appmage.disk.manage":
            error(dbus.exceptions.DBusException("polkit is not well", name="org.freedesktop.PolicyKit1.Error.Failed"))
        elif action != "org.appmage.firewall.manage":
            reply((action != "org.appmage.mesh.manage", False, {}))


@authorization.enforce
class Service(authorization.RootAuthorization, dbus.service.Object):
    def __init__(self, bus):
        self.bus, self.checks = bus, 0
        self.authority = polkit.authority(bus)
        self.start_authorization()
        super().__init__(dbus.service.BusName(NAME, bus), PATH)

    def is_administrator(self, _uid):
        return True

    @dbus.service.signal(NAME, signature="s")
    def JobChanged(self, job):
        pass

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def Status(self, subsystem, sender=None):
        time.sleep(SLOW)
        self.JobChanged("done")
        return f"{subsystem} for {self.sender_uid(sender)}"

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadCreate(self, _spec, sender=None):
        time.sleep(SLOW)
        return "started"

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadCancel(self, job, sender=None):
        return job

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def RemoteSessionClose(self, _session, sender=None):
        time.sleep(SLOW)
        return "closed"

    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def RemoteSessionList(self, sender=None):
        time.sleep(SLOW)
        return "all"

    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def RemoteSessionsHere(self, sender=None):
        return "mine"

    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def CheckForUpdate(self, sender=None):
        self.checks += 1
        time.sleep(1)
        return f"check {self.checks}"

    # Its polkit question stays unanswered (Polkit above).
    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def FirewallApply(self, sender=None):
        return "never"

    @dbus.service.method(NAME, in_signature="", out_signature="s")
    def PlatformGetState(self):
        return "here"

    @dbus.service.method(NAME, in_signature="", out_signature="")
    def PlatformRefresh(self):
        return None

    @dbus.service.method(NAME, in_signature="", out_signature="si", sender_keyword="sender")
    def FirewallGet(self, sender=None):
        return ("two", 2)

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def DiskFormat(self, request, sender=None):
        return request

    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def MeshLeave(self, sender=None):
        return "left"

    @dbus.service.method(NAME, in_signature="s", out_signature="s", sender_keyword="sender")
    def NetworkConfigure(self, request, sender=None):
        return request

    @dbus.service.method(NAME, in_signature="", out_signature="i", sender_keyword="sender")
    def RemoteLoginGet(self, sender=None):
        return "no number"

    @dbus.service.method(NAME, in_signature="", out_signature="s", sender_keyword="sender")
    def List(self, sender=None):
        raise dbus.exceptions.DBusException("No such subsystem.", name="org.appmage.Root1.Error.NotFound")


# The real rule for FirewallApply takes the session agent only; here anyone is asked.
authorization.TABLE["FirewallApply"] = authorization.administrator(
    "org.appmage.firewall.manage", "firewall.manage", others=authorization.POLKIT)
for name, action in (("DiskFormat", "org.appmage.disk.manage"), ("MeshLeave", "org.appmage.mesh.manage"),
                     ("NetworkConfigure", "org.appmage.network.config")):
    authorization.TABLE[name] = authorization.administrator(action, "settings.system", others=authorization.POLKIT)
# And these take the session agent; here who asks doesn't matter, only what waits.
for name in ("DownloadCreate", "DownloadCancel", "RemoteSessionClose", "RemoteSessionList", "RemoteSessionsHere"):
    authorization.TABLE[name] = authorization.TABLE["PlatformGetState"]


def serve(polkit=False):
    from gi.repository import GLib
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    service = Polkit(dbus.service.BusName(POLKIT, bus), POLKIT_PATH) if polkit else Service(bus)
    sys.stdout.write("ready\n")
    sys.stdout.flush()
    GLib.MainLoop().run()
    del service


def start_polkit():
    polkit = subprocess.Popen([sys.executable, __file__, "polkit"], stdout=subprocess.PIPE, text=True)
    polkit.stdout.readline()
    return polkit


def main():
    polkitd = start_polkit()
    server = subprocess.Popen([sys.executable, __file__, "serve"], stdout=subprocess.PIPE, text=True)
    answers = {"uid": os.getuid()}

    def call(key, method, *arguments, timeout=10):
        begun = time.monotonic()
        try:
            api = dbus.Interface(dbus.SessionBus(private=True).get_object(NAME, PATH, introspect=False), NAME)
            value = json.loads(json.dumps(api.get_dbus_method(method)(*arguments, timeout=timeout)))
        except dbus.exceptions.DBusException as error:
            value = error.get_dbus_name()
        answers[key] = [value, round(time.monotonic() - begun, 2)]

    def beside(*request, **more):
        thread = threading.Thread(target=call, args=request, kwargs=more, daemon=True)
        thread.start()
        return thread

    try:
        server.stdout.readline()
        slow = beside("slow", "Status", "local-ai")
        time.sleep(0.5)
        call("state beside a slow one", "PlatformGetState", timeout=3)
        starting = beside("download", "DownloadCreate", "{}")
        time.sleep(0.5)
        call("state beside a download", "PlatformGetState", timeout=3)
        call("cancel beside a download", "DownloadCancel", "one", timeout=3)
        remote = [beside("all remote sessions", "RemoteSessionList"), beside("a remote session closes", "RemoteSessionClose", "one")]
        time.sleep(0.5)
        call("sign beside both", "RemoteSessionsHere", timeout=3)
        beside("unanswered", "FirewallApply", timeout=6)
        time.sleep(0.5)
        call("state beside a question", "PlatformGetState", timeout=3)
        checks = [beside(f"check {n}", "CheckForUpdate") for n in range(3)]
        for thread in (slow, starting, *remote, *checks):
            thread.join(12)
        call("nothing", "PlatformRefresh")
        call("two values", "FirewallGet")
        call("refused", "List")
        call("allowed", "NetworkConfigure", "{}")
        call("not allowed", "MeshLeave")
        call("polkit fails", "DiskFormat", "{}")
        call("answer of another type", "RemoteLoginGet")
        call("unknown", "SetPortalUrl", "x")
        asked = beside("polkit dies at the question", "FirewallApply", timeout=20)
        time.sleep(0.5)
        polkitd.kill()
        polkitd.wait()
        asked.join(20)
        call("polkit is gone", "NetworkConfigure", "{}")
        polkitd = start_polkit()
        call("polkit is back", "NetworkConfigure", "{}")
        call("polkit is back and says no", "MeshLeave")
    finally:
        for process in (server, polkitd):
            process.kill()
            process.wait()
    sys.stdout.write(json.dumps(answers) + "\n")


if __name__ == "__main__":
    dbus.mainloop.glib.threads_init()
    if sys.argv[1:] in (["serve"], ["polkit"]):
        serve(polkit=sys.argv[1] == "polkit")
    else:
        main()
