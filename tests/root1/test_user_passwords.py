from __future__ import annotations
import json, pathlib, sys, unittest
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import users

dbus = users.dbus  # the one the module raises with, real or another test module's fake

# Passwords and password hashes never arrive from elsewhere (machine-groups-and-sync.md section 10,
# Fleets Phase 0): Root1 has no "sync" user action and sets a password only from plaintext typed here.


class FakeService:
    def __init__(self):
        self.calls = []
    def authorize(self, sender, action, session_agent=False):
        self.calls.append((sender, action, session_agent))


class UserPasswordTests(unittest.TestCase):
    def ops(self):
        return users.UserOperations(FakeService())

    def test_there_is_no_sync_action(self):
        ops = self.ops()
        with mock.patch.object(ops, "run") as run:
            with self.assertRaisesRegex(dbus.exceptions.DBusException, "Unsupported user operation"):
                ops.manage("sync", "ravi", json.dumps({"role": "admin", "passwordHash": "$6$x$y"}), ":1.5")
        run.assert_not_called()

    def test_a_password_hash_is_refused(self):
        ops = self.ops()
        with mock.patch.object(ops, "run") as run, mock.patch.object(ops, "update_record") as update:
            with self.assertRaisesRegex(dbus.exceptions.DBusException, "A password is required"):
                ops.manage("password", "ravi", json.dumps({"passwordHash": "$6$salt$hash"}), ":1.5")
        run.assert_not_called()
        update.assert_not_called()

    def test_a_plaintext_password_is_hashed_here(self):
        ops = self.ops()
        with mock.patch.object(ops, "inspect_record", side_effect=Exception("not homed")), \
                mock.patch.object(users, "generate_password_hash", return_value="$y$local") as gen, \
                mock.patch.object(ops, "run") as run:
            ops.manage("password", "ravi", json.dumps({"password": "typed here"}), ":1.5")
        gen.assert_called_once_with("typed here")
        self.assertEqual(["usermod", "-p", "$y$local", "ravi"], run.call_args.args[0])

    def test_an_administrator_cannot_reset_an_old_encrypted_homes_password(self):
        # A LUKS/fscrypt home made before 0.3 is still encrypted with its password: a new
        # hash would lock its owner out (disk-encryption-and-home-storage.md §5.5).
        for storage in ("luks", "fscrypt"):
            ops = self.ops()
            with mock.patch.object(ops, "inspect_record", return_value={"userName": "ravi", "storage": storage}), \
                    mock.patch.object(ops, "update_record") as update:
                with self.assertRaises(dbus.exceptions.DBusException) as caught:
                    ops.update_password("ravi", {"password": "new one"})
            self.assertEqual(caught.exception.get_dbus_name(), "org.appmage.Root1.Error.EncryptedHome")
            update.assert_not_called()

    def test_an_administrator_resets_a_subvolume_homes_password_by_record_update(self):
        ops = self.ops()
        with mock.patch.object(ops, "inspect_record", side_effect=lambda _u: {"userName": "ravi", "storage": "subvolume"}), \
                mock.patch.object(users, "generate_password_hash", return_value="$y$local"), \
                mock.patch.object(ops, "update_record") as update:
            ops.update_password("ravi", {"password": "new one"})
        self.assertEqual(update.call_args.args[1]["privileged"]["hashedPassword"], ["$y$local"])


if __name__ == "__main__":
    unittest.main()
