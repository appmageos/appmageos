"""The initrd opens the root (and verity) partition on the disk this boot came from.

Spec: project/docs/architecture/specs/image-size-and-partition-layout.md §5.5.

An installed AppMageOS root has the same PARTUUID as the USB stick's root (dev
pins it, release derives it from the root hash). The initrd opens root through
/dev/disk/by-partuuid/<uuid>, so without the boot-disk rule a stick booted next
to its own install could mount the installed root (test VM, 2026-12-17). These
checks run appmage-boot-disk-filter against a fake /sys/class/block and fake
EFI variables; nothing on the host is touched. They fail on the pre-fix initrd,
which has neither the rule nor the helper.
"""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INITRD = ROOT / "mkosi.initrd.include/mkosi.extra/usr/lib"
FILTER = INITRD / "appmage/appmage-boot-disk-filter"
RULE = INITRD / "udev/rules.d/61-appmage-boot-disk.rules"
UNLOCK_SCRIPT = INITRD / "appmage/appmage-initrd-var-unlock"
LOADER_GUID = "4a67b082-0a4c-41cf-b6c7-440b29bb8c4f"

ROOT_TYPE = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
ROOT_VERITY_TYPE = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
DEV_PIN = "deadbeef-a000-4000-a000-00000000000a"
DEV_SLOT_B = "deadbeef-b000-4000-a000-00000000000b"
# Release: both UUIDs come from the root hash, so a same-version stick and install share them.
REL_ROOT = "1b2c3d4e-0000-4000-8000-00000000aaaa"
REL_VERITY = "5f6e7d8c-0000-4000-8000-00000000bbbb"
STICK_ESP = "0a064f65-4741-4c51-b1a6-3edd817a6ae9"
DISK_ESP = "50387843-6811-4c9a-95fc-f25b517b0dc7"
DISK_XBOOTLDR = "77e1a1b2-0000-4000-8000-0000000000cc"


