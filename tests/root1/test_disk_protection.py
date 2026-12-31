"""Root1's side of this computer's drive encryption (disk-encryption-and-home-storage.md §5.8, §7, Q5).

DiskProtection against a fake LUKS2 container (disk_fakes.FakeLuks): polkit gating per method,
status without a secret, showing and replacing the recovery key (in the spec's order, so there is
never a moment without a working key), turning automatic unlock back on, rate limits, and the login
screen's password reset with this computer's recovery key. The key never reaches argv or a log."""
from __future__ import annotations

import contextlib
import io
import json
import logging
import pathlib
import re
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())
import appmage_disk_protection as shared  # noqa: E402
from appmage_dbus_server import disk_protection, recovery_key  # noqa: E402
from disk_fakes import TEST_KEY, FakeLuks, make_disk  # noqa: E402
from root1_call import Root  # noqa: E402

POLKIT = ROOT / "mkosi.extra/usr/share/polkit-1"
_patches = []
GREETER = 953


def setUpModule():
    isolate(_patches)


def tearDownModule():
    restore(_patches)


def error_name(error):
    return getattr(error, "name", None) or error.get_dbus_name()


class Captured:
    """Every log record (all loggers, DEBUG and up) and everything printed, as one text."""

    def __enter__(self):
        self.stream = io.StringIO()
        self.handler = logging.StreamHandler(self.stream)
        self.handler.setLevel(logging.DEBUG)
        self.root = logging.getLogger()
        self.level = self.root.level
        self.root.addHandler(self.handler)
        self.root.setLevel(logging.DEBUG)
        self.out, self.err = io.StringIO(), io.StringIO()
        self.redirects = contextlib.ExitStack()
        self.redirects.enter_context(contextlib.redirect_stdout(self.out))
        self.redirects.enter_context(contextlib.redirect_stderr(self.err))
        return self

    def __exit__(self, *exc):
        self.redirects.close()
        self.root.removeHandler(self.handler)
        self.root.setLevel(self.level)
        return False

    @property
    def text(self):
        return self.stream.getvalue() + self.out.getvalue() + self.err.getvalue()


class Base(unittest.TestCase):
    def setUp(self):
        self.service = mock.Mock(spec=["sender_uid", "run_command"])
        self.service.sender_uid.return_value = 1000
        self.luks = FakeLuks()
        self.users = mock.Mock()
        self.users.validate_username.side_effect = lambda u: u
        self.users.parse_payload.side_effect = lambda raw: json.loads(raw)
        self.users.existing_record.return_value = {"userName": "meera", "memberOf": ["users", "wheel"]}
        self.dp, _ = make_disk(self, self.service, self.luks, users=self.users)
        self.dp.clock = lambda: self.now
        self.now = 1000.0

    def stored(self):
        return self.dp.read_key()

    def assert_no_key_in_argv(self, *keys):
        for args, _input in self.luks.calls:
            joined = " ".join(args)
            for key in keys:
                self.assertNotIn(key, joined)
                self.assertNotIn(key.replace("-", ""), joined)


