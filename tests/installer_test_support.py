"""Load installer business logic without requiring a running D-Bus stack.

The transport adapter is outside these unit tests; command execution and
filesystem operations remain real unless a test explicitly mocks them.
"""
import importlib.util
import pathlib
import types
from unittest import mock


def load_installer(name):
    dbus = types.ModuleType("dbus")

    class DBusException(Exception):
        def __init__(self, message="", name=None):
            super().__init__(message)
            self.name = name

        def get_dbus_name(self):
            return self.name

    dbus.exceptions = types.SimpleNamespace(DBusException=DBusException)
    service = types.ModuleType("dbus.service")
    service.Object = object
    service.method = lambda *args, **kwargs: lambda fn: fn
    dbus.service = service
    mainloop = types.ModuleType("dbus.mainloop")
    glib = types.ModuleType("dbus.mainloop.glib")
    dbus.mainloop = mainloop
    mainloop.glib = glib
    gi = types.ModuleType("gi")
    repository = types.ModuleType("gi.repository")
    repository.GLib = types.SimpleNamespace()
    gi.repository = repository
    modules = {"dbus": dbus, "dbus.service": service, "dbus.mainloop": mainloop,
               "dbus.mainloop.glib": glib, "gi": gi, "gi.repository": repository}
    script = pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/lib/appmage/appmage-installerd.py"
    spec = importlib.util.spec_from_file_location(name, script)
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict("sys.modules", modules):
        spec.loader.exec_module(module)
    # The plan-time TPM2 check (systemd-analyze has-tpm2 and a test
    # seal) must never probe the test host. Plans see "no TPM2" unless a test
    # sets the service's _tpm_status. (Patched on this module's own service
    # class: appmage_disk_protection is shared with other tests.)
    module.InstallerService.tpm = lambda self: getattr(self, "_tpm_status", None) or {"available": False, "reason": "no-tpm"}
    return module
