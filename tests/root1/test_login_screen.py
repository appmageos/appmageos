"""The login screen's settings and picture (privilege-elevation-and-root-execution.md, "The login screen")."""
from __future__ import annotations

import fcntl
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "mkosi.extra/usr/lib/appmage"), str(pathlib.Path(__file__).resolve().parent)]
import dbus_isolation  # noqa: E402
from appmage_dbus_server import authorization, login_screen as operations  # noqa: E402
from root1_call import Root, refused_callers  # noqa: E402

PATCHES = []
PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 64
TMPFILES = ROOT / "subsystems/web-runtime/apps/user-session-server/systemd/user-session-runtime.tmpfiles.conf"
THEME = json.dumps({"settings": {"theme": "light"}})
FULL = json.dumps({"settings": {"theme": "light", "defaultUser": "ravi", "autologinEnabled": False},
                   "background": {"config": {"type": "image"}, "resolved": "/assets/current-login-wallpaper.jpg", "lastRotated": 0}})


def setUpModule(): dbus_isolation.isolate(PATCHES, dbus_isolation.fake_dbus_module())


def tearDownModule(): dbus_isolation.restore(PATCHES)


class Handed:
    """What dbus-python hands over for an ``h`` argument."""
    def __init__(self, data=PNG, seals=operations.SEALS):
        self.fd = os.memfd_create("picture", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        os.write(self.fd, data)
        if seals:
            fcntl.fcntl(self.fd, fcntl.F_ADD_SEALS, seals)

    def take(self): return self.fd


class File(Handed):
    def __init__(self, path): self.fd = os.open(path, os.O_RDONLY)


class LoginScreen(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = pathlib.Path(folder.name)
        self.pictures = self.dir / "wallpaper"
        self.pictures.mkdir()
        (self.dir / "greeter.json").write_text(json.dumps({"theme": "dark", "lastUser": "meena"}))
        self.here = True

    def operations(self, root=None):
        self.root = root or Root(window=True)
        service = mock.Mock(sender_uid=self.root.sender_uid)
        ops = operations.LoginScreenOperations(service, self.dir, (os.getuid(), os.getgid()))
        ops.seat = mock.Mock(at_this_computer=lambda _uid: self.here)
        return ops

    def ask(self, payload, root=None):
        ops = self.operations(root)
        return json.loads(self.root.call("LoginScreenSet", ops.set, payload))

    def hand(self, picture, root=None):
        ops = self.operations(root)
        return json.loads(self.root.call("LoginScreenPictureSet", ops.set_picture, picture))

    def refused(self, name, call, *arguments):
        with self.assertRaises(operations.dbus.exceptions.DBusException) as caught:
            call(*arguments)
        self.assertEqual(caught.exception.get_dbus_name(), f"org.appmage.Root1.Error.{name}")

    def settings(self): return json.loads((self.dir / "greeter.json").read_text())

    def test_an_administrator_with_an_approval_saves_and_the_rest_is_kept(self):
        self.assertEqual(self.ask(FULL), {"ok": True})
        self.assertEqual(self.settings(), {"theme": "light", "lastUser": "meena", "defaultUser": "ravi", "autologinEnabled": False})
        self.assertEqual(json.loads((self.pictures / "wallpaper-state.json").read_text())["config"], {"type": "image"})
        self.hand(Handed())
        saved = self.pictures / "current-login-wallpaper.jpg"
        self.assertEqual(saved.read_bytes(), PNG)
        for path in (saved, self.dir / "greeter.json", self.pictures / "wallpaper-state.json"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
        self.assertEqual(sorted(os.listdir(self.pictures)), ["current-login-wallpaper.jpg", "wallpaper-state.json"])

    def test_everybody_else_is_refused(self):
        for who, root in refused_callers().items():
            with self.subTest(who):
                self.refused("NotAuthorized", self.ask, FULL, root)
                self.refused("NotAuthorized", self.hand, Handed(), root)
        self.assertEqual(self.settings(), {"theme": "dark", "lastUser": "meena"})
        self.assertEqual(os.listdir(self.pictures), [])

    def test_light_or_dark_alone_follows_the_person_at_this_computer(self):
        person = Root(admin=False)
        self.ask(THEME, person)
        self.assertEqual(self.settings(), {"theme": "light", "lastUser": "meena"})
        self.refused("NotAuthorized", self.ask, THEME, Root(admin=False, agent=False))
        self.here = False
        self.refused("NotAuthorized", self.ask, THEME, person)

    def test_only_known_values_are_saved(self):
        for settings in ({"theme": "x"}, {"theme": 1}, {"defaultUser": "../a"}, {"defaultUser": "a\n"}, {"autologinEnabled": 1}, {"lockScreenActions": "no"},
                         {"lastUser": "a"}, {"wallpaper": "a\nb"}, {"wallpaper": "a" * 3000}, {"wallpaperConfig": []}, {}, [], None):
            self.refused("InvalidArgument", self.ask, json.dumps({"settings": settings}))
        for background in ({"resolved": 1}, {"lastRotated": True}, {"lastRotated": -1}, {"path": "/etc"}, {}):
            self.refused("InvalidArgument", self.ask, json.dumps({"background": background}))
        for payload in ("", "[]", "{}", "[" * 5000, json.dumps({"path": "/etc"}), FULL + " " * 20000):
            self.refused("InvalidArgument", self.ask, payload)

    def test_only_a_sealed_picture_is_read(self):
        ordinary = self.dir / "a.png"
        ordinary.write_bytes(PNG)
        for name, picture in {"not sealed": Handed(seals=0), "still writable": Handed(seals=fcntl.F_SEAL_SHRINK), "a file": File(ordinary),
                              "a device": File("/dev/null"), "a folder": File(self.dir), "empty": Handed(b""), "no picture": Handed(b"<html>" * 9)}.items():
            with self.subTest(name):
                self.refused("InvalidArgument", self.hand, picture)
        self.assertEqual(os.listdir(self.pictures), [])

    def test_a_link_in_the_folder_is_replaced_not_followed(self):
        other = self.dir / "other"
        other.write_text("theirs")
        (self.pictures / "current-login-wallpaper.jpg").symlink_to(other)
        self.hand(Handed())
        self.assertEqual(other.read_text(), "theirs")
        self.assertFalse((self.pictures / "current-login-wallpaper.jpg").is_symlink())
        self.pictures.rename(self.dir / "real")
        self.pictures.symlink_to(self.dir / "real")
        self.refused("OperationFailed", self.hand, Handed())

    def test_the_files_belong_to_the_login_screen_alone(self):
        text = TMPFILES.read_text()
        self.assertRegex(text, r"(?m)^d /var/lib/appmage/wallpaper 0755 greeter greeter -$")
        self.assertRegex(text, r"(?m)^Z /var/lib/appmage/wallpaper ~0755 greeter greeter -$")  # what 0.3.0 left there
        self.assertRegex(text, r"(?m)^A /var/lib/appmage/wallpaper .*d:o::r-X")
        self.assertRegex(text, r"(?m)^f /var/lib/appmage/greeter.json 0644 greeter greeter -$")

    def test_the_action_is_closed_to_everyone_but_the_agent(self):
        name = "org.appmage.login-screen.manage"
        policy = (ROOT / "mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy").read_text()
        self.assertEqual(re.findall(r"<allow_\w+>(\w+)<", policy.split(f'<action id="{name}">')[1].split("</action>")[0]), ["no"] * 3)
        self.assertEqual(authorization.TABLE["LoginScreenPictureSet"].action, name)


if __name__ == "__main__":
    unittest.main()
