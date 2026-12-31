"""Reinstalling and keeping the files keeps the person's account.

Before, a "retain" reinstall ran provision_first_person on the kept /var and
failed with ACCOUNT_EXISTS, because the account it wanted to create was already
there. Now the account on the kept drive stays as it is: its password is
checked the way homed checks it (the record's hashed password) while the plan
is made and again before the first write, and nothing is created.

disk-encryption-and-home-storage.md §5.4: homes are
subvolumes with no key slot of their own. On a protected install the kept var
is a LUKS2 container: the recovery key alone opens it (stdin only) and is the
proof; no account password is asked.
"""
import base64
import contextlib
import ctypes.util
import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.test_install_time_home import INSTALLER, PASSWORD, PROFILE, STAGED, USERCTL, FakeTarget, REAL_RUN, ENSURE_KEY, fake_crypt, _var_as_is


def setUpModule():
    # Homed and the account are under test here, not mounts (see _var_as_is).
    patcher = mock.patch.object(INSTALLER, "var_in_host_namespace", _var_as_is)
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)

KEY = INSTALLER.recovery_key.make()
# Nothing that opens, attaches or starts anything (signature checks run openssl).
OPENERS = ("cryptsetup", "losetup", "systemd-run", "mount", USERCTL)


class KeptHome(unittest.TestCase):
    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)
        key_dir = self.var / "lib/systemd/home"
        REAL_RUN([str(ENSURE_KEY), str(key_dir)], check=True)
        (self.var / "home").mkdir(parents=True)
        self.fake = FakeTarget(self.var)
        self.fake._home()  # an installed person's home: subvolume plus a target-signed record

    def snapshot(self):
        return {str(p.relative_to(self.var)): p.read_bytes() for p in self.var.rglob("*") if p.is_file()}

    def keep(self, password=PASSWORD, username="meera", fake=None, **kwargs):
        fake = fake or self.fake
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=fake), \
                mock.patch.object(INSTALLER, "_crypt_matches", side_effect=fake_crypt):
            return INSTALLER.kept_first_person(self.var, username, password, **kwargs)


class KeptFirstPersonTest(KeptHome):
    def test_the_right_password_keeps_the_account_and_writes_nothing(self):
        before = self.snapshot()
        with self.assertLogs("appmage-installerd", level="DEBUG") as logs:
            kept = self.keep()
        self.assertEqual(kept, STAGED)
        self.assertEqual(self.fake.creates(), [], "no account is created")
        self.assertFalse(any(c[0][0] == "systemd-run" for c in self.fake.calls))
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(any(PASSWORD in line for line in logs.output))

    def test_the_password_is_checked_against_the_record_only(self):
        # A subvolume home has no key slot: nothing is opened, attached or run.
        self.keep()
        self.assertFalse(any(c[0][0] in OPENERS for c in self.fake.calls))

    def test_a_wrong_password_is_refused_with_its_own_code_and_never_shown(self):
        before = self.snapshot()
        with self.assertLogs("appmage-installerd", level="DEBUG") as logs:
            INSTALLER.LOG.debug("start")
            with self.assertRaises(INSTALLER.InstallerError) as raised:
                self.keep("not the password")
        self.assertEqual(raised.exception.code, "ACCOUNT_PASSWORD_WRONG")
        self.assertNotIn("not the password", str(raised.exception))
        self.assertFalse(any("not the password" in line for line in logs.output))
        self.assertFalse(any(c[0][0] in OPENERS for c in self.fake.calls))
        self.assertEqual(self.snapshot(), before)

    def test_a_check_that_cannot_run_says_so_and_is_not_a_wrong_password(self):
        with mock.patch.object(INSTALLER, "_crypt_matches", side_effect=OSError("no libcrypt")), \
                self.assertRaises(INSTALLER.InstallerError) as raised:
            INSTALLER.kept_first_person(self.var, "meera", PASSWORD)
        self.assertEqual(raised.exception.code, "KEPT_ACCOUNT_UNCHECKED")

    def test_another_username_is_not_found(self):
        with self.assertRaises(INSTALLER.InstallerError) as raised:
            self.keep(username="ravi")
        self.assertEqual(raised.exception.code, "KEPT_ACCOUNT_NOT_FOUND")

    def test_a_record_that_does_not_verify_is_never_kept(self):
        self.fake._home(signed=False)
        with self.assertRaises(INSTALLER.InstallerError) as raised:
            self.keep()
        self.assertEqual(raised.exception.code, "KEPT_ACCOUNT_DAMAGED")

    def test_on_an_encrypted_var_the_recovery_key_is_the_proof(self):
        # The key that opened the var is enough; no password is asked or checked.
        with mock.patch.object(INSTALLER, "_crypt_matches", side_effect=AssertionError("password checked")):
            self.assertEqual(self.keep(None, check_password=False), STAGED)

    def test_an_unencrypted_home_is_checked_against_its_record_only(self):
        identity = self.var / "lib/systemd/home/meera.identity"
        record = json.loads(identity.read_text())
        record.pop("signature")
        record.update(storage="directory", imagePath="/home/meera")
        identity.write_text(json.dumps(__import__("tests.test_install_time_home", fromlist=["sign_record"]).sign_record(self.var / "lib/systemd/home", record)))
        self.assertEqual(self.keep()["storage"], "directory")
        self.assertFalse(any(c[0][0] in OPENERS for c in self.fake.calls))

    def test_a_kept_drive_without_accounts_makes_a_new_one(self):
        empty = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, empty, ignore_errors=True)
        self.assertIsNone(INSTALLER.kept_first_person(empty, "meera", PASSWORD))

    def test_after_the_check_it_only_confirms_the_account_is_still_there(self):
        self.assertEqual(self.keep("anything", check_password=False), STAGED)
        self.assertFalse(any(c[0][0] in OPENERS for c in self.fake.calls))