class GatingTests(Base):
    METHODS = {"DiskRecoveryKeyShow": ("show", "org.appmage.disk.recovery-key.show"),
               "DiskRecoveryKeyRotate": ("rotate", "org.appmage.disk.recovery-key.rotate"),
               "DiskTpmReseal": ("reseal", "org.appmage.disk.tpm.reseal")}

    def test_each_method_authorizes_its_own_action_with_a_one_time_approval(self):
        # Never the administrator window: each action spends its own approval.
        for name, (method, action) in self.METHODS.items():
            with self.subTest(name), mock.patch.object(shared, "reseal"):
                root = Root(approval="disk.recovery-key")
                root.call(name, getattr(self.dp, method))
                self.assertEqual(root.asked, [(action, True)])
                with self.assertRaises(FakeDBusException):
                    root.call(name, self.fail)

    def test_refused_authorization_runs_nothing(self):
        for name, (method, _action) in self.METHODS.items():
            for root in (Root(window=True), Root(admin=False, approval="disk.recovery-key"), Root(agent=False, polkit=False)):
                with self.subTest(name), self.assertRaises(FakeDBusException):
                    root.call(name, getattr(self.dp, method))
        self.assertEqual(self.luks.calls, [])
        self.assertEqual(self.stored(), TEST_KEY)

    def test_status_needs_no_polkit_and_carries_no_secret(self):
        with mock.patch.object(shared, "luks_metadata", return_value={"tokens": self.luks.tokens}):
            status = self.dp.status()
        self.assertEqual(status["encrypted"], True)
        self.assertEqual(status["keyStored"], True)
        self.assertEqual(status["tpmBound"], True)
        self.assertEqual(status["homeLimitsMode"], "squota")
        self.assertNotIn(TEST_KEY, json.dumps(status))
        self.assertNotIn(TEST_KEY.replace("-", ""), json.dumps(status))

    def test_status_of_an_unencrypted_computer(self):
        dp, _ = make_disk(self, self.service, FakeLuks(), encrypted=False)
        status = dp.status()
        self.assertEqual(status["encrypted"], False)
        self.assertEqual(status["keyStored"], False)
        self.assertEqual(status["reason"], "live")
        dp.installed_marker.parent.mkdir(parents=True, exist_ok=True)
        dp.installed_marker.write_text("{}")
        self.assertEqual(dp.status()["reason"], "installed-before")

    def test_the_installed_marker_is_the_one_that_is_written(self):
        marker = str(sys.modules[type(self.dp).__module__].INSTALLED_MARKER)
        written = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-mark-installed").read_text()
        self.assertIn(f'mv "$tmp" "${{VAR_ROOT}}{marker.removeprefix("/var")}"', written)

    def test_dbus_methods_route_to_disk_protection(self):
        server = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        for method, call in (("DiskProtectionStatus(self)", "self.disk_protection.status_json()"),
                             ("DiskRecoveryKeyShow(self, sender=None)", "self.disk_protection.show(sender)"),
                             ("DiskRecoveryKeyRotate(self, sender=None)", "self.disk_protection.rotate(sender)"),
                             ("DiskTpmReseal(self, sender=None)", "self.disk_protection.reseal(sender)"),
                             ("DiskRecoveryPasswordReset(self, username, payload_json, sender=None)",
                              "self.disk_protection.reset_password(username, payload_json, sender)"),
                             ("UsersSetHomeLimit(self, username, payload_json, sender=None)",
                              "self.users.set_home_limit(username, payload_json, sender)")):
            self.assertIn(f"def {method}:", server)
            self.assertIn(call, server)
        rootctl = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-rootctl").read_text()
        self.assertIn("DiskProtectionStatus", rootctl)
        self.assertNotIn("DiskRecoveryKeyShow", rootctl, "the recovery key has no rootctl command")


class PolkitTests(unittest.TestCase):
    ACTIONS = ("org.appmage.disk.recovery-key.show", "org.appmage.disk.recovery-key.rotate",
               "org.appmage.disk.tpm.reseal", "org.appmage.users.home-limit")

    def test_actions_are_interactive_admin_for_an_active_session_only(self):
        policy = (POLKIT / "actions/org.appmage.subsystem.policy").read_text()
        for action in self.ACTIONS:
            with self.subTest(action=action):
                block = re.search(rf'<action id="{re.escape(action)}">(.*?)</action>', policy, re.S)
                self.assertIsNotNone(block, "action missing")
                body = block.group(1)
                self.assertIn("<allow_any>no</allow_any>", body)
                self.assertIn("<allow_inactive>no</allow_inactive>", body)
                self.assertIn("<allow_active>auth_admin</allow_active>", body)
                self.assertNotIn("auth_admin_keep", body, "never _keep (§5.8)")

    def test_the_session_agent_rule_lists_them(self):
        rule = (POLKIT / "rules.d/35-appmage-session-agent.rules").read_text()
        for action in self.ACTIONS:
            self.assertIn(f'action.id === "{action}"', rule)
        self.assertNotIn("machine-lost", rule)


class ShowTests(Base):
    def test_shows_the_stored_key_and_audits_without_it(self):
        with Captured() as seen:
            result = json.loads(self.dp.show(":1.5"))
        self.assertEqual(result, {"recoveryKey": TEST_KEY})
        self.assertIn("audit: recovery key shown to uid 1000", seen.text)
        self.assertNotIn(TEST_KEY, seen.text)
        self.assertNotIn(TEST_KEY.replace("-", ""), seen.text)

    def test_rate_limited_per_caller(self):
        for _ in range(disk_protection.SHOW_LIMIT):
            self.dp.show(":1.5")
        with self.assertRaises(FakeDBusException) as refused:
            self.dp.show(":1.5")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RateLimited")
        self.service.sender_uid.return_value = 1001
        self.dp.show(":1.6")  # another administrator has their own count
        self.service.sender_uid.return_value = 1000
        self.now += disk_protection.RATE_WINDOW + 1
        self.dp.show(":1.5")

    def test_not_encrypted_and_missing_copy(self):
        dp, _ = make_disk(self, self.service, FakeLuks(), encrypted=False)
        with self.assertRaises(FakeDBusException) as refused:
            dp.show(":1.5")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.NotEncrypted")
        dp, _ = make_disk(self, self.service, FakeLuks(), store=False)
        with self.assertRaises(FakeDBusException) as refused:
            dp.show(":1.5")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RecoveryKeyMissing")

    def test_a_copy_others_can_read_is_not_trusted(self):
        self.dp.key_file.chmod(0o644)
        self.assertIsNone(self.dp.read_key())


