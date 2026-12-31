"""The power mode (Settings > Power, quick settings, low battery): Root1 SetPowerMode."""
from __future__ import annotations

import pathlib
import subprocess
import sys
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import dbus_isolation  # noqa: E402

PATCHES = []


def setUpModule():
    dbus_isolation.isolate(PATCHES, dbus_isolation.fake_dbus_module())
    global power_mode, Root, denied
    from appmage_dbus_server import power_mode
    from root1_call import Root, denied


def tearDownModule(): dbus_isolation.restore(PATCHES)


class PowerMode(unittest.TestCase):
    def ask(self, mode="power-saver", at_screen=(1000,), code=0, **caller):
        self.asked, self.events = [], []
        self.root = root = Root(**{"admin": False, **caller})
        root.log = types.SimpleNamespace(event=lambda level, name, *_text, **_more: self.events.append(name))
        root.sign_in_scale = types.SimpleNamespace(at_this_computer=lambda uid: uid in at_screen)

        def busctl(*arguments):
            self.asked.append(arguments)
            if code is None:
                raise subprocess.TimeoutExpired("busctl", 20)
            return subprocess.CompletedProcess([], code, "", "raw")
        return root.call("SetPowerMode", power_mode.PowerModeOperations(root, busctl).set, mode)

    def refused(self, name, *arguments, **more):
        with self.assertRaises(denied(power_mode.dbus)) as caught:
            self.ask(*arguments, **more)
        self.assertIn(name, caught.exception.get_dbus_name())
        self.assertNotIn("raw", str(caught.exception))

    def test_an_ordinary_person_at_the_screen_chooses_it_without_a_password(self):
        for mode in ("performance", "balanced", "power-saver"):
            self.assertEqual('{"ok":true}', self.ask(mode))
            self.assertEqual([("set-property", "ActiveProfile", "s", mode)], self.asked)
        self.assertEqual([("org.appmage.power.mode", True)], self.root.asked)

    def test_everyone_else_is_refused(self):
        self.refused("NotAuthorized", agent=False)
        self.refused("NotAuthorized", at_screen=())
        self.refused("NotAuthorized", at_screen=(1001,), admin=True, window=True)
        self.assertEqual([], self.asked)

    def test_only_the_three_modes(self):
        for mode in ("", "turbo", "Balanced", "balanced\n", "--help"):
            self.refused("InvalidArgument", mode)
            self.assertEqual([], self.asked)

    def test_a_mode_that_did_not_change_is_a_failure(self):
        for code in (1, None):
            self.refused("OperationFailed", code=code)
            self.assertEqual(["power_mode.set.failed"], self.events)


if __name__ == "__main__":
    unittest.main()