class HomedPasswordHashTest(unittest.TestCase):
    """_crypt_matches is libcrypt's crypt(3) with the stored hash as the setting."""

    def setUp(self):
        name = next((n for n in ("libcrypt.so.2", "libcrypt.so.1", ctypes.util.find_library("crypt")) if n and self._loads(n)), None)
        if not name:
            self.skipTest("no libcrypt on this host")
        self.lib = name

    @staticmethod
    def _loads(name):
        try:
            ctypes.CDLL(name)
            return True
        except OSError:
            return False

    def test_a_sha512_crypt_hash_matches_only_its_password(self):
        hashed = REAL_RUN(["openssl", "passwd", "-6", "-stdin"], input=PASSWORD, capture_output=True, text=True, check=True).stdout.strip()
        with mock.patch.object(INSTALLER, "LIBCRYPT", self.lib):
            self.assertTrue(INSTALLER._crypt_matches(PASSWORD, hashed))
            self.assertFalse(INSTALLER._crypt_matches(PASSWORD + "x", hashed))
            self.assertTrue(INSTALLER.record_accepts_password({"privileged": {"hashedPassword": ["!locked", hashed]}}, PASSWORD))
            self.assertFalse(INSTALLER.record_accepts_password({"privileged": {}}, PASSWORD))


def done(stdout=""):
    return subprocess.CompletedProcess([], 0, stdout, "")


