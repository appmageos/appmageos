from __future__ import annotations
import contextlib, json, pathlib, sys, unittest
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import users

dbus = users.dbus  # the one the module raises with, real or another test module's fake

# Passwords and password hashes never arrive from elsewhere (machine-groups-and-sync.md section 10,
# Fleets Phase 0): Root1 has no "sync" user action and sets a password only from plaintext typed here.


class FakeService:
    def sender_uid(self, _sender):
        return 1000


class UserPasswordTests(unittest.TestCase):
    def ops(self):
        ops = users.UserOperations(FakeService())
        ops.account_change = contextlib.nullcontext  # the lock: test_last_administrator.py
        return ops

    def test_a_persons_name_holds_no_markup(self):
        # The sign-in screen and other accounts show it.
        for name in ("<b>Ravi</b>", 'Ravi" x="', "Ravi\nroot", "R" * 257):
            ops = self.ops()
            with mock.patch.object(ops, "inspect_record", return_value={"userName": "ravi"}), \
                    mock.patch.object(ops, "run") as run, mock.patch.object(ops, "update_record") as update:
                with self.assertRaisesRegex(dbus.exceptions.DBusException, "name can't contain"):
                    ops.update_profile("ravi", {"realName": name})
            run.assert_not_called()
            update.assert_not_called()
        self.assertEqual(users.display_name("Zoë O'Neill-Ravi, மகேஷ்"), "Zoë O'Neill-Ravi, மகேஷ்")
        self.assertEqual(users.display_name(None), "")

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
                mock.patch.object(users.subprocess, "run") as after, mock.patch.object(ops, "run") as run:
            ops.manage("password", "ravi", json.dumps({"password": "typed here"}), ":1.5")
        gen.assert_called_once_with("typed here")
        self.assertEqual(["usermod", "-p", "$y$local", "ravi"], run.call_args.args[0])
        self.assertEqual([["faillock", "--user", "ravi", "--reset"]], [call.args[0] for call in after.call_args_list],
                         "ten wrong ones before it don't keep the person out")

    def own(self, payload, verdict=None):
        """Someone changes the password of the account they are signed in to (not a homed one)."""
        ops = self.ops()
        with mock.patch.object(users.authorization.pwd, "getpwnam", return_value=mock.Mock(pw_uid=1000)), \
                mock.patch.object(ops, "inspect_record", side_effect=Exception("not homed")), \
                mock.patch.object(users, "generate_password_hash", return_value="$y$new"), \
                mock.patch.object(users.password_check, "verify", return_value=verdict) as verify, \
                mock.patch.object(users.subprocess, "run"), \
                mock.patch.object(ops, "run") as run:
            try:
                ops.manage("password", "ravi", json.dumps(payload), ":1.5")
                return run, verify, None
            except dbus.exceptions.DBusException as error:
                return run, verify, error.get_dbus_name()

    def test_ones_own_password_needs_the_current_one(self):
        run, verify, error = self.own({"password": "new"})
        self.assertEqual(error, "org.appmage.Root1.Error.InvalidArgument")
        verify.assert_not_called()
        run.assert_not_called()
        run, verify, error = self.own({"password": "new", "currentPassword": "guess"}, users.password_check.WRONG)
        self.assertEqual(error, "org.appmage.Root1.Error.BadSecret")
        run.assert_not_called()
        run, _verify, error = self.own({"password": "new", "currentPassword": "old"}, users.password_check.UNAVAILABLE)
        self.assertEqual(error, "org.appmage.Root1.Error.OperationFailed")
        run.assert_not_called()
        run, verify, error = self.own({"password": "new", "currentPassword": "old"}, users.password_check.CORRECT)
        self.assertIsNone(error)
        verify.assert_called_once_with("ravi", "old")
        self.assertEqual(["usermod", "-p", "$y$new", "ravi"], run.call_args.args[0])

    def test_the_password_reaches_the_verifier_on_standard_input_only(self):
        seen = {}
        def run(argv, secret):
            seen.update(argv=argv, input=secret)
            return 0
        self.assertEqual(users.password_check.verify("ravi", "s3cret", run=run), users.password_check.CORRECT)
        self.assertEqual((seen["argv"], seen["input"]), (["/usr/bin/appmage-pam-auth", "ravi"], b"s3cret"))
        for code, verdict in ((1, "wrong"), (2, "unavailable"), (127, "unavailable")):
            self.assertEqual(users.password_check.verify("ravi", "x", run=lambda *_: code), verdict)
        for empty in ("", "a\0b", "x" * 5000):
            self.assertEqual(users.password_check.verify("ravi", empty, run=self.fail), "wrong")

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

    def test_a_reset_that_homed_does_not_show_yet_is_not_called_a_failure(self):
        ops, waits = self.ops(), dbus.exceptions.DBusException("not confirmed", name=users.UNCONFIRMED)
        with mock.patch.object(ops, "inspect_record", side_effect=lambda _u: {"userName": "ravi", "storage": "subvolume"}), \
                mock.patch.object(users, "generate_password_hash", return_value="$y$local"), \
                mock.patch.object(ops, "update_record", side_effect=waits):
            with self.assertRaises(dbus.exceptions.DBusException) as caught:
                ops.update_password("ravi", {"password": "new one"})
        self.assertEqual(caught.exception.get_dbus_name(), users.UNCONFIRMED)


if __name__ == "__main__":
    unittest.main()