class RotateTests(Base):
    def test_replaces_the_key_in_the_spec_order(self):
        with Captured() as seen:
            new = json.loads(self.dp.rotate(":1.5"))["recoveryKey"]
        self.assertNotEqual(new, TEST_KEY)
        self.assertTrue(recovery_key.is_key(new))
        self.assertEqual(self.stored(), new)
        self.assertTrue(self.luks.opens(new))
        self.assertFalse(self.luks.opens(TEST_KEY), "the old key stops working")
        recovery = [t for t in self.luks.tokens.values() if t["type"] == "systemd-recovery"]
        self.assertEqual(len(recovery), 1)
        self.assertEqual(self.luks.slots[recovery[0]["keyslots"][0]], new)
        self.assertIn("1", self.luks.slots, "the TPM2 slot is untouched")
        steps = [" ".join(a[:3]) for a, _ in self.luks.calls if a[1] != "luksDump"]
        self.assertEqual(steps, ["cryptsetup luksAddKey --batch-mode", "cryptsetup token import",
                                 "cryptsetup luksKillSlot --batch-mode", "cryptsetup token remove"])
        added = next(a for a, _ in self.luks.calls if a[1] == "luksAddKey")
        self.assertIn(" --pbkdf pbkdf2 ", " ".join(added), "the new key is made here: no costly derivation (§5.2)")
        self.assert_no_key_in_argv(TEST_KEY, new)
        for key in (TEST_KEY, new):
            self.assertNotIn(key, seen.text)
            self.assertNotIn(key.replace("-", ""), seen.text)
        self.assertEqual(list(self.dp.scratch_root.glob("disk-key.*")), [], "scratch key files are removed")

    def test_a_crash_at_any_step_leaves_a_working_stored_key(self):
        for step in ("cryptsetup luksAddKey", "cryptsetup token", "store", "cryptsetup luksKillSlot"):
            with self.subTest(step=step):
                self.setUp()
                if step == "store":
                    patch = mock.patch.object(shared, "store_recovery_key", side_effect=OSError(28, "No space"))
                else:
                    self.luks.crash_at = step
                    patch = contextlib.nullcontext()
                with patch, self.assertRaises((KeyboardInterrupt, OSError)):
                    self.dp.rotate(":1.5")
                stored = self.stored()
                self.assertIsNotNone(stored, "the stored copy is never missing")
                self.assertTrue(self.luks.opens(stored), "the stored copy always opens the drive")
                if step != "cryptsetup luksKillSlot":
                    self.assertEqual(stored, TEST_KEY)
                    self.assertTrue(self.luks.opens(TEST_KEY), "the old key is wiped only after the new one is stored")
                self.assertEqual(list(self.dp.scratch_root.glob("disk-key.*")), [])

    def test_a_failed_tool_leaves_the_old_key(self):
        for tool in ("cryptsetup luksAddKey", "cryptsetup token"):
            with self.subTest(tool=tool):
                self.setUp()
                self.luks.fail = {tool}
                with self.assertRaises(FakeDBusException):
                    self.dp.rotate(":1.5")
                self.assertEqual(self.stored(), TEST_KEY)
                self.assertTrue(self.luks.opens(TEST_KEY))

    def test_without_the_stored_copy_nothing_changes(self):
        dp, _ = make_disk(self, self.service, self.luks, store=False)
        with self.assertRaises(FakeDBusException) as refused:
            dp.rotate(":1.5")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RecoveryKeyMissing")
        self.assertEqual([a for a, _ in self.luks.calls], [])

    def test_rate_limited(self):
        for _ in range(disk_protection.CHANGE_LIMIT):
            self.dp.rotate(":1.5")
        with self.assertRaises(FakeDBusException) as refused:
            self.dp.rotate(":1.5")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RateLimited")


