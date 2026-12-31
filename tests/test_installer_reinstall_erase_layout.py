"""2026-12-17 test VM e2e: a disk set up with "Erase and install" was offered "Reinstall, keep my
files" and "Reinstall, erase everything", and both plans failed with NO_EXISTING_INSTALL.

Reinstall detection required an XBOOTLDR partition, which only an install alongside another
system creates (the other system's ESP may be too small for our UKI). An erase install owns
the whole disk and keeps its UKI on its own ESP, a copy of the medium's; the update engine
writes there too when a disk has no XBOOTLDR. Such a disk is now recognised when every
partition on it is one an erase install creates. The reinstall keeps that layout: no
XBOOTLDR is added, the new UKI replaces the old ones on the ESP, and a kept var (plain or
encrypted) is never deleted, discarded or formatted.
"""
import contextlib
import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.test_install_time_home import INSTALLER, PASSWORD, PROFILE, STAGED

GIB = 1024 ** 3
MIB = 1024 ** 2
KEY = INSTALLER.recovery_key.make()


def done(stdout=""):
    return subprocess.CompletedProcess([], 0, stdout, "")


def erase_disk(*, encrypted=False, verity=True):
    """The GPT execute_erase_install lays out (erase_layout): ESP, root A, [A-verity], root B,
    [B-verity], var on the rest of the disk. No XBOOTLDR."""
    children = [
        {"type": "part", "path": "/dev/vdb1", "parttype": INSTALLER._ESP_PARTTYPE, "partlabel": "esp", "size": GIB, "fstype": "vfat"},
        {"type": "part", "path": "/dev/vdb2", "parttype": INSTALLER._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.3.0",
         "size": INSTALLER.SYSTEM_SLOT_BYTES, "fstype": "erofs"},
    ]
    if verity:
        children.append({"type": "part", "path": "/dev/vdb3", "parttype": INSTALLER._ROOT_VERITY_PARTTYPE,
                         "partlabel": "AppMageOS_0.3.0_verity", "size": INSTALLER.SYSTEM_SLOT_VERITY_BYTES})
    children.append({"type": "part", "path": "/dev/vdb4", "parttype": INSTALLER._ROOT_PARTTYPE, "partlabel": "_empty",
                     "size": INSTALLER.SYSTEM_SLOT_BYTES})
    if verity:
        children.append({"type": "part", "path": "/dev/vdb5", "parttype": INSTALLER._ROOT_VERITY_PARTTYPE, "partlabel": "_empty",
                         "size": INSTALLER.SYSTEM_SLOT_VERITY_BYTES})
    children.append({"type": "part", "path": "/dev/vdb6", "parttype": INSTALLER._VAR_PARTTYPE, "partlabel": "var",
                     "size": 200 * GIB, "fstype": "crypto_LUKS" if encrypted else "btrfs"})
    return {"stableId": "S", "path": "/dev/vdb", "size": 256 * GIB, "model": "m", "serial": "s", "estimatedFreeBytes": 0,
            "appmageVarEncrypted": INSTALLER.appmage_var_encrypted(children), "children": children}


