"""Give one test module its own dbus fake, whatever was imported before it.

The Root1 modules bind `dbus` at import time, and `unittest discover` imports
every test module into one process: whichever test file first put a dbus fake
into sys.modules decides the exception class every later module sees. A test
module calls isolate() from setUpModule (and restore() from tearDownModule):
for its own tests, every loaded appmage_dbus_server module raises this
module's FakeDBusException; afterwards the previous binding is restored."""
from __future__ import annotations

import sys
import types
from unittest import mock


class FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name

    def get_dbus_name(self):
        return self.name


def fake_dbus_module():
    """The errors are a stand-in; the values are the real types, which the stand-ins of real_dbus.py need."""
    try:
        import _dbus_bindings as real
        values = {name: getattr(real, name) for name in ("Array", "Boolean", "Dictionary", "Int32", "Signature", "String",
                                                         "Struct", "UInt32", "UInt64")}
    except ImportError:
        values = {}
    return types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=FakeDBusException), **values)


def isolate(patches, fake=None):
    """Patch `dbus` in every loaded appmage_dbus_server module; record the
    patches in PATCHES (a list) so restore() can undo them."""
    fake = fake or fake_dbus_module()
    for name, module in list(sys.modules.items()):
        if (name == "appmage_dbus_server" or name.startswith("appmage_dbus_server.")) and hasattr(module, "dbus"):
            patch = mock.patch.object(module, "dbus", fake)
            patch.start()
            patches.append(patch)
    return fake


def restore(patches):
    while patches:
        patches.pop().stop()