class ResealTests(Base):
    def test_success_clears_lost_and_the_failure_notice(self):
        self.dp.update_state(lost={"at": 1, "by": "portal"}, resealNotice="failed", resealFailedAt=5)
        with mock.patch.object(shared, "reseal") as reseal:
            self.assertEqual(json.loads(self.dp.reseal(":1.5")), {"ok": True})
        reseal.assert_called_once()
        state = self.dp.read_state()
        for gone in ("lost", "resealNotice", "resealFailedAt"):
            self.assertNotIn(gone, state)
        self.assertIs(state["firstBootResealDone"], True)
        self.assertIsInstance(state["resealedAt"], int)

    def test_failure_is_recorded_for_the_settings_card(self):
        with mock.patch.object(shared, "reseal", side_effect=shared.DiskProtectionError("reseal", "x", code="RESEAL_FAILED")):
            with self.assertRaises(FakeDBusException) as caught:
                self.dp.reseal(":1.5")
        self.assertEqual(error_name(caught.exception), "org.appmage.Root1.Error.ResealFailed")
        self.assertEqual(self.dp.read_state()["resealNotice"], "failed")

    def test_the_reseal_binds_pcr_12_and_the_signed_policy_never_pcr_7(self):
        # 0.3: Secure Boot changes never ask for the recovery key.
        pub = pathlib.Path(self.dp.var_root) / "unlock.pem"
        pub.write_text("pub")
        with mock.patch.object(shared, "PCR_PUBLIC_KEY_PATHS", (pub,)):
            self.dp.reseal(":1.5")
        enroll = next(args for args, _ in self.luks.calls if args[0] == "systemd-cryptenroll")
        self.assertIn("--tpm2-pcrs=12", enroll)
        self.assertIn("--tpm2-public-key-pcrs=11", enroll)
        self.assertFalse(any("7" in a.split("=", 1)[-1].split("+") for a in enroll if a.startswith("--tpm2-pcrs=")))

    def test_a_silent_chip_changes_nothing_and_settings_says_so(self):
        for silent in ("no device", "errors"):
            with self.subTest(silent):
                pub = pathlib.Path(self.dp.var_root) / "unlock.pem"
                pub.write_text("pub")
                shared.ACPI_TPM2.write_text("")
                if silent == "no device":
                    shared.TPM_DEVICE.unlink()
                else:
                    shared.TPM_DEVICE.write_text("")
                    self.luks.chip = "silent"
                before = json.dumps(self.luks.tokens)
                with mock.patch.object(shared, "PCR_PUBLIC_KEY_PATHS", (pub,)), self.assertRaises(FakeDBusException) as caught:
                    self.dp.reseal(":1.5")
                self.assertEqual(json.dumps(self.luks.tokens), before)
                self.assertEqual(error_name(caught.exception), "org.appmage.Root1.Error.SecurityChipSilent")
                self.assertEqual(self.dp.read_state()["resealNotice"], "chip")

    def test_the_reseal_replaces_a_slot_with_the_same_binding(self):
        # 2026-12-17: after a cleared TPM the old slot has the same PCRs, key and policy hash.
        # systemd-cryptenroll then keeps it ("already enrolled, executing no operation") and the
        # re-seal reported success while every boot still asked for the recovery key.
        pub = pathlib.Path(self.dp.var_root) / "unlock.pem"
        pub.write_text("pub")
        with mock.patch.object(shared, "PCR_PUBLIC_KEY_PATHS", (pub,)):
            self.luks.tpm_knows.clear()
            self.dp.reseal(":1.5")
        tpm2 = [t for t in self.luks.tokens.values() if t["type"] == "systemd-tpm2"]
        self.assertEqual([t["sealed"] for t in tpm2], ["reseal-1"])

    def test_a_change_waits_for_the_lock_then_answers_busy(self):
        with mock.patch.object(disk_protection, "BUSY_WAIT", 0.3), shared.state_lock(self.dp.lock_dir), \
                mock.patch.object(shared, "reseal") as reseal:
            # flock is per open file description: a second open of the directory contends.
            with self.assertRaises(FakeDBusException) as caught:
                self.dp.reseal(":1.5")
        self.assertEqual(error_name(caught.exception), "org.appmage.Root1.Error.Busy")
        reseal.assert_not_called()


