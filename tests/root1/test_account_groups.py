"""What groups a person's account gets, and that nothing gives more."""
import contextlib
import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import account_groups, users  # noqa: E402

_spec = importlib.util.spec_from_file_location("check_account_groups", ROOT / "scripts/check-account-groups.py")
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)


class AccountGroupTests(unittest.TestCase):
    def setUp(self):
        self.ops = users.UserOperations.__new__(users.UserOperations)
        self.record = {"userName": "asha", "memberOf": ["users", "family"]}
        self.written = []
        self.enterContext(mock.patch.object(users.administrators, "others", return_value=iter(["ben"])))
        for name, value in (("inspect_record", lambda _n: dict(self.record)),
                            ("account_change", contextlib.nullcontext),
                            ("update_record", lambda _n, record: self.written.append(record["memberOf"]))):
            self.enterContext(mock.patch.object(self.ops, name, value, create=True))

    def test_no_account_is_given_a_group_that_reads_keys_microphone_or_camera(self):
        for administrator in (False, True):
            given = account_groups.groups_for(administrator)
            self.assertFalse({"input", "audio", "video", "root", "disk"} & set(given))
            self.assertEqual("wheel" in given, administrator)

    def test_becoming_an_administrator_and_back_leaves_other_groups_alone(self):
        self.ops.update_privileges("asha", {"isAdmin": True})
        self.record["memberOf"] = self.written[-1]
        self.assertIn("wheel", self.written[-1])
        self.ops.update_privileges("asha", {"isAdmin": False})
        self.assertEqual(self.written[-1], ["family", "users"])

    def test_a_group_that_equals_root_can_be_left_but_not_joined(self):
        for group in ("input", "audio", "video", "disk", "docker"):
            with self.assertRaises(users.dbus.exceptions.DBusException):
                self.ops.update_membership("asha", {"group": group, "enabled": True})
        self.assertEqual(self.written, [])
        self.record["memberOf"] = ["users", "input"]
        self.ops.update_membership("asha", {"group": "input", "enabled": False})
        self.ops.update_membership("asha", {"group": "family", "enabled": True})
        self.assertEqual(self.written, [["users"], ["family", "input", "users"]])

    def test_the_shell_helpers_ask_the_same_list(self):
        out = subprocess.run([sys.executable, "-I", account_groups.__file__, "input", "users", "family"],
                             capture_output=True, text=True, check=True).stdout
        self.assertEqual(out.split(), ["users", "family"])

    def test_the_gate_passes_here_and_finds_each_kind_of_problem(self):
        self.assertEqual(gate.problems(ROOT), [])
        tree = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        sysusers, lib = tree / "mkosi.extra/usr/lib/sysusers.d", tree / "mkosi.extra/usr/lib/appmage"
        sysusers.mkdir(parents=True)
        lib.mkdir()
        (sysusers / "a.conf").write_text("m appmage users\nm appmage input\nm some-daemon disk\nm greeter seat\n")
        (lib / "tool").write_text(json.dumps({"memberOf": ["input"]}) + '\nusermod -aG input "$user"\n')
        (tree / "mkosi.postinst").write_text("useradd -m -G wheel,audio,render appmage\n")
        self.assertEqual(len(gate.problems(tree)), 5)

    def test_the_gate_leaves_out_the_build_tools_own_system(self):
        tree = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        for folder in ("mkosi.tools", "mkosi.cache/image"):
            sysusers = tree / folder / "usr/lib/sysusers.d"
            sysusers.mkdir(parents=True)
            (sysusers / "arch.conf").write_text("m root root\n")
        self.assertEqual(gate.problems(tree), [])


if __name__ == "__main__":
    unittest.main()