class EraseLayoutDetectionTest(unittest.TestCase):
    def test_a_plain_erase_install_is_found_with_its_esp_as_boot_partition(self):
        found = INSTALLER.find_existing_appmageos_partitions(erase_disk()["children"])
        self.assertEqual(found, {"root-x86-64": "/dev/vdb2", "root-verity": "/dev/vdb3", "root-b": "/dev/vdb4",
                                 "root-b-verity": "/dev/vdb5", "var": "/dev/vdb6", "esp": "/dev/vdb1"})

    def test_an_erase_install_with_an_encrypted_var_is_found(self):
        disk = erase_disk(encrypted=True)
        self.assertTrue(disk["appmageVarEncrypted"])
        found = INSTALLER.find_existing_appmageos_partitions(disk["children"])
        self.assertEqual(found["var"], "/dev/vdb6")
        self.assertEqual(found["esp"], "/dev/vdb1")
        self.assertNotIn("xbootldr", found)

    def test_a_dev_erase_install_without_verity_is_found(self):
        found = INSTALLER.find_existing_appmageos_partitions(erase_disk(verity=False)["children"])
        self.assertEqual(found, {"root-x86-64": "/dev/vdb2", "root-b": "/dev/vdb4", "var": "/dev/vdb6", "esp": "/dev/vdb1"})

    def test_an_alongside_install_keeps_its_xbootldr_shape(self):
        children = erase_disk()["children"] + [{"type": "part", "path": "/dev/vdb7", "parttype": INSTALLER._XBOOTLDR_PARTTYPE,
                                                "partlabel": "xbootldr", "size": GIB}]
        found = INSTALLER.find_existing_appmageos_partitions(children)
        self.assertEqual(found["xbootldr"], "/dev/vdb7")
        self.assertNotIn("esp", found)

    def test_a_disk_shared_with_anything_else_is_never_taken_for_an_erase_install(self):
        base = erase_disk()["children"]
        foreign = {"type": "part", "path": "/dev/vdb7", "parttype": "0fc63daf-8483-4772-8e79-3d69d8477de4", "partlabel": "home"}
        self.assertIsNone(INSTALLER.find_existing_appmageos_partitions(base + [foreign]))
        no_esp = [c for c in base if c["parttype"] != INSTALLER._ESP_PARTTYPE]
        self.assertIsNone(INSTALLER.find_existing_appmageos_partitions(no_esp))
        two_esps = base + [dict(base[0], path="/dev/vdb7")]
        self.assertIsNone(INSTALLER.find_existing_appmageos_partitions(two_esps))
        # The right names on the wrong GPT types: someone else's partitions.
        wrong_var = [dict(c, parttype="0fc63daf-8483-4772-8e79-3d69d8477de4") if c["partlabel"] == "var" else c for c in base]
        self.assertIsNone(INSTALLER.find_existing_appmageos_partitions(wrong_var))
        no_root = [c for c in base if c["partlabel"] != "AppMageOS_0.3.0"]
        self.assertIsNone(INSTALLER.find_existing_appmageos_partitions(no_root))