class BootDiskFilterTest(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.sys_block = self.work / "class/block"
        self.sys_block.mkdir(parents=True)
        self.devices = self.work / "devices"
        self.efivars = self.work / "efivars"
        self.efivars.mkdir()

    def disk(self, name, partitions, removable=False):
        """partitions: [(kernel name, PARTUUID)]"""
        disk_dir = self.devices / name
        disk_dir.mkdir(parents=True)
        (disk_dir / "removable").write_text("1\n" if removable else "0\n")
        (self.sys_block / name).symlink_to(disk_dir)
        for number, (part, uuid) in enumerate(partitions, start=1):
            part_dir = disk_dir / part
            part_dir.mkdir()
            (part_dir / "partition").write_text(f"{number}\n")
            (part_dir / "uevent").write_text(f"MAJOR=8\nMINOR={number}\nDEVNAME={part}\nDEVTYPE=partition\n"
                                             f"PARTN={number}\nPARTUUID={uuid}\n")
            (self.sys_block / part).symlink_to(part_dir)

    def efivar(self, name, uuid):
        # 4 bytes of attributes, then UTF-16LE, upper case as firmware writes it.
        (self.efivars / f"{name}-{LOADER_GUID}").write_bytes(b"\x06\x00\x00\x00" + (uuid.upper() + "\0").encode("utf-16-le"))

    def decide(self, part):
        result = subprocess.run(["bash", str(FILTER), part], capture_output=True, text=True, timeout=30,
                                env={**os.environ, "APPMAGE_SYS_BLOCK": str(self.sys_block),
                                     "APPMAGE_DEV_ROOT": str(self.work / "dev"),
                                     "APPMAGE_EFIVARS": str(self.efivars)})
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def stick_and_install(self, release=False):
        root, verity = (REL_ROOT, REL_VERITY) if release else (DEV_PIN, None)
        stick = [("sda1", STICK_ESP), ("sda2", root)]
        install = [("vda1", DISK_ESP), ("vda2", "ac3442ef-1d96-44f7-abb3-a4585c292f01"), ("vda3", "412c0fcb-bae5-41bc-a2ba-f64185dd5535"),
                   ("vda4", root), ("vda5", DEV_SLOT_B if not release else "99999999-0000-4000-8000-000000000001")]
        if verity:
            stick.append(("sda3", verity))
            install.append(("vda6", verity))
        install.append(("vda7", DISK_XBOOTLDR))
        self.disk("sda", stick, removable=True)
        self.disk("vda", install)

    # --- the reported bug: a same-version stick next to its install ---------------------------

    def test_a_stick_boot_opens_the_sticks_root_not_the_installed_one(self):
        self.stick_and_install()
        self.efivar("LoaderDevicePartUUID", STICK_ESP)
        self.efivar("StubDevicePartUUID", STICK_ESP)
        self.assertEqual(self.decide("sda2"), "keep")
        self.assertEqual(self.decide("vda4"), "hide")

    def test_release_hides_both_the_root_and_its_verity_partition_on_the_other_disk(self):
        self.stick_and_install(release=True)
        self.efivar("StubDevicePartUUID", STICK_ESP)
        self.assertEqual([self.decide(p) for p in ("sda2", "sda3")], ["keep", "keep"])
        self.assertEqual([self.decide(p) for p in ("vda4", "vda6")], ["hide", "hide"])

    def test_the_installed_system_ignores_a_plugged_in_stick(self):
        # Coexist: systemd-boot on the shared ESP, the UKI on our XBOOTLDR (same disk).
        self.stick_and_install()
        self.efivar("LoaderDevicePartUUID", DISK_ESP)
        self.efivar("StubDevicePartUUID", DISK_XBOOTLDR)
        self.assertEqual(self.decide("vda4"), "keep")
        self.assertEqual(self.decide("sda2"), "hide")

    def test_the_ukis_partition_wins_over_another_disks_boot_menu(self):
        # The boot menu lives on another disk's ESP; the UKI came from our XBOOTLDR.
        self.stick_and_install()
        self.efivar("LoaderDevicePartUUID", STICK_ESP)
        self.efivar("StubDevicePartUUID", DISK_XBOOTLDR)
        self.assertEqual(self.decide("vda4"), "keep")
        self.assertEqual(self.decide("sda2"), "hide")

    def test_both_ab_slots_stay_on_the_boot_disk(self):
        self.stick_and_install()
        self.efivar("StubDevicePartUUID", DISK_XBOOTLDR)
        self.assertEqual([self.decide("vda4"), self.decide("vda5")], ["keep", "keep"])

    def test_the_decision_does_not_wait_for_the_boot_disk_to_appear(self):
        # The installed disk is found first; the stick isn't in sysfs yet. Its root is hidden
        # already, so the mount can't start on it before the stick shows up.
        self.disk("vda", [("vda1", DISK_ESP), ("vda4", DEV_PIN)])
        self.efivar("StubDevicePartUUID", STICK_ESP)
        self.assertEqual(self.decide("vda4"), "hide")

    # --- fallbacks without StubDevicePartUUID -------------------------------------------------

    def test_loader_only_hides_a_copy_when_the_loaders_disk_holds_the_same_uuid(self):
        self.stick_and_install()
        self.efivar("LoaderDevicePartUUID", STICK_ESP)
        self.assertEqual(self.decide("sda2"), "keep")
        self.assertEqual(self.decide("vda4"), "hide")

    def test_loader_only_prefers_the_fixed_disk_over_a_removable_copy(self):
        # The loader's ESP is on a third disk without a root copy.
        self.stick_and_install()
        self.disk("nvme0n1", [("nvme0n1p1", "11111111-0000-4000-8000-000000000001")])
        self.efivar("LoaderDevicePartUUID", "11111111-0000-4000-8000-000000000001")
        self.assertEqual(self.decide("vda4"), "keep")
        self.assertEqual(self.decide("sda2"), "hide")

    def test_without_boot_variables_nothing_is_hidden(self):
        self.stick_and_install()
        self.assertEqual([self.decide("sda2"), self.decide("vda4")], ["keep", "keep"])

    def test_an_unknown_partition_is_kept(self):
        self.stick_and_install()
        self.efivar("StubDevicePartUUID", STICK_ESP)
        self.assertEqual(self.decide("sdz9"), "keep")


class BootDiskRuleTest(unittest.TestCase):
    def test_the_rule_removes_only_the_by_partuuid_link_of_root_usr_and_verity_types(self):
        rule = RULE.read_text()
        self.assertIn('PROGRAM="/usr/lib/appmage/appmage-boot-disk-filter %k", RESULT=="hide"', rule)
        self.assertIn('SYMLINK-="disk/by-partuuid/$env{ID_PART_ENTRY_UUID}"', rule)
        types = rule.split('ENV{ID_PART_ENTRY_TYPE}!="', 1)[1].split('"', 1)[0].split("|")
        self.assertEqual(sorted(types), sorted([ROOT_TYPE, ROOT_VERITY_TYPE,
                                                "8484680c-9521-48c6-9c11-b0720656f69e",
                                                "77ff5f63-e7b6-4633-acf4-1565b864c0e6"]))
        self.assertIn('ACTION=="remove", GOTO="appmage_boot_disk_end"', rule)

    def test_the_rule_runs_after_the_links_are_made_and_only_in_the_initrd(self):
        self.assertGreater(RULE.name, "60-persistent-storage.rules")
        self.assertLess(RULE.name, "99-systemd.rules")
        self.assertTrue(os.access(FILTER, os.X_OK))
        self.assertFalse((ROOT / "mkosi.extra/usr/lib/udev/rules.d" / RULE.name).exists())


class VarUnlockBootDiskTest(unittest.TestCase):
    """appmage-initrd-var-unlock finds var on the same disk: the UKI's partition first."""

    def setUp(self):
        self.efivars = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.efivars, ignore_errors=True)

    def boot_partuuid(self):
        script = f'source "{UNLOCK_SCRIPT}"\nboot_partuuid'
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30,
                              env={**os.environ, "APPMAGE_EFIVARS": str(self.efivars)}).stdout.strip()

    def efivar(self, name, uuid):
        (self.efivars / f"{name}-{LOADER_GUID}").write_bytes(b"\x06\x00\x00\x00" + (uuid.upper() + "\0").encode("utf-16-le"))

    def test_the_ukis_partition_comes_before_the_boot_loaders(self):
        self.efivar("LoaderDevicePartUUID", STICK_ESP)
        self.efivar("StubDevicePartUUID", DISK_XBOOTLDR)
        self.assertEqual(self.boot_partuuid(), DISK_XBOOTLDR)

    def test_the_boot_loaders_partition_when_the_stub_set_none(self):
        self.efivar("LoaderDevicePartUUID", STICK_ESP)
        self.assertEqual(self.boot_partuuid(), STICK_ESP)


if __name__ == "__main__":
    unittest.main()
