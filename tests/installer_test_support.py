"""Load installer business logic without requiring a running D-Bus stack.

The transport adapter is outside these unit tests; command execution and
filesystem operations remain real unless a test explicitly mocks them.
"""
import importlib.util
import pathlib
import types
import unittest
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
    # Never this computer's own firmware or drives: a test that needs a note or a drive makes one.
    module.other_systems.HIBERNATE_LOCATION = pathlib.Path("/nonexistent/hibernate-location")
    return module


def other_systems_allow(module):
    """For setUpModule of tests about something else, whose drives exist only as data: the checks of the other
    systems find nothing. test_installer_other_systems.py tries them on real file systems."""
    for target, name in ((module, "refuse_unsafe_drive"), (module, "refuse_space_in_pieces"), (module.other_systems, "refuse_unsafe_shrink")):
        patch = mock.patch.object(target, name, return_value=False)
        patch.start()
        unittest.addModuleCleanup(patch.stop)


def start_program(signer, code=b"#### LoaderInfo: systemd-boot 259 ####"):
    """As much of an EFI program as the check reads: the headers, the code and the signature's place."""
    head = bytearray(512)
    head[:2], head[64:68] = b"MZ", b"PE\0\0"
    head[0x3C:0x40] = (64).to_bytes(4, "little")
    head[88:90] = b"\x0b\x02"
    head[88 + 112 + 32:88 + 112 + 40] = (512 + len(code)).to_bytes(4, "little") + len(signer).to_bytes(4, "little")
    return bytes(head) + code + signer