class EraseLayoutPlanTest(unittest.TestCase):
    def plan(self, mode, *, encrypted=False, password="a new long password", key=None, kept=None):
        svc = INSTALLER.InstallerService.__new__(INSTALLER.InstallerService)
        svc.plans = {}
        svc.sender_uid = lambda sender: 999
        svc._tpm_status = {"available": True, "reason": None}
        fields = dict(PROFILE)
        if password is not None:
            fields["password"] = password
        if key is not None:
            fields["recoveryKey"] = key
        disk = erase_disk(encrypted=encrypted)

        def validated(raw, require_password=True, **kw):
            return dict(PROFILE), json.loads(raw).get("password")

        with mock.patch.object(INSTALLER, "inventory", return_value=[disk]), \
                mock.patch.object(INSTALLER, "source_disks", return_value=set()), \
                mock.patch.object(INSTALLER, "live_coexist_source",
                                  return_value={"rootBytes": 3 * GIB, "verity": {"verityBytes": 27 * MIB}}), \
                mock.patch.object(INSTALLER.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(INSTALLER, "carried_files", return_value={"folders": [], "bytes": 0}), \
                mock.patch.object(INSTALLER, "check_kept_account", return_value=(kept, encrypted)) as checked, \
                mock.patch.object(INSTALLER, "validated_profile", side_effect=validated):
            reply = json.loads(svc.CreateReinstallPlan("S", mode, json.dumps(fields)))
        return reply, svc.plans[reply["id"]], checked, disk

    @staticmethod
    def sizes(plan, disk):
        size = {c["path"]: c["size"] for c in disk["children"]}
        deleted = sum(size[p] for p in next(c for c in plan["changes"] if c["action"] == "delete")["partitions"])
        created = sum(c["sizeBytes"] for c in plan["changes"] if c["action"] == "create")
        return deleted, created

    def test_keep_my_files_replaces_the_system_only_and_adds_no_partition(self):
        reply, _private, checked, disk = self.plan("retain", password=PASSWORD, kept=dict(STAGED))
        checked.assert_called_once()
        self.assertEqual(checked.call_args.args[0], "/dev/vdb6")
        delete = next(c for c in reply["changes"] if c["action"] == "delete")["partitions"]
        self.assertEqual(sorted(delete), ["/dev/vdb2", "/dev/vdb3", "/dev/vdb4", "/dev/vdb5"])
        self.assertNotIn("/dev/vdb6", delete, "the kept var is never deleted")
        self.assertNotIn("/dev/vdb1", delete, "the ESP is never deleted")
        self.assertIn({"action": "retain", "type": "var", "partition": "/dev/vdb6"}, reply["changes"])
        self.assertFalse(any(c.get("type") == "xbootldr" for c in reply["changes"]))
        self.assertFalse(any(c.get("action") == "merge-esp" for c in reply["changes"]))
        self.assertIn({"action": "replace-boot-images", "partition": "/dev/vdb1"}, reply["changes"])
        deleted, created = self.sizes(reply, disk)
        self.assertLessEqual(created, deleted, "the new slots fit where the old ones were: var does not move")
        self.assertTrue(reply["keepsAccount"])
        self.assertEqual(reply["existingAppMageOsPartitions"]["esp"], "/dev/vdb1")

    def test_keep_my_files_on_an_encrypted_erase_install_needs_its_recovery_key(self):
        reply, private, checked, _disk = self.plan("retain", encrypted=True, password=None, key=KEY, kept=dict(STAGED))
        self.assertEqual(checked.call_args.kwargs.get("key"), KEY)
        self.assertTrue(reply["keptDriveEncrypted"])
        self.assertNotIn("/dev/vdb6", next(c for c in reply["changes"] if c["action"] == "delete")["partitions"])
        self.assertEqual(private["_keptKey"], KEY)

    def test_reset_recreates_var_in_the_freed_space_at_the_installer_constants(self):
        reply, _private, checked, disk = self.plan("reset", encrypted=True)
        checked.assert_not_called()
        delete = next(c for c in reply["changes"] if c["action"] == "delete")["partitions"]
        self.assertIn("/dev/vdb6", delete)
        self.assertNotIn("/dev/vdb1", delete)
        self.assertEqual(reply["slotLayout"], "installer-constant")
        self.assertTrue(reply["replacesEncryptedDrive"])
        deleted, created = self.sizes(reply, disk)
        self.assertLessEqual(created, deleted)
        self.assertFalse(any(c.get("type") == "xbootldr" for c in reply["changes"]))


class EraseLayoutExecuteTest(unittest.TestCase):
    def run_reinstall(self, *, encrypted=False, boot_entry_error=None):
        disk = erase_disk(encrypted=encrypted)
        existing = INSTALLER.find_existing_appmageos_partitions(disk["children"])
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"},
                "existingAppMageOsPartitions": existing, "reinstallMode": "retain", "keepsAccount": True,
                "keptDriveEncrypted": encrypted, "_keptKey": KEY if encrypted else None, "profile": dict(PROFILE),
                "changes": [{"action": "delete", "partitions": ["/dev/vdb5", "/dev/vdb4", "/dev/vdb3", "/dev/vdb2"]},
                            {"action": "create", "type": "root", "sizeBytes": INSTALLER.SYSTEM_SLOT_BYTES, "format": "erofs"},
                            {"action": "retain", "type": "var", "partition": "/dev/vdb6"},
                            {"action": "create", "type": "root-verity", "sizeBytes": 29 * MIB},
                            {"action": "create", "type": "root-b", "sizeBytes": INSTALLER.SYSTEM_SLOT_BYTES},
                            {"action": "create", "type": "root-b-verity", "sizeBytes": INSTALLER.SYSTEM_SLOT_VERITY_BYTES},
                            {"action": "replace-boot-images", "partition": "/dev/vdb1"}]}
        commands, discarded = [], []

        def run(args, **kwargs):
            commands.append(list(args))
            return done("/run/appmage/reinstall-var-mount.abc\n" if args[0] == "mktemp" else "")

        @contextlib.contextmanager
        def opened(device, key, prefix):
            commands.append(["open-var", device, key])
            yield pathlib.Path("/run/appmage/reinstall-var-mount.enc")

        source = {"rootPartition": "/dev/vda2", "rootBytes": 3 * GIB, "espPartition": "/dev/vda1",
                  "verity": {"verityPartition": "/dev/vda3", "verityBytes": 27 * MIB, "dataUuid": "d", "hashUuid": "h"}}
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(INSTALLER, "inventory", return_value=[disk]))
            stack.enter_context(mock.patch.object(INSTALLER, "source_disks", return_value=set()))
            stack.enter_context(mock.patch.object(INSTALLER, "live_coexist_source", return_value=source))
            stack.enter_context(mock.patch.object(INSTALLER, "check_kept_account", return_value=(dict(STAGED), encrypted)))
            stack.enter_context(mock.patch.object(INSTALLER, "kept_first_person", return_value=dict(STAGED)))
            stack.enter_context(mock.patch.object(INSTALLER, "copy_wifi_credentials"))
            created = stack.enter_context(mock.patch.object(INSTALLER, "provision_first_person"))
            merged = stack.enter_context(mock.patch.object(INSTALLER, "merge_appmageos_into_esp"))
            replaced = stack.enter_context(mock.patch.object(INSTALLER, "replace_appmageos_boot_images", return_value=["appmageos-new.efi"]))
            registered = stack.enter_context(mock.patch.object(INSTALLER, "register_installed_disk_boot_entry", side_effect=boot_entry_error))
            raw_entry = stack.enter_context(mock.patch.object(INSTALLER, "register_efi_boot_entry"))
            stack.enter_context(mock.patch.object(INSTALLER, "dd_with_progress"))
            stack.enter_context(mock.patch.object(INSTALLER, "discard_new_partitions", side_effect=lambda d: discarded.extend(x for x in d if x)))
            stack.enter_context(mock.patch.object(INSTALLER, "current_appmageos_root_label", return_value="AppMageOS_0.3.1"))
            stack.enter_context(mock.patch.object(INSTALLER, "write_execution_progress"))
            stack.enter_context(mock.patch.object(INSTALLER, "reread_partition_table"))
            stack.enter_context(mock.patch.object(INSTALLER, "remove_appmageos_boot_entries"))
            stack.enter_context(mock.patch.object(INSTALLER, "protected_var_mounted", side_effect=opened))
            stack.enter_context(mock.patch.object(INSTALLER, "refresh_kept_tpm_slot"))
            stack.enter_context(mock.patch.object(INSTALLER.subprocess, "run", side_effect=run))
            stack.enter_context(mock.patch("pathlib.Path.rmdir"))
            INSTALLER.execute_reinstall_install(plan, None if encrypted else PASSWORD)
        return commands, discarded, created, merged, replaced, registered, raw_entry

    def check_kept_var_untouched(self, commands, discarded):
        self.assertNotIn("/dev/vdb6", discarded)
        flat = [" ".join(map(str, c)) for c in commands]
        self.assertFalse(any(c[0] in ("mkfs.btrfs", "mkfs.vfat", "systemd-repart", "cryptsetup") for c in commands), flat)
        delete = next(c for c in commands if c[0] == "sgdisk" and any(a.startswith("-d") for a in c))
        self.assertEqual(sorted(a for a in delete if a.startswith("-d")), ["-d2", "-d3", "-d4", "-d5"])
        create = next(c for c in commands if c[0] == "sgdisk" and any(a.startswith("-n") for a in c))
        self.assertFalse(any(INSTALLER._XBOOTLDR_PARTTYPE in a for a in create), "no XBOOTLDR is added")
        self.assertFalse(any(a.startswith("-n6:") or a.startswith("-t6:") for a in create), "var keeps its number")

    def test_keep_my_files_refreshes_the_esp_and_never_touches_var(self):
        commands, discarded, created, merged, replaced, registered, raw_entry = self.run_reinstall()
        self.check_kept_var_untouched(commands, discarded)
        created.assert_not_called()
        merged.assert_not_called()
        raw_entry.assert_not_called()
        replaced.assert_called_once_with("/dev/vda1", "/dev/vdb1")
        registered.assert_called_once_with("/dev/vdb")

    def test_boot_files_that_may_not_be_on_the_drive_fail_it_and_a_missing_boot_entry_does_not(self):
        self.run_reinstall(boot_entry_error=RuntimeError("no efibootmgr"))
        with self.assertRaises(INSTALLER.BootFilesNotWritten):
            self.run_reinstall(boot_entry_error=INSTALLER.BootFilesNotWritten("INSTALL_FAILED", "too slow"))

    def test_keep_my_files_on_an_encrypted_var_opens_it_with_its_key_only(self):
        commands, discarded, created, _merged, replaced, _registered, _raw = self.run_reinstall(encrypted=True)
        self.check_kept_var_untouched(commands, discarded)
        self.assertIn(["open-var", "/dev/vdb6", KEY], commands)
        created.assert_not_called()
        replaced.assert_called_once()


