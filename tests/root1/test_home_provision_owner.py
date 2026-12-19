"""Root never writes into a homed home; the person's folders are made by the person at login.

A subvolume home is stored owned by "nobody" and shifted to the person by an idmapped mount at
activation (systemd v258 homework-directory.c / homework.c home_shift_uid: only the owner of the
home's root is mapped). provision_user_storage used to create ~/Desktop.. and
~/.config/containers/storage.conf in the inactive subvolume chowned to the real UID; the mixed tree
could never be activated again (EOVERFLOW on .identity, test VM 2026-12-17). The first test fails
on that code. appmage-home-layout now makes them as the person, from appmage-home-data@.
"""
from __future__ import annotations

import importlib
import importlib.machinery
import importlib.util
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import fake_dbus_module, isolate, restore  # noqa: E402

_had_dbus = "dbus" in sys.modules
sys.modules.setdefault("dbus", fake_dbus_module())
users = importlib.import_module("appmage_dbus_server.users")
if not _had_dbus:  # only needed for the import; left behind, it would replace the real one for later modules
    del sys.modules["dbus"]
_loader = importlib.machinery.SourceFileLoader("appmage_home_layout", str(LIB / "appmage-home-layout"))
layout = importlib.util.module_from_spec(importlib.util.spec_from_loader("appmage_home_layout", _loader))
_loader.exec_module(layout)
_module_patches = []


def setUpModule():
    isolate(_module_patches)


def tearDownModule():
    restore(_module_patches)


class ProvisionNeverWritesTheHome(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.home = self.root / "home/meera.homedir"
        self.home.mkdir(parents=True)
        (self.home / ".identity").write_text("{}")
        user = types.SimpleNamespace(pw_uid=os.getuid() + 1, pw_gid=os.getgid() + 1, pw_name="meera")
        root = str(self.root)
        self.chowned = []
        for patcher in (
            mock.patch.object(users.pwd, "getpwnam", return_value=user),
            mock.patch.object(users, "pathlib", types.SimpleNamespace(Path=lambda value: pathlib.Path(root + str(value)))),
            mock.patch.object(users.account_storage, "VAR", self.root / "var"),
            mock.patch.object(users.UserOperations, "allocate_subids"),
            mock.patch.object(users.os, "chown", side_effect=lambda path, uid, gid: self.chowned.append((str(path), uid, gid))),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_the_inactive_home_is_left_exactly_as_homework_made_it(self):
        before = sorted(p.name for p in self.home.iterdir())
        stat_before = os.lstat(self.home)
        users.UserOperations(service=None).provision_user_storage("meera")
        self.assertEqual(sorted(p.name for p in self.home.iterdir()), before)
        self.assertEqual(os.lstat(self.home).st_mtime_ns, stat_before.st_mtime_ns)
        self.assertEqual([c for c in self.chowned if c[0].startswith(str(self.home))], [])
        # The container store in /var still belongs to the account.
        storage = str(self.root / "var/lib/appmage/containers/meera")
        self.assertIn((storage, os.getuid() + 1, os.getgid() + 1), self.chowned)


class LayoutMadeByThePerson(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.containers = self.root / "containers"
        (self.containers / "meera").mkdir(parents=True)

    def run_layout(self):
        return layout.ensure_layout(str(self.home), "meera", os.getuid(), containers=str(self.containers))

    def test_folders_and_storage_pointer_are_created_once(self):
        made = self.run_layout()
        for folder in layout.FOLDERS:
            self.assertTrue((self.home / folder).is_dir(), folder)
        conf = self.home / ".config/containers/storage.conf"
        self.assertIn(f'graphroot = "{self.containers / "meera"}"', conf.read_text())
        self.assertIn(".config/containers/storage.conf", made)
        conf.write_text("# mine\n")
        self.assertEqual(self.run_layout(), [])
        self.assertEqual(conf.read_text(), "# mine\n")

    def test_no_pointer_to_a_store_that_is_missing_or_not_theirs(self):
        (self.containers / "meera").rmdir()
        self.run_layout()
        self.assertFalse((self.home / ".config/containers/storage.conf").exists())

    def test_a_planted_link_is_not_followed(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.home / ".config").symlink_to(outside)
        with self.assertRaises(OSError):
            self.run_layout()
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
