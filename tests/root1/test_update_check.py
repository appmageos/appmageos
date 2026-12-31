"""The daily update check downloads by itself only where the person allows it."""
import importlib.machinery
import importlib.util
import pathlib
import sys
import types
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import real_dbus  # noqa: E402

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage-os-update-check"


def script():
    loader = importlib.machinery.SourceFileLoader("appmage_os_update_check", str(SCRIPT))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def says_metered(answer):
    """on_metered_network() with NetworkManager's answer; None: there is no answer."""
    module = script()

    def get(interface, name):
        assert (interface, name) == ("org.freedesktop.NetworkManager", "Metered")
        if answer is None:
            raise module.dbus.DBusException("no answer")
        return answer

    properties = real_dbus.StandIn("org.freedesktop.DBus.Properties", Get=get)
    module.dbus = types.SimpleNamespace(DBusException=module.dbus.DBusException, Interface=lambda proxy, name: proxy.interface(name),
                                        SystemBus=lambda: types.SimpleNamespace(get_object=lambda *_path: properties))
    return module.on_metered_network()


def started(preferences, metered):
    module = script()
    calls = []

    def root1(method, *_args, **_options):
        calls.append(method)
        return {"GetUpdatePreferences": {"preferences": preferences}, "CheckForUpdate": {"state": "AVAILABLE"}}.get(method, {})

    module.root1 = root1
    module.on_metered_network = lambda: metered
    assert module.main() == 0
    return "StartUpdate" in calls


class UpdateCheckTests(unittest.TestCase):
    def test_a_metered_network_waits_unless_allowed(self):
        self.assertFalse(started({"downloadAutomatically": True}, True))
        self.assertTrue(started({"downloadAutomatically": True, "downloadOverMetered": True}, True))
        self.assertTrue(started({"downloadAutomatically": True}, False))

    def test_networkmanagers_numbers(self):
        # NMMetered: 0 unknown, 1 yes, 2 no, 3 guessed yes, 4 guessed no
        self.assertEqual([says_metered(value) for value in (0, 1, 2, 3, 4, None)], [False, True, False, True, False, False])

    def test_nothing_is_downloaded_unasked(self):
        self.assertFalse(started({}, False))


if __name__ == "__main__":
    unittest.main()