class RefreshBootImagesTest(unittest.TestCase):
    def setUp(self):
        self.source = pathlib.Path(tempfile.mkdtemp())
        self.target = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.source, ignore_errors=True)
        self.addCleanup(shutil.rmtree, self.target, ignore_errors=True)
        for path, text in (("EFI/Linux/appmageos-0.3.1-abc.efi", "new uki"),
                           ("EFI/systemd/systemd-bootx64.efi", "new loader"), ("EFI/BOOT/BOOTX64.EFI", "new fallback")):
            (self.source / path).parent.mkdir(parents=True, exist_ok=True)
            (self.source / path).write_text(text)
        for path in ("EFI/Linux/appmageos-0.3.0-def.efi", "EFI/Linux/appmageos_0.3.2+2-1.efi",
                     "EFI/Linux/APPMAGEOS_0.3.2.EFI", "EFI/Linux/other.efi", "loader/loader.conf",
                     "EFI/systemd/systemd-bootx64.efi"):
            (self.target / path).parent.mkdir(parents=True, exist_ok=True)
            (self.target / path).write_text("old")

    def test_old_ukis_are_replaced_and_everything_else_stays(self):
        names = INSTALLER.refresh_boot_images(self.source, self.target)
        self.assertEqual(names, ["appmageos-0.3.1-abc.efi"])
        self.assertEqual(sorted(p.name for p in (self.target / "EFI/Linux").iterdir()), ["appmageos-0.3.1-abc.efi", "other.efi"])
        self.assertEqual((self.target / "EFI/Linux/appmageos-0.3.1-abc.efi").read_text(), "new uki")
        self.assertEqual((self.target / "EFI/systemd/systemd-bootx64.efi").read_text(), "new loader")
        self.assertEqual((self.target / "EFI/BOOT/BOOTX64.EFI").read_text(), "new fallback")
        # Its other lines stay; only the never-automatic enroll line is added.
        self.assertEqual((self.target / "loader/loader.conf").read_text(), "old\nsecure-boot-enroll manual\n")

    def test_a_medium_without_a_uki_removes_nothing(self):
        (self.source / "EFI/Linux/appmageos-0.3.1-abc.efi").unlink()
        with self.assertRaises(INSTALLER.InstallerError) as refused:
            INSTALLER.refresh_boot_images(self.source, self.target)
        self.assertEqual(refused.exception.code, "SOURCE_NOT_READY")
        self.assertEqual(len(list((self.target / "EFI/Linux").iterdir())), 4)


if __name__ == "__main__":
    unittest.main()