class ResetPasswordTests(Base):
    def setUp(self):
        super().setUp()
        self.service.sender_uid.return_value = GREETER
        patch = mock.patch.object(self.dp, "greeter_uid", return_value=GREETER)
        patch.start()
        self.addCleanup(patch.stop)

    def reset(self, key=TEST_KEY, username="meera", password="new-pass-1"):
        return self.dp.reset_password(username, json.dumps({"recoveryKey": key, "password": password}), ":1.9")

    def test_a_reset_homed_has_not_confirmed_is_in_the_audit_log_and_keeps_its_name(self):
        name = "org.appmage.Root1.Error.ChangeNotConfirmed"
        self.users.update_password.side_effect = FakeDBusException("not confirmed yet", name=name)
        with Captured() as seen, self.assertRaises(FakeDBusException) as caught:
            self.reset()
        self.assertEqual(error_name(caught.exception), name)
        self.assertIn("audit: password of meera reset with the recovery key by uid 953, not confirmed", seen.text)
        self.assertNotIn(TEST_KEY, seen.text)
        self.assertNotIn("new-pass-1", seen.text)

    def test_the_greeter_resets_an_administrators_password_with_the_machine_key(self):
        with Captured() as seen:
            result = json.loads(self.reset(TEST_KEY.upper().replace("-", " ")))
        self.assertEqual(result, {"success": True, "username": "meera"})
        self.users.update_password.assert_called_once_with("meera", {"password": "new-pass-1"})
        check = [(a, i) for a, i in self.luks.calls if a[:2] == ["cryptsetup", "open"]]
        self.assertEqual(check[0][0][:4], ["cryptsetup", "open", "--test-passphrase", "--key-file=-"])
        self.assertEqual(check[0][1], TEST_KEY, "the key goes over stdin only")
        self.assert_no_key_in_argv(TEST_KEY)
        self.assertNotIn(TEST_KEY, seen.text)
        self.assertNotIn(TEST_KEY.replace("-", ""), seen.text)
        self.assertNotIn("new-pass-1", seen.text)

    def test_only_the_login_screen_may_ask(self):
        for uid in (1000, 0, None):
            with self.subTest(uid=uid):
                self.service.sender_uid.return_value = uid
                with self.assertRaises(FakeDBusException) as refused:
                    self.reset()
                self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.NotAuthorized")
        self.assertEqual(self.luks.calls, [])
        self.users.update_password.assert_not_called()

    def test_only_an_administrator(self):
        self.users.existing_record.return_value = {"userName": "ana", "memberOf": ["users"]}
        with self.assertRaises(FakeDBusException) as refused:
            self.reset(username="ana")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.NotAuthorized")
        self.assertEqual(self.luks.calls, [])

    def test_not_on_an_unencrypted_computer(self):
        dp, _ = make_disk(self, self.service, self.luks, encrypted=False, users=self.users)
        with mock.patch.object(dp, "greeter_uid", return_value=GREETER), self.assertRaises(FakeDBusException) as refused:
            dp.reset_password("meera", json.dumps({"recoveryKey": TEST_KEY, "password": "x"}), ":1.9")
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.NotEncrypted")

    def test_malformed_keys_never_reach_cryptsetup(self):
        for bad in ("", "abc", TEST_KEY[:-1], None):
            with self.subTest(bad=bad), self.assertRaises(FakeDBusException) as refused:
                self.reset(bad)
            self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.InvalidArgument")
        self.assertEqual(self.luks.calls, [])

    def test_wrong_keys_back_off_and_a_right_key_resets_the_count(self):
        wrong = recovery_key.make()
        with self.assertRaises(FakeDBusException) as refused:
            self.reset(wrong)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.BadSecret")
        with self.assertRaises(FakeDBusException) as refused:
            self.reset(TEST_KEY)  # even the right key waits out the backoff
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RateLimited")
        self.now += 2
        with self.assertRaises(FakeDBusException):
            self.reset(wrong)
        self.now += 3
        with self.assertRaises(FakeDBusException) as refused:
            self.reset(TEST_KEY)
        self.assertEqual(error_name(refused.exception), "org.appmage.Root1.Error.RateLimited", "2**2 s after two")
        self.now += 2
        self.reset(TEST_KEY)
        self.assertEqual(self.dp._reset_failures, (0, 0.0))
        self.users.update_password.assert_called_once()

    def test_the_wait_is_capped(self):
        self.dp._reset_failures = (20, 0.0)
        with self.assertRaises(FakeDBusException):
            self.reset(recovery_key.make())
        self.assertLessEqual(self.dp._reset_failures[1] - self.now, disk_protection.RESET_MAX_DELAY)


if __name__ == "__main__":
    unittest.main()