class ReinstallPlanTest(unittest.TestCase):
    """CreateReinstallPlan "retain" checks the kept account while planning."""

    def disk(self):
        g = 1024 ** 3
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": INSTALLER._ESP_PARTTYPE, "partlabel": "EFI", "size": g},
            {"type": "part", "path": "/dev/vdb2", "parttype": INSTALLER._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 6 * g},
            {"type": "part", "path": "/dev/vdb3", "parttype": INSTALLER._VAR_PARTTYPE, "partlabel": "var", "size": 80 * g},
            {"type": "part", "path": "/dev/vdb4", "parttype": INSTALLER._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": g},
        ]
        return {"stableId": "S", "path": "/dev/vdb", "size": 200 * g, "model": "m", "serial": "s", "estimatedFreeBytes": 0, "children": children}

    def plan(self, mode, password, check, *, encrypted=False, key=None, encrypt=None):
        svc = INSTALLER.InstallerService.__new__(INSTALLER.InstallerService)
        svc.plans = {}
        svc.sender_uid = lambda sender: 999
        svc._tpm_status = {"available": True, "reason": None}
        fields = {**PROFILE, "carryFiles": {"folders": ["Documents"]},
                  "appmageAccount": {"email": "a@example.org", "name": "A"}}
        if encrypt:
            fields["encrypt"] = True  # encryption is off unless the person asks for it
        if password is not None:
            fields["password"] = password
        if key is not None:
            fields["recoveryKey"] = key
        if encrypt is not None:
            fields["encrypt"] = encrypt
        profile = json.dumps(fields)
        disk = self.disk()
        disk["appmageVarEncrypted"] = encrypted
        with mock.patch.object(INSTALLER, "inventory", return_value=[disk]), \
                mock.patch.object(INSTALLER, "source_disks", return_value=set()), \
                mock.patch.object(INSTALLER, "find_existing_esp", return_value="/dev/vdb1"), \
                mock.patch.object(INSTALLER, "live_coexist_source", return_value={"rootBytes": 5 * 1024 ** 3}), \
                mock.patch.object(INSTALLER.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(INSTALLER, "carried_files", return_value={"folders": ["Documents"], "bytes": 10}) as carried, \
                mock.patch.object(INSTALLER, "check_kept_account", side_effect=check) as checked, \
                mock.patch.object(INSTALLER, "validated_profile", side_effect=self.validated) as self.validated_mock:
            reply = json.loads(svc.CreateReinstallPlan("S", mode, profile))
        return reply, svc.plans[reply["id"]], checked, carried

    @staticmethod
    def validated(raw, require_password=True, **kw):
        password = json.loads(raw).get("password")
        if require_password and not password:
            raise INSTALLER.ProfileError("PASSWORD_REQUIRED", "A password is required.")
        return dict(PROFILE), password

    def test_keeping_files_keeps_the_account_with_no_new_key_and_nothing_carried_into_it(self):
        reply, private, checked, carried = self.plan("retain", "pw", lambda dev, user, pw, key=None: (dict(STAGED), False))
        checked.assert_called_once_with("/dev/vdb3", "meera", "pw", key=None)
        self.assertTrue(reply["keepsAccount"])
        self.assertNotIn("recoveryKey", reply, "a kept drive keeps its own recovery key")
        self.assertEqual(reply["encryption"], {"available": False, "enabled": False, "reason": "kept"})
        self.assertFalse(reply["keptDriveEncrypted"])
        self.assertNotIn("carry", reply)
        self.assertNotIn("_carry", private)
        self.assertNotIn("_account", private)
        carried.assert_not_called()

    def test_an_encrypted_kept_drive_needs_only_its_recovery_key(self):
        # Step 2 asks for the recovery key alone; the daemon normalizes it.
        typed = KEY.upper().replace("-", " ")
        reply, private, checked, _carried = self.plan(
            "retain", None, lambda dev, user, pw, key=None: (dict(STAGED), True), encrypted=True, key=typed)
        checked.assert_called_once_with("/dev/vdb3", "meera", None, key=typed)
        self.assertEqual(self.validated_mock.call_args.kwargs["require_password"], False)
        self.assertTrue(reply["keepsAccount"])
        self.assertTrue(reply["keptDriveEncrypted"])
        self.assertEqual(reply["encryption"], {"available": False, "enabled": True, "reason": "kept"})
        self.assertNotIn("recoveryKey", reply)
        self.assertEqual(private["_keptKey"], KEY)
        self.assertNotIn(KEY, json.dumps(reply))

    def test_an_encrypted_kept_drive_without_a_key_asks_for_it(self):
        def needs_key(dev, user, pw, key=None):
            raise INSTALLER.InstallerError("RECOVERY_KEY_REQUIRED", "This drive is encrypted.")
        with self.assertRaises(Exception) as refused:
            self.plan("retain", "pw", needs_key, encrypted=True)
        self.assertTrue(str(refused.exception).startswith("RECOVERY_KEY_REQUIRED:"))

    def test_a_wrong_recovery_key_refuses_the_plan_and_is_never_shown(self):
        def wrong(dev, user, pw, key=None):
            raise INSTALLER.InstallerError("RECOVERY_KEY_WRONG", "That recovery key doesn't open this drive.")
        typed = INSTALLER.recovery_key.make()
        with self.assertRaises(Exception) as refused:
            self.plan("retain", None, wrong, encrypted=True, key=typed)
        self.assertTrue(str(refused.exception).startswith("RECOVERY_KEY_WRONG:"))
        self.assertNotIn(typed, str(refused.exception))

    def test_a_reset_over_an_encrypted_drive_says_the_old_key_stops_working(self):
        new = "a new long password"
        reply, private, _checked, _carried = self.plan("reset", new, lambda *a, **k: self.fail("checked"),
                                                       encrypted=True, encrypt=True)
        self.assertTrue(reply["replacesEncryptedDrive"])
        self.assertEqual(reply["encryption"], {"available": True, "enabled": True, "reason": None})
        self.assertTrue(reply["recoveryKey"])
        self.assertTrue(INSTALLER.recovery_key.normalize(private["_recoveryKey"]))
        # Encryption is off unless the person turns it on, also where the drive was encrypted before.
        reply, private, _checked, _carried = self.plan("reset", new, lambda *a, **k: self.fail("checked"), encrypted=True)
        self.assertTrue(reply["replacesEncryptedDrive"])
        self.assertEqual(reply["encryption"], {"available": True, "enabled": False, "reason": "declined"})
        self.assertNotIn("recoveryKey", reply)
        self.assertIsNone(private["_recoveryKey"])

    def test_a_reset_without_a_tpm_is_not_encrypted_and_makes_no_key(self):
        svc_status = {"available": False, "reason": "no-tpm"}
        with mock.patch.object(INSTALLER.InstallerService, "tpm", return_value=svc_status):
            reply, private, _checked, _carried = self.plan("reset", "a new long password", lambda *a, **k: None)
        self.assertEqual(reply["encryption"], {"available": False, "enabled": False, "reason": "no-tpm"})
        self.assertNotIn("recoveryKey", reply)
        self.assertIsNone(private["_recoveryKey"])

    def test_a_wrong_password_refuses_the_plan(self):
        def wrong(dev, user, pw, key=None):
            raise INSTALLER.InstallerError("ACCOUNT_PASSWORD_WRONG", INSTALLER.KEPT_ACCOUNT_PASSWORD_MESSAGE)
        with self.assertRaises(Exception) as refused:
            self.plan("retain", "secret-typed-wrong", wrong)
        self.assertTrue(str(refused.exception).startswith("ACCOUNT_PASSWORD_WRONG:"))
        self.assertNotIn("secret-typed-wrong", str(refused.exception))

    def test_a_kept_drive_without_an_account_needs_a_new_password(self):
        with self.assertRaises(Exception) as refused:
            self.plan("retain", "pw", lambda *a, **k: (None, False))
        self.assertTrue(str(refused.exception).startswith("PASSWORD_TOO_SHORT:"))
        reply, private, _checked, _carried = self.plan("retain", "a new long password", lambda *a, **k: (None, False))
        self.assertFalse(reply["keepsAccount"])
        # The kept var is not replaced, so no new machine key is made.
        self.assertNotIn("recoveryKey", reply)
        self.assertIn("_carry", private)

    def test_reset_never_looks_for_an_account_to_keep(self):
        reply, _private, checked, _carried = self.plan("reset", "a new long password", lambda *a, **k: self.fail("checked"))
        checked.assert_not_called()
        self.assertFalse(reply["keepsAccount"])


class ExecuteKeepTest(unittest.TestCase):
    """The executor checks the kept account again before its first write and never creates one."""

    def run_reinstall(self, kept, plan_keeps=True, raises=None, encrypted=False):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": INSTALLER._ESP_PARTTYPE, "partlabel": "EFI"},
            {"type": "part", "path": "/dev/vdb2", "parttype": INSTALLER._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 100},
            {"type": "part", "path": "/dev/vdb3", "parttype": INSTALLER._VAR_PARTTYPE, "partlabel": "var", "size": 50},
            {"type": "part", "path": "/dev/vdb4", "parttype": INSTALLER._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": 1024 ** 3},
        ]
        existing = INSTALLER.find_existing_appmageos_partitions(children)
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "existingAppMageOsPartitions": existing, "reinstallMode": "retain", "keepsAccount": plan_keeps,
                "keptDriveEncrypted": encrypted, "_keptKey": KEY if encrypted else None,
                "profile": dict(PROFILE),
                "changes": [{"action": "delete", "partitions": [existing["root-x86-64"], existing["xbootldr"]]},
                            {"action": "create", "type": "root", "sizeBytes": 100},
                            {"action": "create", "type": "xbootldr", "sizeBytes": 1024 ** 3},
                            {"action": "retain", "type": "var", "partition": existing["var"]}]}
        commands = []

        def run(args, **kwargs):
            commands.append(list(args))
            return done("/run/appmage/reinstall-var-mount.abc\n" if args[0] == "mktemp" else "")

        def check(dev, user, pw, key=None):
            commands.append(["check", dev, user, key])
            if raises:
                raise raises
            return kept, encrypted

        @contextlib.contextmanager
        def opened(device, key, prefix):
            commands.append(["open-var", device, key])
            yield pathlib.Path("/run/appmage/reinstall-var-mount.enc")

        with mock.patch.object(INSTALLER, "inventory", return_value=[{"stableId": "S", "path": "/dev/vdb", "children": children}]), \
                mock.patch.object(INSTALLER, "source_disks", return_value=set()), \
                mock.patch.object(INSTALLER, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}), \
                mock.patch.object(INSTALLER, "check_kept_account", side_effect=check), \
                mock.patch.object(INSTALLER, "kept_first_person", return_value=kept) as kept_now, \
                mock.patch.object(INSTALLER, "copy_wifi_credentials") as wifi, \
                mock.patch.object(INSTALLER, "provision_first_person") as created, \
                mock.patch.object(INSTALLER, "merge_appmageos_into_esp", return_value={"systemdBootLoaderPath": None, "ukiNames": []}), \
                mock.patch.object(INSTALLER, "dd_with_progress"), mock.patch.object(INSTALLER, "discard_new_partitions"), \
                mock.patch.object(INSTALLER, "current_appmageos_root_label", return_value="AppMageOS_0.3.0"), \
                mock.patch.object(INSTALLER, "write_execution_progress"), mock.patch.object(INSTALLER, "reread_partition_table"), \
                mock.patch.object(INSTALLER, "remove_appmageos_boot_entries"), \
                mock.patch.object(INSTALLER, "protected_var_mounted", side_effect=opened), \
                mock.patch.object(INSTALLER, "refresh_kept_tpm_slot") as refreshed, \
                mock.patch.object(INSTALLER.subprocess, "run", side_effect=run), \
                mock.patch("pathlib.Path.rmdir"):
            try:
                INSTALLER.execute_reinstall_install(plan, PASSWORD)
                error = None
            except Exception as failure:  # noqa: BLE001
                error = failure
        self.refreshed = refreshed
        return commands, created, kept_now, wifi, error

    def test_the_kept_account_is_checked_before_the_first_write_and_never_created(self):
        commands, created, kept_now, wifi, error = self.run_reinstall(dict(STAGED))
        self.assertIsNone(error)
        first_write = next(i for i, c in enumerate(commands) if c[0] == "sgdisk")
        self.assertEqual(commands.index(["check", "/dev/vdb3", "meera", None]), 0)
        self.assertLess(0, first_write)
        created.assert_not_called()
        kept_now.assert_called_once()
        self.assertEqual(kept_now.call_args.kwargs, {"check_password": False})
        wifi.assert_called_once()

    def test_an_encrypted_kept_drive_is_opened_with_its_key_and_never_formatted(self):
        commands, created, kept_now, wifi, error = self.run_reinstall(dict(STAGED), encrypted=True)
        self.assertIsNone(error)
        self.assertEqual(commands[0], ["check", "/dev/vdb3", "meera", KEY])
        self.assertIn(["open-var", "/dev/vdb3", KEY], commands)
        self.refreshed.assert_called_once()
        self.assertEqual(self.refreshed.call_args.args[:2], ("/dev/vdb3", KEY))
        self.assertEqual(self.refreshed.call_args.args[2], {}, "the kept state.json is read once the drive is open")
        self.assertFalse(any(c[0] in ("mkfs.btrfs", "systemd-repart") for c in commands))
        self.assertFalse(any(KEY in " ".join(map(str, c)) for c in commands if c[0] not in ("check", "open-var")))
        created.assert_not_called()
        kept_now.assert_called_once()

    def test_a_wrong_password_at_execution_writes_nothing(self):
        commands, created, _kept, _wifi, error = self.run_reinstall(
            None, raises=INSTALLER.InstallerError("ACCOUNT_PASSWORD_WRONG", INSTALLER.KEPT_ACCOUNT_PASSWORD_MESSAGE))
        self.assertEqual(getattr(error, "code", None), "ACCOUNT_PASSWORD_WRONG")
        self.assertFalse(any(c[0] in ("sgdisk", "mkfs.vfat", "mount") for c in commands))
        created.assert_not_called()

    def test_an_account_that_changed_since_planning_writes_nothing(self):
        commands, created, _kept, _wifi, error = self.run_reinstall(None, plan_keeps=True)
        self.assertEqual(getattr(error, "code", None), "TARGET_CHANGED")
        self.assertFalse(any(c[0] == "sgdisk" for c in commands))
        created.assert_not_called()

    def test_a_protected_reset_creates_var_at_its_planned_size(self):
        # Never "the rest of the disk": on a shared disk that would take another OS's free space.
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": INSTALLER._ESP_PARTTYPE, "partlabel": "EFI"},
            {"type": "part", "path": "/dev/vdb2", "parttype": INSTALLER._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 100},
            {"type": "part", "path": "/dev/vdb3", "parttype": INSTALLER._VAR_PARTTYPE, "partlabel": "var", "size": 50},
            {"type": "part", "path": "/dev/vdb4", "parttype": INSTALLER._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": 1024 ** 3},
        ]
        existing = INSTALLER.find_existing_appmageos_partitions(children)
        var_bytes = 30 * 1024 ** 3
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "existingAppMageOsPartitions": existing, "reinstallMode": "reset", "keepsAccount": False,
                "keptDriveEncrypted": False, "_recoveryKey": KEY, "encryption": {"available": True, "enabled": True},
                "profile": dict(PROFILE),
                "changes": [{"action": "delete", "partitions": [existing["root-x86-64"], existing["var"], existing["xbootldr"]]},
                            {"action": "create", "type": "root", "sizeBytes": 100},
                            {"action": "create", "type": "xbootldr", "sizeBytes": 1024 ** 3},
                            {"action": "create", "type": "var", "sizeBytes": var_bytes, "format": "btrfs"}]}

        @contextlib.contextmanager
        def opened(device, key, prefix):
            yield pathlib.Path("/run/appmage/reinstall-var-mount.enc")

        patches = [
            mock.patch.object(INSTALLER, "inventory", return_value=[{"stableId": "S", "path": "/dev/vdb", "children": children}]),
            mock.patch.object(INSTALLER, "source_disks", return_value=set()),
            mock.patch.object(INSTALLER, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}),
            mock.patch.object(INSTALLER, "live_disk_partitions", return_value={"var": {"path": "/dev/vda3"}}),
            mock.patch.object(INSTALLER, "protected_var_mounted", side_effect=opened),
            mock.patch.object(INSTALLER, "ensure_var_subvolumes"), mock.patch.object(INSTALLER, "record_disk_protection"),
            mock.patch.object(INSTALLER, "copy_wifi_credentials"), mock.patch.object(INSTALLER, "provision_first_person"),
            mock.patch.object(INSTALLER, "merge_appmageos_into_esp", return_value={"systemdBootLoaderPath": None, "ukiNames": []}),
            mock.patch.object(INSTALLER, "dd_with_progress"), mock.patch.object(INSTALLER, "discard_new_partitions"),
            mock.patch.object(INSTALLER, "current_appmageos_root_label", return_value="AppMageOS_0.3.0"),
            mock.patch.object(INSTALLER, "write_execution_progress"), mock.patch.object(INSTALLER, "reread_partition_table"),
            mock.patch.object(INSTALLER, "remove_appmageos_boot_entries"),
            mock.patch.object(INSTALLER.subprocess, "run", side_effect=lambda args, **kw: done("")),
            mock.patch("pathlib.Path.rmdir"),
        ]
        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            create = stack.enter_context(mock.patch.object(INSTALLER, "create_protected_var", return_value="/dev/vdb5"))
            try:
                INSTALLER.execute_reinstall_install(plan, PASSWORD)
            except Exception:  # noqa: BLE001 - only the var creation is under test here
                pass
        create.assert_called_once()
        self.assertEqual(create.call_args.kwargs["size_bytes"], var_bytes)

    def test_a_kept_drive_reported_lost_keeps_automatic_unlock_off(self):
        # Same rule as the boot re-seal and Settings (§5.6): recovery key only until an
        # administrator turns automatic unlock back on.
        @contextlib.contextmanager
        def key_file(_data):
            yield pathlib.Path("/run/appmage/k/key")
        blob = base64.b64encode(b"\0\1a\0\1b").decode()
        slots = ["1"]

        def tools(args, **_kwargs):
            if "--tpm2-device=auto" in args:
                slots.append("2")
            return done(json.dumps({"keyslots": {slot: {} for slot in slots}, "tokens": {
                slot: {"type": "systemd-tpm2", "keyslots": [slot], "tpm2-blob": blob} for slot in slots}}))
        scratch = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, scratch)
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=tools) as run, \
                mock.patch.object(INSTALLER.disk_protection, "SCRATCH_ROOT", pathlib.Path(scratch)), \
                mock.patch.object(INSTALLER, "kept_tpm_key_current", return_value=False), \
                mock.patch.object(INSTALLER.disk_protection, "pcr_public_key", return_value=pathlib.Path("/usr/lib/appmage/p.pem")), \
                mock.patch.object(INSTALLER.disk_protection, "secret_file", side_effect=key_file):
            self.assertFalse(INSTALLER.refresh_kept_tpm_slot("/dev/vdb3", KEY, {"encrypted": True, "lost": {"at": 1}}))
            run.assert_not_called()
            # Not lost and signed with another key: enrolled again (PCR 12 + signed PCR 11, never PCR 7).
            self.assertTrue(INSTALLER.refresh_kept_tpm_slot("/dev/vdb3", KEY, {"encrypted": True}))
        enrolls = [c.args[0] for c in run.call_args_list if c.args[0][0] == "systemd-cryptenroll"]
        self.assertEqual(len(enrolls), 2, "the new slot first, then the old one is wiped in its own run")
        self.assertIn("--tpm2-pcrs=12", enrolls[0])
        self.assertEqual(enrolls[1], ["systemd-cryptenroll", "--wipe-slot=1", "/dev/vdb3"])

    def test_a_kept_drive_without_accounts_still_creates_one(self):
        _commands, created, kept_now, _wifi, error = self.run_reinstall(None, plan_keeps=False)
        self.assertIsNone(error)
        created.assert_called_once()
        kept_now.assert_not_called()


class ErrorSentenceTest(unittest.TestCase):
    def test_every_new_code_has_a_window_sentence(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        sentences = (root / "subsystems/web-runtime/apps/installer/src/client/components/installerErrors.js").read_text()
        for code in ("ACCOUNT_PASSWORD_WRONG", "KEPT_ACCOUNT_NOT_FOUND", "KEPT_ACCOUNT_DAMAGED", "KEPT_ACCOUNT_UNCHECKED"):
            self.assertIn(f"{code}:", sentences)


if __name__ == "__main__":
    unittest.main()
