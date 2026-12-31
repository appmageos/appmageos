import hashlib
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock


from tests.installer_test_support import load_installer, other_systems_allow

MODULE = load_installer("appmage_installerd_coexist")


def setUpModule():
    other_systems_allow(MODULE)


def _completed(returncode=0):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=b"", stderr=b"")


class ProgressPhasesTest(unittest.TestCase):
    """Every install path plans its phases once and only ever starts planned ones, in order (an
    unplanned key is a KeyError in the middle of a real installation). Replaces the hand-kept step
    totals, which drifted ("step 7 of 6", live 2026-08-24)."""

    def test_every_started_phase_is_planned(self):
        import re as _re
        source = pathlib.Path(MODULE.__file__).read_text()
        shared = source[source.index("def system_copy_phases("):source.index("def flush_filesystem(")]
        for name in ("execute_coexist_install", "execute_manual_install", "execute_reinstall_install", "execute_erase_install", "apply_portable_profile"):
            begin = source.index(f"def {name}(")
            body = source[begin:source.index("\ndef ", begin + 1)]
            planned = set(_re.findall(r'Phase\("([a-z-]+)"', body + shared))
            started = set(_re.findall(r'progress\.start\("([a-z-]+)"', body)) | set(_re.findall(r'measured\(progress, "([a-z-]+)"', body)) \
                | set(_re.findall(r'progress, "([a-z-]+)"\)', body))
            self.assertTrue(started, name)
            self.assertLessEqual(started, planned, name)
            self.assertIn("progress.finish(result)", body, name)
            self.assertIsNone(_re.search(r"^\s*write_execution_progress\(", body, _re.M), f"{name} reports only through its one progress")


class RereadPartitionTableTest(unittest.TestCase):
    """Regression: a real coexist-install run failed live with
    "Command ['blockdev', '--rereadpt', '/dev/vdb'] returned non-zero
    exit status 1" immediately after sgdisk wrote a new GPT -- the exact
    same command succeeded when retried by hand moments later (the
    partitions were already correctly present either way), confirming
    this is a transient kernel/udev settle race, not a real failure."""

    def test_succeeds_immediately_when_blockdev_succeeds(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run, \
                mock.patch.object(MODULE.time, "sleep") as sleep:
            MODULE.reread_partition_table("/dev/vdb")
        self.assertEqual(run.call_count, 1)
        sleep.assert_not_called()

    def test_retries_on_transient_failure_then_succeeds(self):
        results = [subprocess.CompletedProcess([], 1, "", "device busy")] * 2 + [subprocess.CompletedProcess([], 0, "", "")]
        with mock.patch.object(MODULE.subprocess, "run", side_effect=results) as run, \
                mock.patch.object(MODULE.time, "sleep") as sleep:
            MODULE.reread_partition_table("/dev/vdb")
        self.assertEqual(run.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_raises_with_a_clear_message_after_exhausting_retries(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "device busy")), \
                mock.patch.object(MODULE.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "device busy"):
                MODULE.reread_partition_table("/dev/vdb")


class PartitionDevicePathTest(unittest.TestCase):
    def test_plain_disks_append_the_number_directly(self):
        self.assertEqual(MODULE.partition_device_path("/dev/vda", 3), "/dev/vda3")
        self.assertEqual(MODULE.partition_device_path("/dev/sdb", 1), "/dev/sdb1")

    def test_nvme_mmcblk_and_loop_devices_get_a_p_infix(self):
        self.assertEqual(MODULE.partition_device_path("/dev/nvme0n1", 2), "/dev/nvme0n1p2")
        self.assertEqual(MODULE.partition_device_path("/dev/mmcblk0", 1), "/dev/mmcblk0p1")
        self.assertEqual(MODULE.partition_device_path("/dev/loop3", 1), "/dev/loop3p1")


class FindExistingEspTest(unittest.TestCase):
    def test_finds_the_esp_by_partition_type_guid(self):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE},
            {"type": "part", "path": "/dev/vdb2", "parttype": MODULE._MSR_PARTTYPE},
            {"type": "part", "path": "/dev/vdb3", "parttype": "0700"},
        ]
        self.assertEqual(MODULE.find_existing_esp(children), "/dev/vdb1")

    def test_returns_none_when_no_esp_present(self):
        children = [{"type": "part", "path": "/dev/sda1", "parttype": "8300"}]
        self.assertIsNone(MODULE.find_existing_esp(children))
        self.assertIsNone(MODULE.find_existing_esp([]))
        self.assertIsNone(MODULE.find_existing_esp(None))


class ExistingMountpointTest(unittest.TestCase):
    """Regression: a real coexist-install failed live at
    'mount -o ro /dev/vda1 ...' with "Can't mount, would change RO
    state" -- the live medium's own ESP is always already mounted
    read-write at /boot, and the kernel refuses a second, differently-
    flagged mount of the same block device. merge_appmageos_into_esp()
    must detect and reuse an existing mount instead of trying to create
    a new one."""

    def test_returns_the_target_when_already_mounted(self):
        output = json.dumps({"filesystems": [{"target": "/boot"}]})
        result = subprocess.CompletedProcess([], 0, output, "")
        with mock.patch.object(MODULE.subprocess, "run", return_value=result):
            self.assertEqual(MODULE.existing_mountpoint("/dev/vda1"), "/boot")

    def test_returns_none_when_not_mounted_anywhere(self):
        result = subprocess.CompletedProcess([], 1, "", "findmnt: no such device")
        with mock.patch.object(MODULE.subprocess, "run", return_value=result):
            self.assertIsNone(MODULE.existing_mountpoint("/dev/vda1"))

    def test_returns_none_on_malformed_output_rather_than_raising(self):
        result = subprocess.CompletedProcess([], 0, "not json", "")
        with mock.patch.object(MODULE.subprocess, "run", return_value=result):
            self.assertIsNone(MODULE.existing_mountpoint("/dev/vda1"))


class ForeignBootEntriesOnEspTest(unittest.TestCase):
    """Generalizes coexist-boot-menu detection to ANY other OS already
    on the disk, using each one's own already-registered NVRAM entry --
    not hardcoded to Windows/Ubuntu specifically, and not limited to a
    single result. Real efibootmgr -v output lines, not synthetic."""

    _REAL_EFIBOOTMGR_OUTPUT = (
        "BootCurrent: 0001\n"
        "Timeout: 0 seconds\n"
        "BootOrder: 0000,0001,0002,0003\n"
        'Boot0000* Windows Boot Manager\tPciRoot(0x0)/Pci(0x1d,0x0)/Pci(0x0,0x0)/'
        'NVMe(0x1,00-11-22-33-44-55-66-77)/HD(1,GPT,aaaaaaaa-1111-2222-3333-444444444444,0x800,0x100000)/\\EFI\\Microsoft\\Boot\\bootmgfw.efi\n'
        '      dp: irrelevant\n'
        'Boot0001* ubuntu\tPciRoot(0x0)/Pci(0x1d,0x0)/Pci(0x0,0x0)/'
        'NVMe(0x1,00-11-22-33-44-55-66-77)/HD(1,GPT,aaaaaaaa-1111-2222-3333-444444444444,0x800,0x100000)/\\EFI\\ubuntu\\grubx64.efi\n'
        '      dp: irrelevant\n'
        'Boot0002* UEFI Misc Device\tPciRoot(0x0)/Pci(0x8,0x0)\n'
        'Boot0003* fedora\tPciRoot(0x0)/Pci(0x1d,0x0)/Pci(0x0,0x0)/'
        'NVMe(0x2,88-99-aa-bb-cc-dd-ee-ff)/HD(1,GPT,bbbbbbbb-1111-2222-3333-444444444444,0x800,0x100000)/\\EFI\\fedora\\shimx64.efi\n'
        '      dp: irrelevant\n'
    )

    def _run_side_effect(self, partuuid):
        def run(args, **kwargs):
            if args[0] == "lsblk":
                return subprocess.CompletedProcess(args, 0, partuuid + "\n", "")
            if args[0] == "efibootmgr":
                return subprocess.CompletedProcess(args, 0, self._REAL_EFIBOOTMGR_OUTPUT, "")
            return _completed(0)
        return run

    def test_finds_windows_and_ubuntu_entries_on_the_matching_disk(self):
        # Not hardcoded to either name specifically -- both real,
        # differently-named, differently-vendored bootloaders on the
        # SAME disk are found together, generalizing to "however many
        # other OSes are here" rather than a fixed count.
        with mock.patch.object(MODULE.subprocess, "run", side_effect=self._run_side_effect("aaaaaaaa-1111-2222-3333-444444444444")):
            entries = MODULE.foreign_boot_entries_on_esp("/dev/nvme0n1p1")
        labels = {entry["label"] for entry in entries}
        self.assertEqual(labels, {"Windows Boot Manager", "ubuntu"})
        loaders = {entry["label"]: entry["loaderPath"] for entry in entries}
        self.assertEqual(loaders["Windows Boot Manager"], "\\EFI\\Microsoft\\Boot\\bootmgfw.efi")
        self.assertEqual(loaders["ubuntu"], "\\EFI\\ubuntu\\grubx64.efi")

    def test_excludes_entries_on_a_different_disk(self):
        # fedora's entry references a DIFFERENT ESP partuuid (a second
        # physical disk) -- must never be attributed to this one.
        with mock.patch.object(MODULE.subprocess, "run", side_effect=self._run_side_effect("aaaaaaaa-1111-2222-3333-444444444444")):
            entries = MODULE.foreign_boot_entries_on_esp("/dev/nvme0n1p1")
        self.assertNotIn("fedora", {entry["label"] for entry in entries})

    def test_excludes_appmageos_own_entry(self):
        output = self._REAL_EFIBOOTMGR_OUTPUT.replace("Boot0001* ubuntu", "Boot0001* AppMageOS")

        def run(args, **kwargs):
            if args[0] == "lsblk":
                return subprocess.CompletedProcess(args, 0, "aaaaaaaa-1111-2222-3333-444444444444\n", "")
            if args[0] == "efibootmgr":
                return subprocess.CompletedProcess(args, 0, output, "")
            return _completed(0)

        with mock.patch.object(MODULE.subprocess, "run", side_effect=run):
            entries = MODULE.foreign_boot_entries_on_esp("/dev/nvme0n1p1")
        self.assertNotIn("AppMageOS", {entry["label"] for entry in entries})

    def test_returns_empty_when_no_other_os_is_present(self):
        output = (
            "BootCurrent: 0001\nTimeout: 0 seconds\nBootOrder: 0000\n"
            'Boot0000* UEFI Misc Device\tPciRoot(0x0)/Pci(0x8,0x0)\n'
        )

        def run(args, **kwargs):
            if args[0] == "lsblk":
                return subprocess.CompletedProcess(args, 0, "aaaaaaaa-1111-2222-3333-444444444444\n", "")
            if args[0] == "efibootmgr":
                return subprocess.CompletedProcess(args, 0, output, "")
            return _completed(0)

        with mock.patch.object(MODULE.subprocess, "run", side_effect=run):
            self.assertEqual(MODULE.foreign_boot_entries_on_esp("/dev/nvme0n1p1"), [])

    def test_returns_empty_when_lsblk_reports_no_partuuid(self):
        with mock.patch.object(MODULE.subprocess, "run", side_effect=self._run_side_effect("")):
            self.assertEqual(MODULE.foreign_boot_entries_on_esp("/dev/vda1"), [])


class MergeAppmageosIntoEspTest(unittest.TestCase):
    def test_reuses_an_existing_mount_and_never_unmounts_it(self):
        with mock.patch.object(MODULE, "existing_mountpoint", return_value="/boot"), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-coexist-esp-dst-x"), \
                mock.patch.object(MODULE.pathlib.Path, "is_dir", return_value=False), \
                mock.patch.object(MODULE.pathlib.Path, "rmdir"), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")
        mount_calls = [call.args[0] for call in run.call_args_list if call.args[0][0] == "mount"]
        # Only the target gets a fresh mount -- the source (/boot) is
        # never mounted again.
        self.assertEqual(len(mount_calls), 2)
        self.assertNotIn("/dev/vda1", mount_calls[0])
        umount_calls = [call.args[0] for call in run.call_args_list if call.args[0][0] == "umount"]
        self.assertTrue(all("/boot" not in call for call in umount_calls))

    def test_mounts_the_source_itself_when_not_already_mounted(self):
        with mock.patch.object(MODULE, "existing_mountpoint", return_value=None), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", side_effect=["/tmp/appmage-coexist-esp-src-x", "/tmp/appmage-coexist-esp-dst-x", "/tmp/appmage-coexist-xbootldr-x"]), \
                mock.patch.object(MODULE.pathlib.Path, "is_dir", return_value=False), \
                mock.patch.object(MODULE.pathlib.Path, "rmdir"), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")
        mount_calls = [call.args[0] for call in run.call_args_list if call.args[0][0] == "mount"]
        self.assertEqual(len(mount_calls), 3)
        self.assertIn("/dev/vda1", mount_calls[0])

    def test_copies_the_uki_file_from_efi_linux_real_filesystem_layout(self):
        # Regression: a real coexist-install completed with no error but
        # copied nothing at all -- this function originally assumed a
        # /EFI/appmageos + /loader/entries/appmageos-*.conf layout that
        # doesn't exist on this OS. The real, confirmed-live layout is a
        # single UKI directly under /EFI/Linux, with no loader entry
        # file at all (systemd-boot auto-discovers it). Uses a real
        # filesystem (not mocked is_dir/glob) so this actually proves
        # the right files end up in the right place.
        with tempfile.TemporaryDirectory() as tmp:
            source_mount = pathlib.Path(tmp) / "source"
            target_mount = pathlib.Path(tmp) / "target"
            (source_mount / "EFI" / "Linux").mkdir(parents=True)
            (source_mount / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi").write_bytes(b"fake-uki-content")
            (source_mount / "EFI" / "Linux" / "windows-something.efi").write_bytes(b"not-ours")
            target_mount.mkdir()

            def run_side_effect(args, **kwargs):
                if args[0] == "cp":
                    import shutil
                    shutil.copy2(args[2], args[3])
                return _completed(0)

            with mock.patch.object(MODULE, "existing_mountpoint", return_value=str(source_mount)), \
                    mock.patch.object(MODULE.tempfile, "mkdtemp", side_effect=[str(target_mount), str(pathlib.Path(tmp) / "xbootldr")]), \
                    mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect):
                MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")

            copied = pathlib.Path(tmp) / "xbootldr" / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi"
            self.assertTrue(copied.is_file())
            self.assertEqual(copied.read_bytes(), b"fake-uki-content")
            self.assertFalse((target_mount / "EFI" / "Linux").exists())
            # Never copies another OS's own .efi files.
            self.assertFalse((target_mount / "EFI" / "Linux" / "windows-something.efi").exists())

    def test_copies_systemd_boot_and_writes_a_real_visible_menu(self):
        # Regression: a raw NVRAM entry pointing directly at the UKI
        # boots with zero visible UI (confirmed live 2026-08-24 -- no
        # menu, no pause, nothing to distinguish it from a single-OS
        # machine). Real dual-boot shows a menu because a bootloader
        # (GRUB, here systemd-boot) actively draws one. When the source
        # ships systemd-boot, it must be copied to a path that can't
        # collide with the other OS's own \\EFI\\BOOT\\ fallback, and a
        # real, nonzero loader.conf timeout must exist so the menu is
        # actually visible rather than instant.
        with tempfile.TemporaryDirectory() as tmp:
            source_mount = pathlib.Path(tmp) / "source"
            target_mount = pathlib.Path(tmp) / "target"
            (source_mount / "EFI" / "Linux").mkdir(parents=True)
            (source_mount / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi").write_bytes(b"uki")
            (source_mount / "EFI" / "systemd").mkdir(parents=True)
            (source_mount / "EFI" / "systemd" / "systemd-bootx64.efi").write_bytes(b"systemd-boot-binary")
            (target_mount / "EFI" / "BOOT").mkdir(parents=True)
            (target_mount / "EFI" / "BOOT" / "BOOTX64.EFI").write_bytes(b"ubuntu-grub-binary")

            def run_side_effect(args, **kwargs):
                if args[0] == "cp":
                    import shutil
                    shutil.copy2(args[2], args[3])
                    return _completed(0)
                if args[0] == "file":
                    return subprocess.CompletedProcess(args, 0, "PE32+ executable (EFI application) x86-64, for GNU/Linux, GRUB", "")
                return _completed(0)

            with mock.patch.object(MODULE, "existing_mountpoint", return_value=str(source_mount)), \
                    mock.patch.object(MODULE.tempfile, "mkdtemp", return_value=str(target_mount)), \
                    mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect):
                result = MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")

            self.assertEqual(result["systemdBootLoaderPath"], "\\EFI\\systemd\\systemd-bootx64.efi")
            copied_loader = target_mount / "EFI" / "systemd" / "systemd-bootx64.efi"
            self.assertTrue(copied_loader.is_file())
            self.assertEqual(copied_loader.read_bytes(), b"systemd-boot-binary")
            # The other OS's own fallback loader is never modified.
            self.assertEqual((target_mount / "EFI" / "BOOT" / "BOOTX64.EFI").read_bytes(), b"ubuntu-grub-binary")
            # A real, visible timeout -- not systemd-boot's own instant
            # default -- and a chainload entry for the other OS.
            loader_conf = (target_mount / "loader" / "loader.conf").read_text()
            self.assertIn("timeout", loader_conf)
            self.assertNotIn("timeout 0", loader_conf)
            chainload = (target_mount / "loader" / "entries" / "coexist-other-os-0.conf").read_text()
            self.assertIn("efi /EFI/BOOT/BOOTX64.EFI", chainload)

    def test_generates_one_chainload_entry_per_foreign_os_not_hardcoded_to_a_fixed_count(self):
        # Two ALREADY-registered NVRAM entries (a real Windows install
        # plus a real Ubuntu install, exactly as foreign_boot_entries_on_esp
        # would report them) must both survive as their own menu entry --
        # not just the first, not a fixed "one other OS" assumption.
        with tempfile.TemporaryDirectory() as tmp:
            source_mount = pathlib.Path(tmp) / "source"
            target_mount = pathlib.Path(tmp) / "target"
            (source_mount / "EFI" / "Linux").mkdir(parents=True)
            (source_mount / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi").write_bytes(b"uki")
            (source_mount / "EFI" / "systemd").mkdir(parents=True)
            (source_mount / "EFI" / "systemd" / "systemd-bootx64.efi").write_bytes(b"systemd-boot-binary")
            target_mount.mkdir()

            def run_side_effect(args, **kwargs):
                if args[0] == "cp":
                    import shutil
                    shutil.copy2(args[2], args[3])
                return _completed(0)

            foreign = [
                {"label": "Windows Boot Manager", "loaderPath": "\\EFI\\Microsoft\\Boot\\bootmgfw.efi"},
                {"label": "ubuntu", "loaderPath": "\\EFI\\ubuntu\\grubx64.efi"},
            ]
            with mock.patch.object(MODULE, "existing_mountpoint", return_value=str(source_mount)), \
                    mock.patch.object(MODULE.tempfile, "mkdtemp", return_value=str(target_mount)), \
                    mock.patch.object(MODULE, "foreign_boot_entries_on_esp", return_value=foreign), \
                    mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect):
                MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")

            entries_dir = target_mount / "loader" / "entries"
            windows_entry = (entries_dir / "coexist-other-os-0.conf").read_text()
            ubuntu_entry = (entries_dir / "coexist-other-os-1.conf").read_text()
            self.assertIn("Windows Boot Manager", windows_entry)
            self.assertIn("efi /EFI/Microsoft/Boot/bootmgfw.efi", windows_entry)
            self.assertIn("ubuntu", ubuntu_entry)
            self.assertIn("efi /EFI/ubuntu/grubx64.efi", ubuntu_entry)

    def test_does_not_write_a_chainload_entry_when_no_foreign_os_is_present(self):
        # A blank/erase-install-adjacent target with no other OS on the
        # ESP shouldn't get a fabricated "other OS" menu entry.
        with tempfile.TemporaryDirectory() as tmp:
            source_mount = pathlib.Path(tmp) / "source"
            target_mount = pathlib.Path(tmp) / "target"
            (source_mount / "EFI" / "Linux").mkdir(parents=True)
            (source_mount / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi").write_bytes(b"uki")
            (source_mount / "EFI" / "systemd").mkdir(parents=True)
            (source_mount / "EFI" / "systemd" / "systemd-bootx64.efi").write_bytes(b"systemd-boot-binary")
            target_mount.mkdir()

            def run_side_effect(args, **kwargs):
                if args[0] == "cp":
                    import shutil
                    shutil.copy2(args[2], args[3])
                return _completed(0)

            with mock.patch.object(MODULE, "existing_mountpoint", return_value=str(source_mount)), \
                    mock.patch.object(MODULE.tempfile, "mkdtemp", return_value=str(target_mount)), \
                    mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect):
                MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")

            self.assertFalse((target_mount / "loader" / "entries" / "coexist-other-os-0.conf").exists())

    def test_returns_the_names_of_copied_uki_files(self):
        # register_efi_boot_entry() needs to know exactly which UKI
        # file(s) got copied so it can point efibootmgr at the right
        # loader path -- this return value is that hand-off.
        with tempfile.TemporaryDirectory() as tmp:
            source_mount = pathlib.Path(tmp) / "source"
            target_mount = pathlib.Path(tmp) / "target"
            (source_mount / "EFI" / "Linux").mkdir(parents=True)
            (source_mount / "EFI" / "Linux" / "appmageos-dev-7.1.8.efi").write_bytes(b"x")
            target_mount.mkdir()

            def run_side_effect(args, **kwargs):
                if args[0] == "cp":
                    import shutil
                    shutil.copy2(args[2], args[3])
                return _completed(0)

            with mock.patch.object(MODULE, "existing_mountpoint", return_value=str(source_mount)), \
                    mock.patch.object(MODULE.tempfile, "mkdtemp", return_value=str(target_mount)), \
                    mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect):
                result = MODULE.merge_appmageos_into_esp("/dev/vda1", "/dev/vdb1", "/dev/vdb4")

            self.assertEqual(result["ukiNames"], ["appmageos-dev-7.1.8.efi"])

    def test_ignores_non_partition_children(self):
        children = [{"type": "disk", "path": "/dev/vdb", "parttype": MODULE._ESP_PARTTYPE}]
        self.assertIsNone(MODULE.find_existing_esp(children))


def _create_call(run):
    return next(call.args[0] for call in run.call_args_list if "--create" in call.args[0])


ESP_UUID = "bbbbbbbb-1111-2222-3333-444444444444"
# efibootmgr 18 prints the file node as "/\\EFI\\..." (no "File(...)").
V18_ENTRY = f"HD(1,GPT,{ESP_UUID},0x800,0x200000)/\\EFI\\systemd\\systemd-bootx64.efi"


class NvramDuplicateTest(unittest.TestCase):
    """An exact AppMageOS entry for this ESP and loader is reused, never
    duplicated (test laptop 2026-12-16: Boot0001 and Boot0002 identical)."""

    LOADER = "\\EFI\\systemd\\systemd-bootx64.efi"

    def _fake_run(self, listings, calls):
        def run(args, **kwargs):
            calls.append(list(args))
            if args[0] == "lsblk":
                return _completed_text(0, ESP_UUID + "\n")
            if args[:2] == ["efibootmgr", "-v"] or args == ["efibootmgr"]:
                return _completed_text(0, listings[0] if len(listings) == 1 else listings.pop(0))
            return _completed_text(0, "")
        return run

    def test_matches_both_efibootmgr_spellings(self):
        for path in (V18_ENTRY, V18_ENTRY.replace(")/\\EFI\\systemd\\systemd-bootx64.efi",
                                                  ")/File(\\EFI\\systemd\\systemd-bootx64.efi)")):
            listing = f"BootOrder: 0002\nBoot0002* AppMageOS\t{path}\n      dp: 04 01\n"
            with self.subTest(path=path):
                self.assertEqual(MODULE.matching_boot_entries(listing, "AppMageOS", ESP_UUID, 1, self.LOADER), ["0002"])
                self.assertEqual(MODULE.matching_boot_entries(listing, "AppMageOS", ESP_UUID, 2, self.LOADER), [])
                self.assertEqual(MODULE.matching_boot_entries(listing, "AppMageOS", ESP_UUID.replace("b", "c"), 1,
                                                              self.LOADER), [])

    def test_reuses_an_existing_entry_and_moves_it_first(self):
        listing = (f"BootCurrent: 0000\nBootOrder: 0000,0003\nBoot0000* Windows Boot Manager\tHD(1,GPT,{ESP_UUID},0x800,0x200000)/\\EFI\\Microsoft\\Boot\\bootmgfw.efi\n"
                   f"Boot0003* AppMageOS\t{V18_ENTRY}\n")
        calls = []
        with mock.patch.object(MODULE.subprocess, "run", side_effect=self._fake_run([listing], calls)):
            MODULE.register_efi_boot_entry("/dev/nvme0n1", "/dev/nvme0n1p1", self.LOADER)
        self.assertFalse([c for c in calls if "--create" in c])
        self.assertIn(["efibootmgr", "-o", "0003,0000"], calls)

    def _register(self, *entries, order, refuses=False):
        """register_efi_boot_entry() against a small firmware: (writing calls, {number: active}, BootOrder)."""
        entries = {number: [active, label, path] for number, active, label, path in entries}
        state, calls = {"order": order}, []

        def run(args, **_kwargs):
            if args[0] == "lsblk":
                return _completed_text(0, ESP_UUID + "\n")
            if args in (["efibootmgr"], ["efibootmgr", "-v"]):
                lines = [f"BootOrder: {state['order']}"]
                lines += [f"Boot{n}{'*' if active else ' '} {label}\t{path}" for n, (active, label, path) in entries.items()]
                return _completed_text(0, "\n".join(lines) + "\n")
            calls.append(list(args))
            if "--active" in args and not refuses:
                entries[args[args.index("--bootnum") + 1]][0] = True
            elif "--create" in args:
                entries["0009"] = [refuses != "always", "AppMageOS", V18_ENTRY]
                state["order"] += ",0009"
            elif "-o" in args:
                state["order"] = args[-1]
            return _completed_text(0, "")
        with mock.patch.object(MODULE.subprocess, "run", side_effect=run):
            try:
                MODULE.register_efi_boot_entry("/dev/nvme0n1", "/dev/nvme0n1p1", self.LOADER)
            finally:
                self.after = calls, {n: entry[0] for n, entry in entries.items()}, state["order"]
        return self.after

    WINDOWS = ("0000", True, "Windows Boot Manager", f"HD(1,GPT,{ESP_UUID},0x800,0x200000)/\\EFI\\Microsoft\\Boot\\bootmgfw.efi")

    def test_an_inactive_entry_of_ours_is_activated_and_nobody_elses(self):
        calls, active, order = self._register(self.WINDOWS, ("0003", False, "AppMageOS", V18_ENTRY),
                                              ("0004", False, "ubuntu", V18_ENTRY), order="0000,0003,0004")
        self.assertEqual(active, {"0000": True, "0003": True, "0004": False})
        self.assertEqual(order, "0003,0000,0004")
        self.assertFalse([call for call in calls if "--create" in call])

    def test_an_active_entry_goes_before_an_inactive_one(self):
        calls, active, order = self._register(("0003", False, "AppMageOS", V18_ENTRY), ("0004", True, "AppMageOS", V18_ENTRY),
                                              order="0003,0004")
        self.assertEqual((active, order), ({"0003": False, "0004": True}, "0004,0003"))
        self.assertFalse([call for call in calls if "--active" in call or "--create" in call])

    def test_a_new_entry_when_the_old_one_stays_inactive_and_an_error_when_that_one_does_too(self):
        entries = (self.WINDOWS, ("0003", False, "AppMageOS", V18_ENTRY))
        _calls, active, order = self._register(*entries, order="0000,0003", refuses=True)
        self.assertEqual((active["0009"], order), (True, "0009,0000,0003"))
        with self.assertRaises(RuntimeError):
            self._register(*entries, order="0000,0003", refuses="always")
        self.assertEqual(self.after[2], "0000,0003,0009")   # not put before Windows

    def test_moves_the_new_entry_first_not_a_stale_one(self):
        stale = f"HD(1,GPT,{ESP_UUID.replace('b', 'd')},0x800,0x200000)/\\EFI\\systemd\\systemd-bootx64.efi"
        before = f"BootOrder: 0000,0001\nBoot0001* AppMageOS\t{stale}\nBoot0000* Windows Boot Manager\tX\n"
        after = (f"BootOrder: 0000,0001,0002\nBoot0001* AppMageOS\t{stale}\nBoot0000* Windows Boot Manager\tX\n"
                 f"Boot0002* AppMageOS\t{V18_ENTRY}\n")
        # Listing order puts the stale entry last for efibootmgr without -v.
        plain = f"BootOrder: 0000,0001,0002\nBoot0002* AppMageOS\nBoot0000* Windows Boot Manager\nBoot0001* AppMageOS\n"
        calls = []
        with mock.patch.object(MODULE.subprocess, "run",
                               side_effect=self._fake_run([before, after, plain, plain], calls)):
            MODULE.register_efi_boot_entry("/dev/nvme0n1", "/dev/nvme0n1p1", self.LOADER)
        self.assertEqual(len([c for c in calls if "--create" in c]), 1)
        self.assertIn(["efibootmgr", "-o", "0002,0000,0001"], calls)


class RegisterEfiBootEntryTest(unittest.TestCase):
    """Copying the UKI onto the ESP alone doesn't make AppMageOS
    reachable from a real firmware boot menu -- confirmed live
    2026-08-24, efibootmgr was not even installed and no NVRAM entry was
    ever written. register_efi_boot_entry() is the fix: a real
    `efibootmgr --create` call."""

    def test_creates_an_efibootmgr_entry_pointing_at_the_copied_uki(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.register_efi_boot_entry("/dev/vdb", "/dev/vdb1", "\\EFI\\Linux\\appmageos-dev-7.1.8.efi")
        args = _create_call(run)
        self.assertEqual(args[0], "efibootmgr")
        self.assertIn("--create", args)
        # HD() is a valid abbreviated UEFI path and booted a real test laptop.
        self.assertNotIn("--full-dev-path", args)
        self.assertIn("/dev/vdb", args)
        self.assertIn("AppMageOS", args)
        self.assertIn("\\EFI\\Linux\\appmageos-dev-7.1.8.efi", args)

    def test_uses_the_esp_partition_number_not_the_whole_device(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.register_efi_boot_entry("/dev/vdb", "/dev/vdb1", "\\EFI\\Linux\\appmageos-dev-7.1.8.efi")
        args = _create_call(run)
        self.assertEqual(args[args.index("--part") + 1], "1")

    def test_sets_a_nonzero_firmware_timeout_so_the_boot_picker_is_actually_visible(self):
        # Regression: NVRAM Timeout defaults to 0 on every firmware
        # confirmed so far, which means firmware silently loads
        # BootOrder[0] instantly and never shows any picker at all --
        # a correctly-registered entry is not the same as a menu a user
        # can actually see and choose from.
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.register_efi_boot_entry("/dev/vdb", "/dev/vdb1", "\\EFI\\Linux\\appmageos-dev-7.1.8.efi")
        timeout_calls = [call for call in run.call_args_list if call.args[0][:2] == ["efibootmgr", "--timeout"]]
        self.assertEqual(len(timeout_calls), 1)
        self.assertNotEqual(timeout_calls[0].args[0][2], "0")

    def test_raises_when_efibootmgr_fails(self):
        with mock.patch.object(MODULE.subprocess, "run", side_effect=subprocess.CalledProcessError(1, ["efibootmgr"])):
            with self.assertRaises(subprocess.CalledProcessError):
                MODULE.register_efi_boot_entry("/dev/vdb", "/dev/vdb1", "\\EFI\\Linux\\appmageos-dev-7.1.8.efi")


class LiveCoexistSourceTest(unittest.TestCase):
    """coexist-install sources directly from the live medium's own root
    and ESP partitions -- no pre-extracted build artifacts, no manifest
    file. This replaces the earlier build-artifact-based design, which
    turned out to need a self-referential two-pass build (an image
    containing an extracted copy of itself) for no real benefit: the
    live medium the installer is running from already *is* the source."""

    def _lsblk_result(self, source):
        return json.dumps({"filesystems": [{"source": source}]})

    def test_live_root_partition_reads_findmnt_source_for_root(self):
        result = subprocess.CompletedProcess(args=[], returncode=0, stdout=self._lsblk_result("/dev/vda2"), stderr="")
        with mock.patch.object(MODULE.subprocess, "run", return_value=result):
            self.assertEqual(MODULE.live_root_partition(), "/dev/vda2")

    def test_live_root_partition_raises_when_source_is_not_a_real_device(self):
        # e.g. an overlay/tmpfs root reported by findmnt with no /dev/ source.
        result = subprocess.CompletedProcess(args=[], returncode=0, stdout=self._lsblk_result("overlay"), stderr="")
        with mock.patch.object(MODULE.subprocess, "run", return_value=result):
            with self.assertRaises(RuntimeError):
                MODULE.live_root_partition()

    def test_live_esp_partition_delegates_to_find_existing_esp_for_the_boot_disk(self):
        # Regression: an earlier version called `lsblk --json <device>`
        # directly and assumed the result nested partitions under a
        # "children" key -- confirmed live that this scoped form returns
        # a flat blockdevices list instead, unlike inventory()'s own
        # unscoped system-wide call. Must reuse inventory() rather than
        # a fresh scoped lsblk call.
        children = [{"type": "part", "path": "/dev/vda1", "parttype": MODULE._ESP_PARTTYPE}]
        with mock.patch.object(MODULE, "live_boot_disk", return_value="/dev/vda"), \
                mock.patch.object(MODULE, "inventory", return_value=[{"path": "/dev/vda", "children": children}]):
            self.assertEqual(MODULE.live_esp_partition(), "/dev/vda1")

    def test_live_esp_partition_returns_none_when_disk_not_found_in_inventory(self):
        with mock.patch.object(MODULE, "live_boot_disk", return_value="/dev/vda"), \
                mock.patch.object(MODULE, "inventory", return_value=[]):
            self.assertIsNone(MODULE.live_esp_partition())

    def test_live_esp_partition_returns_none_when_no_boot_disk(self):
        with mock.patch.object(MODULE, "live_boot_disk", return_value=None):
            self.assertIsNone(MODULE.live_esp_partition())

    def test_live_coexist_source_combines_root_esp_and_size(self):
        size_result = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=json.dumps({"blockdevices": [{"path": "/dev/vda2", "size": 6442450944}]}), stderr="",
        )
        with mock.patch.object(MODULE, "live_root_partition", return_value="/dev/vda2"), \
                mock.patch.object(MODULE, "live_esp_partition", return_value="/dev/vda1"), \
                mock.patch.object(MODULE.subprocess, "run", return_value=size_result):
            source = MODULE.live_coexist_source()
        self.assertEqual(source, {"rootPartition": "/dev/vda2", "rootBytes": 6442450944, "espPartition": "/dev/vda1",
                                  "rootFstype": ""})

    def test_live_coexist_source_raises_when_no_esp_found(self):
        with mock.patch.object(MODULE, "live_root_partition", return_value="/dev/vda2"), \
                mock.patch.object(MODULE, "live_esp_partition", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "EFI System Partition"):
                MODULE.live_coexist_source()

    def test_live_coexist_source_raises_when_root_size_is_zero(self):
        size_result = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=json.dumps({"blockdevices": [{"path": "/dev/vda2", "size": 0}]}), stderr="",
        )
        with mock.patch.object(MODULE, "live_root_partition", return_value="/dev/vda2"), \
                mock.patch.object(MODULE, "live_esp_partition", return_value="/dev/vda1"), \
                mock.patch.object(MODULE.subprocess, "run", return_value=size_result):
            with self.assertRaises(RuntimeError):
                MODULE.live_coexist_source()


class CopyWifiCredentialsTest(unittest.TestCase):
    def test_copies_only_iwd_credential_files_and_locks_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = pathlib.Path(tmp) / "source-iwd"
            source.mkdir()
            (source / "HomeNet.psk").write_text("[Security]\nPassphrase=secret\n")
            (source / "OpenNet.open").write_text("[Settings]\n")
            (source / "notes.txt").write_text("not a credential file")
            target_root = pathlib.Path(tmp) / "target"
            target_root.mkdir()

            with mock.patch.object(MODULE, "IWD_CREDENTIALS_DIR", source):
                MODULE.copy_wifi_credentials(target_root)

            copied = sorted(p.name for p in (target_root / "lib/iwd").iterdir())
            self.assertEqual(copied, ["HomeNet.psk", "OpenNet.open"])
            mode = (target_root / "lib/iwd/HomeNet.psk").stat().st_mode & 0o777
            self.assertEqual(mode, 0o600)

    def test_missing_source_directory_is_a_silent_no_op(self):
        with tempfile.TemporaryDirectory() as tmp:
            target_root = pathlib.Path(tmp) / "target"
            target_root.mkdir()
            missing_source = pathlib.Path(tmp) / "no-such-iwd-dir"
            with mock.patch.object(MODULE, "IWD_CREDENTIALS_DIR", missing_source):
                MODULE.copy_wifi_credentials(target_root)  # must not raise
            self.assertFalse((target_root / "lib/iwd").exists())


class LiveBootDiskTest(unittest.TestCase):
    def test_live_boot_disk_returns_first_source_disk(self):
        with mock.patch.object(MODULE, "source_disks", return_value={"/dev/sda"}):
            self.assertEqual(MODULE.live_boot_disk(), "/dev/sda")

    def test_live_boot_disk_returns_none_when_empty(self):
        with mock.patch.object(MODULE, "source_disks", return_value=set()):
            self.assertIsNone(MODULE.live_boot_disk())

    def test_the_live_medium_is_never_ejected(self):
        """The live system runs from the stick until the restart, so
        nothing unmounts or powers it off; the window asks the person to remove
        it once the screen goes dark."""
        self.assertFalse(hasattr(MODULE, "eject_media"))
        self.assertFalse(hasattr(MODULE, "_lazy_unmount_disk_mounts"))
        self.assertFalse(hasattr(MODULE.InstallerService, "EjectMedia"))


class PartitionNumberFromDeviceTest(unittest.TestCase):
    def test_extracts_trailing_digits(self):
        self.assertEqual(MODULE.partition_number_from_device("/dev/vdb3"), 3)
        self.assertEqual(MODULE.partition_number_from_device("/dev/nvme0n1p2"), 2)

    def test_raises_when_no_trailing_digits(self):
        with self.assertRaises(RuntimeError):
            MODULE.partition_number_from_device("/dev/vdb")


class ShrinkPartitionFilesystemTest(unittest.TestCase):
    def test_ntfs_runs_check_before_size(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run:
            MODULE.shrink_partition_filesystem("/dev/vdb3", "ntfs", 5_000_000_000)
        steps = [call.args[0] for call in run.call_args_list if call.args[0][0] == "ntfsresize"]
        self.assertIn("--check", steps[0])
        self.assertIn("--no-action", steps[1])
        self.assertEqual(steps[2][-3:], ["--size", "5000000000", "/dev/vdb3"])

    # ext4 and btrfs, with real file systems: test_installer_other_systems.py.
    def test_unsupported_fstype_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "not supported"):
            MODULE.shrink_partition_filesystem("/dev/vda2", "xfs", 10 * 1024 * 1024)


class ResizeGptPartitionTest(unittest.TestCase):
    SGDISK_INFO = (
        "Partition GUID code: EBD0A0A2-B9E5-4433-87C0-68B6B72699C7 (Microsoft basic data)\n"
        "Partition unique GUID: AAAAAAAA-1111-2222-3333-444444444444\n"
        "First sector: 1050624 (at 512.0 KiB)\n"
        "Last sector: 26214400 (at 12.5 GiB)\n"
        "Partition size: 25163777 sectors (12.0 GiB)\n"
        "Attribute flags: 0000000000000000\n"
        "Partition name: 'Windows'\n"
    )

    def test_deletes_and_recreates_with_same_start_smaller_end(self):
        info_result = subprocess.CompletedProcess(args=[], returncode=0, stdout=self.SGDISK_INFO, stderr="")
        expected_end = 1050624 + 5_000_000_000 // 512 - 1
        after = subprocess.CompletedProcess([], 0, self.SGDISK_INFO.replace("Last sector: 26214400", f"Last sector: {expected_end}"), "")
        with mock.patch.object(MODULE.subprocess, "run", side_effect=[info_result, _completed(0), _completed(0), after, _completed(0), _completed(0)]) as run, \
                mock.patch.object(MODULE, "logical_sector", return_value=512):
            MODULE.resize_gpt_partition("/dev/vdb", "/dev/vdb3", 5_000_000_000)
        calls = run.call_args_list
        self.assertEqual(calls[0].args[0], ["sgdisk", "-i", "3", "/dev/vdb"])
        self.assertTrue(calls[1].args[0][1].startswith("--backup="))
        recreate = calls[2].args[0]
        self.assertEqual(recreate[:2], ["sgdisk", "-a1"])
        self.assertIn("-d3", recreate)
        self.assertIn(f"-n3:1050624:{expected_end}", recreate)
        self.assertIn("-t3:ebd0a0a2-b9e5-4433-87c0-68b6b72699c7", recreate)
        self.assertIn("-c3:Windows", recreate)
        self.assertIn("-u3:AAAAAAAA-1111-2222-3333-444444444444", recreate)
        self.assertIn("-A3:=:0x0000000000000000", recreate)

    def test_stops_when_partition_identity_does_not_survive_write(self):
        before = MODULE.sgdisk_partition_info
        info = dict(first_sector=2048, last_sector=100000, attributes=0,
                    unique_guid="aaaaaaaa-1111-2222-3333-444444444444",
                    parttype=MODULE._ROOT_PARTTYPE, name="Windows")
        after = {**info, "last_sector": 4095, "unique_guid": "changed"}
        with mock.patch.object(MODULE, "sgdisk_partition_info", side_effect=[info, after]), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run, \
                mock.patch.object(MODULE, "logical_sector", return_value=512), \
                mock.patch.object(MODULE, "reread_partition_table") as reread:
            with self.assertRaisesRegex(RuntimeError, "metadata changed"):
                MODULE.resize_gpt_partition("/dev/vdb", "/dev/vdb3", 1024 * 1024)
        self.assertTrue(run.call_args.args[0][1].startswith("--load-backup="))
        reread.assert_not_called()

    def test_missing_unique_guid_prevents_any_write(self):
        text = self.SGDISK_INFO.replace("Partition unique GUID: AAAAAAAA-1111-2222-3333-444444444444\n", "")
        with mock.patch.object(MODULE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, text, "")) as run, \
                mock.patch.object(MODULE, "logical_sector", return_value=512):
            with self.assertRaisesRegex(RuntimeError, "Could not read"):
                MODULE.resize_gpt_partition("/dev/vdb", "/dev/vdb3", 1024 * 1024)
        self.assertEqual(run.call_count, 1)


class ExecuteCoexistInstallGuardsTest(unittest.TestCase):
    """execute_coexist_install() re-validates against a fresh inventory()
    rather than trusting the plan snapshot -- these confirm it refuses to
    proceed rather than silently mutating a disk that changed underneath
    the plan."""

    def _plan(self, **overrides):
        plan = {
            "target": {"stableId": "SERIAL123", "path": "/dev/vdb"},
            "esp": {"partition": "/dev/vdb1"},
            "changes": [
                {"action": "create", "type": "root", "sizeBytes": 100},
                {"action": "create", "type": "root-b", "sizeBytes": 1024**3},
                {"action": "create", "type": "var", "sizeBytes": 50},
                {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3},
            ],
            "profile": {"username": "alex"},
        }
        plan.update(overrides)
        return plan

    def test_refuses_when_target_disk_no_longer_matches(self):
        with mock.patch.object(MODULE, "inventory", return_value=[]):
            with self.assertRaisesRegex(RuntimeError, "target identity changed"):
                MODULE.execute_coexist_install(self._plan(), "pw")

    def test_refuses_when_esp_partition_changed(self):
        disk = {
            "stableId": "SERIAL123", "path": "/dev/vdb", "children": [
                {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE},
            ],
            "estimatedFreeBytes": 10_000_000_000,
        }
        with mock.patch.object(MODULE, "inventory", return_value=[disk]):
            plan = self._plan(esp=json.loads('{"partition": "/dev/vdb9"}'))
            with self.assertRaisesRegex(RuntimeError, "EFI System Partition changed"):
                MODULE.execute_coexist_install(plan, "pw")

    def test_refuses_when_free_space_shrank_below_plan(self):
        disk = {
            "stableId": "SERIAL123", "path": "/dev/vdb", "children": [
                {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE},
            ],
            "estimatedFreeBytes": 10,
        }
        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}):
            with self.assertRaisesRegex(RuntimeError, "free space.*changed"):
                MODULE.execute_coexist_install(self._plan(), "pw")


class ExecuteCoexistInstallCopiesLiveRootDirectlyTest(unittest.TestCase):
    """Confirms the real architecture point end-to-end within
    execute_coexist_install(): the root partition is populated by a
    direct dd from the live medium's own root partition, not from any
    extracted file."""

    def test_dd_sources_from_the_live_root_partition(self):
        disk = {
            "stableId": "SERIAL123", "path": "/dev/vdb",
            "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}],
            "estimatedFreeBytes": 10_000_000_000,
        }
        plan = {
            "target": {"stableId": "SERIAL123", "path": "/dev/vdb"},
            "esp": {"partition": "/dev/vdb1"},
            "changes": [
                {"action": "create", "type": "root", "sizeBytes": 100},
                {"action": "create", "type": "root-b", "sizeBytes": 1024**3},
                {"action": "create", "type": "var", "sizeBytes": 50},
                {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3},
            ],
            "profile": {"username": "alex"},
        }
        mktemp_result = subprocess.CompletedProcess(args=[], returncode=0, stdout="/run/appmage/coexist-var-mount.abc\n", stderr="")

        def run_side_effect(args, **kwargs):
            if args[0] == "mktemp":
                return mktemp_result
            return _completed(0)

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp") as merge_esp, \
                mock.patch.object(MODULE, "dd_with_progress") as dd_with_progress, \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect), \
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"), \
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace"):
            MODULE.execute_coexist_install(plan, "pw")

        dd_with_progress.assert_called_once_with("/dev/vda2", "/dev/vdb2", 50, mock.ANY, "copy-root")
        merge_esp.assert_called_once_with("/dev/vda1", "/dev/vdb1", "/dev/vdb5")

    def test_creates_an_empty_labeled_root_b_partition_of_the_right_type(self):
        # Root-B must be created with no format/content --
        # its GPT entry alone is the entire cost (see COEXIST_ROOT_B_BYTES).
        disk = {
            "stableId": "SERIAL123", "path": "/dev/vdb",
            "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}],
            "estimatedFreeBytes": 10_000_000_000,
        }
        plan = {
            "target": {"stableId": "SERIAL123", "path": "/dev/vdb"},
            "esp": {"partition": "/dev/vdb1"},
            "changes": [
                {"action": "create", "type": "root", "sizeBytes": 100},
                {"action": "create", "type": "root-b", "sizeBytes": 1024**3},
                {"action": "create", "type": "var", "sizeBytes": 50},
                {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3},
            ],
            "profile": {"username": "alex"},
        }
        mktemp_result = subprocess.CompletedProcess(args=[], returncode=0, stdout="/run/appmage/coexist-var-mount.abc\n", stderr="")

        def run_side_effect(args, **kwargs):
            if args[0] == "mktemp":
                return mktemp_result
            return _completed(0)

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp"), \
                mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.2.0"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", wraps=lambda args, **kwargs: run_side_effect(args, **kwargs)) as run, \
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"), \
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace"):
            MODULE.execute_coexist_install(plan, "pw")

        sgdisk_call = next(call for call in run.call_args_list if call.args[0][0] == "sgdisk")
        args = sgdisk_call.args[0]
        # /dev/vdb1 (ESP) is the only existing partition, so root=2, root-b=3.
        self.assertIn("-n3:0:+1024M", args)
        self.assertIn(f"-t3:{MODULE._ROOT_PARTTYPE}", args)
        self.assertIn("-c3:_empty", args)
        self.assertIn("-c2:AppMageOS_0.2.0", args)


class CoexistVeritySlotBTest(unittest.TestCase):
    """A verity release coexist install must create BOTH slot-B
    partitions -- the root slot AND its paired verity hash slot, each
    `_empty`-labelled but of the right GPT type."""

    _VERITY_SOURCE = {
        "rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1",
        "verity": {"verityBytes": 40 * 1024**2, "dataPartition": "/dev/vda2",
                   "verityPartition": "/dev/vda3", "dataUuid": "d37fe073-574a-c252-33e7-1bea625052ae",
                   "hashUuid": "c9f48161-fce5-04fa-921e-a4987c152acf"},
    }

    def _run_plan(self, changes):
        disk = {
            "stableId": "SERIAL123", "path": "/dev/vdb",
            "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}],
            "estimatedFreeBytes": 30_000_000_000,
        }
        plan = {
            "target": {"stableId": "SERIAL123", "path": "/dev/vdb"},
            "esp": {"partition": "/dev/vdb1"}, "profile": {"username": "alex"},
            "changes": changes,
        }
        mktemp = subprocess.CompletedProcess(args=[], returncode=0, stdout="/run/appmage/x.abc\n", stderr="")

        def side(args, **kw):
            return mktemp if args[0] == "mktemp" else _completed(0)

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=self._VERITY_SOURCE), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp"), \
                mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.2.0"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=side) as run, \
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"), \
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace"):
            MODULE.execute_coexist_install(plan, "pw")
        return run

    def test_create_plan_includes_a_root_b_verity_change_on_a_verity_install(self):
        svc = MODULE.InstallerService.__new__(MODULE.InstallerService)
        svc.plans = {}
        disk = {
            "stableId": "S", "path": "/dev/vdb", "size": 200 * 1024**3, "model": "m", "serial": "s",
            "estimatedFreeBytes": 60 * 1024**3, "detectedOperatingSystems": [],
            "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE}],
        }
        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "find_existing_esp", return_value="/dev/vdb1"), \
                mock.patch.object(MODULE, "live_coexist_source", return_value=self._VERITY_SOURCE), \
                mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")):
            out = json.loads(svc.CreateCoexistPlan("S", json.dumps(
                {"useFreeSpaceBytes": 40 * 1024**3, "shrink": None}), "{}"))
        types = [c.get("type") for c in out["changes"] if c.get("action") == "create"]
        self.assertIn("root-b", types)
        self.assertIn("root-b-verity", types)

    def test_execute_creates_the_empty_verity_slot_b(self):
        run = self._run_plan([
            {"action": "create", "type": "root-verity", "sizeBytes": 40 * 1024**2},
            {"action": "create", "type": "root", "sizeBytes": 100},
            {"action": "create", "type": "root-b", "sizeBytes": 6 * 1024**3},
            {"action": "create", "type": "root-b-verity", "sizeBytes": 64 * 1024**2},
            {"action": "create", "type": "var", "sizeBytes": 50},
            {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3},
        ])
        sgdisk = next(c.args[0] for c in run.call_args_list if c.args[0][0] == "sgdisk" and any(a.startswith("-n") for a in c.args[0]))
        # ESP=1 -> root=2, verity-A=3, root-b=4, root-b-verity=5, var=6, xbootldr=7
        self.assertIn(f"-t3:{MODULE._ROOT_VERITY_PARTTYPE}", sgdisk)
        self.assertIn("-c3:root-x86-64-verity", sgdisk)
        self.assertIn(f"-t5:{MODULE._ROOT_VERITY_PARTTYPE}", sgdisk)
        self.assertIn("-c5:_empty", sgdisk)
        self.assertIn(f"-t4:{MODULE._ROOT_PARTTYPE}", sgdisk)
        self.assertIn("-c4:_empty", sgdisk)

    def test_find_existing_distinguishes_the_two_empty_partitions(self):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE, "partlabel": "EFI system partition"},
            {"type": "part", "path": "/dev/vdb2", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.2.0", "size": 5 * 1024**3},
            {"type": "part", "path": "/dev/vdb3", "parttype": MODULE._ROOT_VERITY_PARTTYPE, "partlabel": "AppMageOS_0.2.0_verity", "size": 40 * 1024**2},
            {"type": "part", "path": "/dev/vdb4", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "_empty", "size": 6 * 1024**3},
            {"type": "part", "path": "/dev/vdb5", "parttype": MODULE._ROOT_VERITY_PARTTYPE, "partlabel": "_empty", "size": 64 * 1024**2},
            {"type": "part", "path": "/dev/vdb6", "parttype": MODULE._VAR_PARTTYPE, "partlabel": "var", "size": 50},
            {"type": "part", "path": "/dev/vdb7", "parttype": MODULE._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": 1024**3},
        ]
        found = MODULE.find_existing_appmageos_partitions(children)
        self.assertEqual(found["root-verity"], "/dev/vdb3")
        self.assertEqual(found["root-b"], "/dev/vdb4")
        self.assertEqual(found["root-b-verity"], "/dev/vdb5")


class ExecuteReinstallInstallRootBTest(unittest.TestCase):
    """Reinstall must reset an existing root-B to empty
    (stale relative to the freshly-overwritten root-A) and must not
    invent one for a pre-A/B install that never had one."""

    def _disk(self, with_root_b):
        children = [
            {"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE, "partlabel": "EFI system partition"},
            {"type": "part", "path": "/dev/vdb2", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "AppMageOS_0.1.0", "size": 100},
            {"type": "part", "path": "/dev/vdb3", "parttype": MODULE._VAR_PARTTYPE, "partlabel": "var", "size": 50},
            {"type": "part", "path": "/dev/vdb4", "parttype": MODULE._XBOOTLDR_PARTTYPE, "partlabel": "xbootldr", "size": 1024**3},
        ]
        if with_root_b:
            children.append({"type": "part", "path": "/dev/vdb5", "parttype": MODULE._ROOT_PARTTYPE, "partlabel": "_empty", "size": 1024**3})
        return {"stableId": "SERIAL123", "path": "/dev/vdb", "children": children}

    def _run(self, disk, changes):
        existing = MODULE.find_existing_appmageos_partitions(disk["children"])
        plan = {
            "target": {"stableId": "SERIAL123", "path": "/dev/vdb"},
            "esp": {"partition": "/dev/vdb1"},
            "existingAppMageOsPartitions": existing,
            "reinstallMode": "retain",
            "profile": {"username": "alex"},
            "changes": [{"action": "delete", "partitions": [
                existing["root-x86-64"], existing["xbootldr"],
            ] + ([existing["root-b"]] if "root-b" in existing else [])}] + changes + [
                {"action": "retain", "type": "var", "partition": existing["var"]},
            ],
        }
        mktemp_result = subprocess.CompletedProcess(args=[], returncode=0, stdout="/run/appmage/reinstall-var-mount.abc\n", stderr="")

        def run_side_effect(args, **kwargs):
            if args[0] == "mktemp":
                return mktemp_result
            return _completed(0)

        with mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={"rootPartition": "/dev/vda2", "rootBytes": 50, "espPartition": "/dev/vda1"}), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "merge_appmageos_into_esp"), \
                mock.patch.object(MODULE, "dd_with_progress"), \
                mock.patch.object(MODULE, "current_appmageos_root_label", return_value="AppMageOS_0.2.0"), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect) as run, \
                mock.patch("pathlib.Path.mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), mock.patch("pathlib.Path.write_text"), \
                mock.patch("pathlib.Path.rmdir"), mock.patch.object(MODULE.os, "chmod"), mock.patch.object(MODULE.os, "replace"):
            MODULE.execute_reinstall_install(plan, "pw")
        return run

    def test_resets_an_existing_root_b_to_empty(self):
        disk = self._disk(with_root_b=True)
        run = self._run(disk, [{"action": "create", "type": "root", "sizeBytes": 100},
                                {"action": "create", "type": "root-b", "sizeBytes": 1024**3},
                                {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3}])
        delete_call = next(call for call in run.call_args_list if call.args[0][0] == "sgdisk" and any(a.startswith("-d") for a in call.args[0]))
        # root (vdb2), xbootldr (vdb4), root-b (vdb5) all deleted
        for d in ("-d2", "-d4", "-d5"):
            self.assertIn(d, delete_call.args[0])
        # recreated with FRESH sequential numbers after the remaining
        # partitions (esp=1, var=3) -> root=4, root-b=5, xbootldr=6
        create_call = next(call for call in run.call_args_list if call.args[0][0] == "sgdisk"
                           and any(a.startswith("-n") for a in call.args[0]))
        create = create_call.args[0]
        self.assertIn("-c4:AppMageOS_0.2.0", create)
        self.assertIn(f"-t4:{MODULE._ROOT_PARTTYPE}", create)
        self.assertIn("-c5:_empty", create)
        self.assertIn(f"-t5:{MODULE._ROOT_PARTTYPE}", create)
        self.assertIn(f"-t6:{MODULE._XBOOTLDR_PARTTYPE}", create)

    def test_does_not_invent_a_root_b_for_a_pre_a_b_install(self):
        disk = self._disk(with_root_b=False)
        run = self._run(disk, [{"action": "create", "type": "root", "sizeBytes": 100},
                                {"action": "create", "type": "xbootldr", "sizeBytes": 1024**3}])
        sgdisk_calls = [call for call in run.call_args_list if call.args[0][0] == "sgdisk"]
        for call in sgdisk_calls:
            self.assertNotIn("_empty", call.args[0])
            self.assertFalse(any("_empty" in str(arg) for arg in call.args[0]))


class ExecutionProgressTest(unittest.TestCase):
    def test_write_then_read_round_trips(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "install-progress.json"
            with mock.patch.object(MODULE, "EXECUTION_PROGRESS_PATH", path):
                MODULE.write_execution_progress(2, 6, "Copying system files", percent=45)
                result = MODULE.read_execution_progress()
        self.assertEqual(result, {
            "stepIndex": 2, "stepTotal": 6, "label": "Copying system files", "percent": 45,
            "complete": False, "success": None, "error": None, "result": None,
        })

    def test_write_execution_progress_can_carry_the_terminal_completion_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "install-progress.json"
            with mock.patch.object(MODULE, "EXECUTION_PROGRESS_PATH", path):
                MODULE.write_execution_progress(6, 6, "Finishing installation", percent=100, complete=True, success=True, result={"rebootRequired": True})
                result = MODULE.read_execution_progress()
        self.assertEqual(result["complete"], True)
        self.assertEqual(result["success"], True)
        self.assertEqual(result["result"], {"rebootRequired": True})

    def test_read_returns_none_when_no_progress_written(self):
        missing = pathlib.Path(tempfile.gettempdir()) / "appmage-progress-does-not-exist.json"
        with mock.patch.object(MODULE, "EXECUTION_PROGRESS_PATH", missing):
            self.assertIsNone(MODULE.read_execution_progress())

    def test_clear_removes_the_file_without_raising_if_already_gone(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "install-progress.json"
            with mock.patch.object(MODULE, "EXECUTION_PROGRESS_PATH", path):
                MODULE.write_execution_progress(1, 3, "Working")
                MODULE.clear_execution_progress()
                self.assertIsNone(MODULE.read_execution_progress())
                MODULE.clear_execution_progress()  # must not raise on an already-clear file

    def test_write_execution_progress_never_raises_on_write_failure(self):
        with mock.patch.object(MODULE.pathlib.Path, "mkdir", side_effect=OSError("read-only")):
            MODULE.write_execution_progress(0, 1, "Preparing")  # must not raise


class DdWithProgressTest(unittest.TestCase):
    def _fake_process(self, lines, returncode=0):
        process = mock.Mock()
        process.stderr = iter(lines)
        process.wait.return_value = returncode
        process.returncode = returncode
        return process

    def _copy(self, process, fractions, **kwargs):
        """dd_with_progress over a drive that has taken FRACTIONS of the copy at each look; returns
        what the progress was told."""
        progress, looks = mock.Mock(), iter(fractions)
        meter = mock.Mock(fraction=lambda: next(looks))
        with mock.patch.object(MODULE.subprocess, "Popen", return_value=process) as popen, \
                mock.patch.object(MODULE, "WriteMeter", return_value=meter):
            MODULE.dd_with_progress("/dev/src", "/dev/dst", 100, progress, "copy-root", **kwargs)
        return progress, popen

    def _busy(self, lines, looks):
        process = self._fake_process(lines)
        process.wait.side_effect = [subprocess.TimeoutExpired("dd", 0.5)] * looks + [0, 0]
        return process

    def test_the_bar_follows_what_the_drive_took_not_what_dd_handed_over(self):
        # dd has read everything into the page cache at once; the drive is still at 10%.
        progress, _popen = self._copy(self._busy(["100 bytes copied, 1 s, 100 B/s\n"], 3), [0.1, 0.4, 0.8])
        progress.start.assert_called_once_with("copy-root", MODULE.WRITING)
        self.assertEqual([call.args[0] for call in progress.update.call_args_list], [0.1, 0.4, 0.8])
        progress.done.assert_called_once_with()

    def test_without_write_counts_the_flush_keeps_its_own_share(self):
        progress, _popen = self._copy(self._busy(["100 bytes copied, 1 s, 100 B/s\n"], 2), [None, None])
        self.assertLessEqual(max(call.args[0] for call in progress.update.call_args_list), 0.9)

    def test_raises_when_dd_exits_nonzero(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self._copy(self._fake_process([], returncode=1), [])

    def test_a_drive_that_stops_taking_data_ends_the_copy(self):
        process = self._busy([], 3)
        with mock.patch.object(MODULE, "COPY_STALL_DEADLINE_S", -1), self.assertRaises(subprocess.TimeoutExpired):
            self._copy(process, [0.1, 0.1, 0.1])
        process.kill.assert_called_once_with()

    def test_actually_limits_the_copy_to_total_bytes_not_just_the_percent_math(self):
        # Regression, confirmed live 2026-08-20: dd had no count= at
        # all, so it always read until EOF of the whole source device
        # regardless of total_bytes -- total_bytes only ever fed the
        # percent-complete calculation, never actually limited what got
        # copied. For erase-install's whole-disk clone (source device
        # capacity > disk_used_bytes()'s real-content estimate), this
        # made the reported percent cap out early while dd kept silently
        # copying the rest of the source disk in the background --
        # visibly "stuck" at some percent, then jumping straight to
        # done, taking exactly as long as before the "fix" that was
        # supposed to speed this up.
        process = self._fake_process(["100 bytes copied, 1 s, 100 B/s\n"])
        with mock.patch.object(MODULE.subprocess, "Popen", return_value=process) as popen:
            MODULE.dd_with_progress("/dev/src", "/dev/dst", 7640973312, mock.Mock(), "copy-root")
        dd_args = popen.call_args.args[0]
        self.assertIn("iflag=count_bytes", dd_args)
        self.assertIn("count=7640973312", dd_args)


class ExecuteEraseInstallTest(unittest.TestCase):
    """Regression: ExecutePlan's erase-install branch originally ran a
    raw os.read()/os.write() copy loop directly and synchronously
    inside the D-Bus handler, with zero write_execution_progress()
    calls anywhere in it -- the same "frozen progress bar" problem
    already fixed for coexist-install, never carried over here.
    execute_erase_install() is the fix: same real, byte-level progress
    (via dd_with_progress, already independently tested above) and the
    same background-thread execution model."""

    def _base_plan(self):
        return {
            "target": {"stableId": "TEST-DISK", "path": "/dev/vdb"},
            "profile": {"username": "e2euser"},
            "_password": "e2etestpass",
        }

    def _disk(self, eligible=True):
        return {"stableId": "TEST-DISK", "path": "/dev/vdb", "eligible": eligible, "size": 100 * 1024 * 1024 * 1024}

    _LIVE = {
        "disk": "/dev/vda",
        "esp": {"path": "/dev/vda1", "size": 1024**3, "partuuid": None, "partlabel": "esp", "fstype": "vfat"},
        "root": {"path": "/dev/vda2", "size": 4 * 1024**3, "partuuid": "deadbeef-a000-4000-a000-00000000000a",
                 "partlabel": "AppMageOS_0.3.0-alpha.1", "fstype": "erofs"},
        "rootVerity": None, "rootBVerity": None,
        "rootB": {"path": "/dev/vda3", "size": 6 * 1024**3, "partuuid": None, "partlabel": "_empty", "fstype": ""},
        "var": {"path": "/dev/vda4", "size": 100 * 1024**2, "partuuid": None, "partlabel": "var", "fstype": "btrfs"},
    }

    def test_writes_the_image_with_real_progress_and_marks_installed(self):
        # The erase install lays out its own GPT now (image-size-and-
        # partition-layout.md §5; layout details in
        # test_installer_slot_layout.py). What this keeps covering: the var
        # partition the layout created is the one mounted, grown and marked
        # installed -- an earlier lsblk-shape bug silently skipped
        # appmage-mark-installed on every real erase install.
        plan = self._base_plan()
        mark_installed_calls = []

        def run_side_effect(args, **kwargs):
            if args[0] == "mktemp":
                return _completed_text(0, "/run/appmage/var-mount.abcdef\n")
            if args[0] == "/usr/lib/appmage/appmage-mark-installed":
                mark_installed_calls.append(args)
            return _completed(0)

        with mock.patch.object(MODULE, "inventory", return_value=[self._disk()]), \
                mock.patch.object(MODULE, "erase_install_source_status", return_value={
                    "ready": True, "device": "/dev/vda", "sizeBytes": 1024,
                }), \
                mock.patch.object(MODULE, "live_disk_partitions", return_value=self._LIVE), \
                mock.patch.object(MODULE.os, "stat", return_value=mock.Mock(st_mode=0)), \
                mock.patch.object(MODULE.stat, "S_ISBLK", return_value=True), \
                mock.patch.object(MODULE, "dd_with_progress") as dd_progress, \
                mock.patch.object(MODULE, "reread_partition_table"), \
                mock.patch.object(MODULE, "copy_wifi_credentials"), \
                mock.patch.object(MODULE, "provision_first_person"), mock.patch.object(MODULE, "record_disk_protection"), \
                mock.patch.object(MODULE, "register_installed_disk_boot_entry"), \
                mock.patch.object(MODULE, "prune_removable_media_boot_entries"), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE.pathlib.Path, "mkdir"), mock.patch.object(MODULE.appmage_modes, "folder"), \
                mock.patch.object(MODULE.pathlib.Path, "write_text"), \
                mock.patch.object(MODULE.pathlib.Path, "rmdir"), \
                mock.patch.multiple(MODULE.os, chmod=mock.DEFAULT, replace=mock.DEFAULT), \
                mock.patch.object(MODULE, "write_execution_progress") as write_progress, \
                mock.patch.object(MODULE.subprocess, "run", side_effect=run_side_effect) as run:
            result = MODULE.execute_erase_install(plan)

        # Real byte-level progress, partition by partition.
        dd_progress.assert_any_call("/dev/vda2", "/dev/vdb2", 4 * 1024**3, mock.ANY, "copy-root", sparse=False)
        self.assertEqual(len(mark_installed_calls), 1)
        mount_calls = [call.args[0] for call in run.call_args_list if call.args[0][0] == "mount"]
        self.assertTrue(any("/dev/vdb4" in call for call in mount_calls), "var partition was not correctly resolved and mounted")
        # The copied var btrfs is the medium's minimized one: it must be
        # grown to the new partition explicitly (confirmed live 2026-08-20
        # that growing only the GPT entry left the filesystem at 117 MB).
        resize_calls = [call.args[0] for call in run.call_args_list if call.args[0][:3] == ["btrfs", "filesystem", "resize"]]
        self.assertEqual(len(resize_calls), 1, "var filesystem was not explicitly resized after mounting")
        self.assertEqual(resize_calls[0], ["btrfs", "filesystem", "resize", "max", mock.ANY])
        self.assertEqual(result["success"], True)
        self.assertEqual(result["target"], "/dev/vdb")
        self.assertTrue(result["rebootRequired"])
        # Terminal progress written before the self-disable, same as coexist.
        final_call = write_progress.call_args_list[-1]
        self.assertTrue(final_call.kwargs["complete"])
        self.assertTrue(final_call.kwargs["success"])
        # One number for the whole install: never backwards, 100 only at the end.
        percents = [call.kwargs["percent"] for call in write_progress.call_args_list]
        self.assertEqual(percents, sorted(percents))
        self.assertEqual((percents[-1], percents.count(100)), (100, 1))

    def test_raises_when_target_identity_changed_since_planning(self):
        plan = self._base_plan()
        with mock.patch.object(MODULE, "inventory", return_value=[self._disk(eligible=False)]), \
                mock.patch.object(MODULE, "write_execution_progress"):
            with self.assertRaisesRegex(RuntimeError, "target identity changed"):
                MODULE.execute_erase_install(plan)

    def test_raises_when_boot_medium_not_found(self):
        plan = self._base_plan()
        with mock.patch.object(MODULE, "inventory", return_value=[self._disk()]), \
                mock.patch.object(MODULE, "erase_install_source_status", return_value={"ready": False, "reason": "boot-medium-not-found"}), \
                mock.patch.object(MODULE, "write_execution_progress"):
            with self.assertRaisesRegex(RuntimeError, "boot-medium-not-found"):
                MODULE.execute_erase_install(plan)

    def test_raises_when_the_target_cannot_hold_the_system_slots(self):
        plan = self._base_plan()
        small = {**self._disk(), "size": 20 * 1024**3}
        with mock.patch.object(MODULE, "inventory", return_value=[small]), \
                mock.patch.object(MODULE, "erase_install_source_status", return_value={
                    "ready": True, "device": "/dev/vda", "sizeBytes": 1024,
                }), \
                mock.patch.object(MODULE, "live_disk_partitions", return_value=self._LIVE), \
                mock.patch.object(MODULE, "write_execution_progress"):
            with self.assertRaisesRegex(RuntimeError, "too small"):
                MODULE.execute_erase_install(plan)


class EraseInstallSourceStatusTest(unittest.TestCase):
    """Regression: erase-install used to require a separately-staged
    "payload" file + manifest (payload.json / appmageos-release.raw)
    verified via sha256, even though the release image already IS the
    live boot medium (scripts/build-installer-media.sh: "there is no
    separate live image to build and no installed payload to embed into
    it"). erase_install_source_status() replaces that whole
    file/manifest system with the same live-source model
    execute_coexist_install() already uses via live_coexist_source()."""

    def test_ready_when_boot_disk_and_size_are_available(self):
        # sizeBytes comes from disk_used_bytes(), not the full declared
        # device capacity -- see DiskUsedBytesTest for that function's
        # own coverage.
        with mock.patch.object(MODULE, "live_boot_disk", return_value="/dev/sda"), \
                mock.patch.object(MODULE, "disk_used_bytes", return_value=7500000000):
            status = MODULE.erase_install_source_status()
        self.assertTrue(status["ready"])
        self.assertEqual(status["device"], "/dev/sda")
        self.assertEqual(status["sizeBytes"], 7500000000)

    def test_not_ready_when_no_boot_disk_found(self):
        with mock.patch.object(MODULE, "live_boot_disk", return_value=None):
            status = MODULE.erase_install_source_status()
        self.assertFalse(status["ready"])
        self.assertEqual(status["reason"], "boot-medium-not-found")

    def test_not_ready_when_size_cannot_be_determined(self):
        with mock.patch.object(MODULE, "live_boot_disk", return_value="/dev/sda"), \
                mock.patch.object(MODULE, "disk_used_bytes", side_effect=subprocess.CalledProcessError(1, "blockdev")):
            status = MODULE.erase_install_source_status()
        self.assertFalse(status["ready"])
        self.assertEqual(status["reason"], "boot-medium-size-unknown")


class DiskUsedBytesTest(unittest.TestCase):
    """Regression: erase-install used to dd the source disk's FULL
    declared capacity, not just the space its real partitions actually
    use -- confirmed live 2026-08-20 against a real dev VM boot disk
    (27.1GB declared, ~7.1GB of real content, ~4GB+ of deliberate
    /var-growth-testing headroom beyond that) that this made a real
    erase-install take ~10 minutes instead of a minute or two.
    disk_used_bytes() clips to the end of the last real partition
    instead."""

    def _sgdisk_output(self, sector_size=512, partition_lines=""):
        return f"""Disk /dev/sda: 56864808 sectors, 27.1 GiB
Sector size (logical/physical): {sector_size}/{sector_size} bytes
Partitions will be aligned on 2048-sector boundaries

Number  Start (sector)    End (sector)  Size       Code  Name
{partition_lines}"""

    def test_clips_to_end_of_last_partition_plus_margin(self):
        stdout = self._sgdisk_output(partition_lines=(
            "   1            2048         2099199   1024.0 MiB  EF00  esp\n"
            "   2         2099200        14682111   6.0 GiB     8304  root-x86-64\n"
            "   3        14682112        14921727   117.0 MiB   8310  var\n"
        ))
        with mock.patch.object(MODULE, "block_device_size", return_value=27 * 1024 ** 3), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed_text(0, stdout)):
            used = MODULE.disk_used_bytes("/dev/sda")
        expected = (14921727 + 1) * 512 + MODULE.DISK_USED_BYTES_TAIL_MARGIN
        self.assertEqual(used, expected)
        self.assertLess(used, 8 * 1024 ** 3, "should be far smaller than the disk's full 27GB declared capacity")

    def test_never_exceeds_the_full_device_size(self):
        # A pathological/rounding case shouldn't ever report more than
        # the disk actually has.
        stdout = self._sgdisk_output(partition_lines="   1            2048        99999999   47.7 GiB   8300  huge\n")
        with mock.patch.object(MODULE, "block_device_size", return_value=27 * 1024 ** 3), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed_text(0, stdout)):
            used = MODULE.disk_used_bytes("/dev/sda")
        self.assertEqual(used, 27 * 1024 ** 3)

    def test_falls_back_to_full_device_size_when_sgdisk_fails(self):
        with mock.patch.object(MODULE, "block_device_size", return_value=27 * 1024 ** 3), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "sgdisk")):
            used = MODULE.disk_used_bytes("/dev/sda")
        self.assertEqual(used, 27 * 1024 ** 3)

    def test_falls_back_to_full_device_size_when_sgdisk_is_not_installed(self):
        with mock.patch.object(MODULE, "block_device_size", return_value=27 * 1024 ** 3), \
                mock.patch.object(MODULE.subprocess, "run", side_effect=FileNotFoundError("sgdisk")):
            used = MODULE.disk_used_bytes("/dev/sda")
        self.assertEqual(used, 27 * 1024 ** 3)

    def test_falls_back_to_full_device_size_when_no_partitions_found(self):
        stdout = self._sgdisk_output(partition_lines="")
        with mock.patch.object(MODULE, "block_device_size", return_value=27 * 1024 ** 3), \
                mock.patch.object(MODULE.subprocess, "run", return_value=_completed_text(0, stdout)):
            used = MODULE.disk_used_bytes("/dev/sda")
        self.assertEqual(used, 27 * 1024 ** 3)


class InventoryLvmLuksBlockingTest(unittest.TestCase):
    """Regression: inventory() had no LVM or LUKS detection at all -- a
    disk with an LVM physical volume or a LUKS-encrypted partition would
    report eligible=True and let a coexist/erase plan attempt an
    unverified, never-tested shrink/partition path against it. Per an
    explicit product decision, what isn't tested by us gets blocked."""

    def _lsblk(self, children):
        return {
            "blockdevices": [
                {
                    "type": "disk",
                    "path": "/dev/vdb",
                    "size": 100 * 1024 ** 3,
                    "children": children,
                }
            ]
        }

    def _run(self, children):
        with mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "command_json", return_value=self._lsblk(children)):
            return MODULE.inventory()[0]

    def test_lvm_physical_volume_can_be_erased_with_a_warning(self):
        disk = self._run([{"type": "part", "path": "/dev/vdb1", "fstype": "LVM2_member", "size": 1024}])
        self.assertNotIn("lvm-not-supported", disk["ineligibleReasons"])
        self.assertIn("lvm", disk["eraseWarnings"])

    def test_lvm_parttype_guid_alone_is_an_lvm_warning(self):
        disk = self._run([{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._LVM_PARTTYPE, "size": 1024}])
        self.assertIn("lvm", disk["eraseWarnings"])

    def test_luks_partition_can_be_erased_with_a_warning(self):
        disk = self._run([{"type": "part", "path": "/dev/vdb1", "fstype": "crypto_LUKS", "size": 1024}])
        self.assertNotIn("luks-not-supported", disk["ineligibleReasons"])
        self.assertIn("luks", disk["eraseWarnings"])

    def test_a_mounted_file_system_inside_an_opened_container_keeps_the_disk_out(self):
        disk = self._run([{"type": "part", "path": "/dev/vdb1", "fstype": "crypto_LUKS", "size": 1024,
                           "children": [{"type": "crypt", "name": "luks-1", "path": "/dev/mapper/luks-1", "mountpoints": ["/mnt/x"]}]}])
        self.assertIn("contains-mounted-filesystem", disk["ineligibleReasons"])

    def test_erase_closes_mappings_deepest_first_and_a_stuck_one_is_disk_busy(self):
        children = [{"type": "part", "name": "vdb1", "children": [
            {"type": "crypt", "name": "luks-1", "children": [{"type": "lvm", "name": "vg-root"}]}]}]
        calls = []
        with mock.patch.object(MODULE.subprocess, "run", side_effect=lambda args, **kw: calls.append(args) or mock.Mock(returncode=0, stderr="")):
            MODULE.release_block_holders(children)
        self.assertEqual([c[-1] for c in calls], ["vg-root", "luks-1"])
        with mock.patch.object(MODULE.subprocess, "run", return_value=mock.Mock(returncode=1, stderr="busy")):
            with self.assertRaises(MODULE.InstallerError) as busy:
                MODULE.release_block_holders(children)
        self.assertEqual(busy.exception.code, "DISK_BUSY")

    def test_the_size_reason_names_the_real_minimum(self):
        source = (pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage-installerd.py").read_text()
        self.assertNotIn("smaller-than-16-gib", source)
        self.assertEqual(MODULE.MIN_TARGET_BYTES, 40 * 1000 ** 3)

    def test_plain_ext4_disk_is_not_blocked_by_lvm_or_luks_reasons(self):
        disk = self._run([{"type": "part", "path": "/dev/vdb1", "fstype": "ext4", "size": 1024}])
        self.assertNotIn("lvm-not-supported", disk["ineligibleReasons"])
        self.assertNotIn("luks-not-supported", disk["ineligibleReasons"])


class FirstbootDisablesGreetdInitialSessionTest(unittest.TestCase):
    """Regression, confirmed live 2026-08-21: a fresh disk install (erase
    or coexist) never edited the newly-created system's own
    /etc/greetd/config.toml -- it's a byte-for-byte clone (erase) or
    seeded verbatim at first boot (coexist) from the live image's own
    config, which always carries [initial_session] auto-logging into
    "appmage". Login as the real newly-created account authenticated
    correctly, but the seated session was still "appmage" -- the real
    greeter never even ran, because initial_session wins on every boot.
    appmage-firstboot (which already runs exactly once, on the genuinely
    first real boot of any freshly disk-installed system, after /etc is
    guaranteed populated either way) is the one place that can fix this
    for both install paths at once. This extracts and runs the actual
    embedded python block from the real, committed script against a
    real temp file, rather than just pattern-matching source text."""

    SCRIPT = pathlib.Path(MODULE.__file__).parent / "appmage-firstboot"

    def _firstboot(self):
        import importlib.machinery
        loader = importlib.machinery.SourceFileLoader("appmage_firstboot_greetd", str(self.SCRIPT))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module

    def test_script_removes_initial_session_before_provisioning(self):
        # A review (2026-12-13): the live autologin is dropped before any
        # provisioning step, so a failed first boot never ends in the live session.
        text = self.SCRIPT.read_text()
        main = text[text.index("def main("):]
        self.assertLess(main.index("remove_initial_session()"), main.index("provision(provision_dir)"))
        self.assertIn('"loginctl", "disable-linger", "appmage"', text)

    def test_removes_initial_session_but_keeps_default_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = pathlib.Path(tmp) / "config.toml"
            config.write_text(
                "[terminal]\nvt = 7\nswitch = true\n\n"
                "[initial_session]\ncommand = \"/usr/local/bin/appmage-live-session\"\nuser = \"appmage\"\n\n"
                "[default_session]\ncommand = \"/usr/lib/appmage/start-login-shell\"\nuser = \"greeter\"\n"
            )
            self._firstboot().remove_initial_session(config)
            result = config.read_text()
        self.assertNotIn("initial_session", result)
        self.assertNotIn("appmage-live-session", result)
        self.assertIn("[default_session]", result)
        self.assertIn("start-login-shell", result)

    def test_is_a_no_op_when_the_config_file_does_not_exist(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = pathlib.Path(tmp) / "does-not-exist.toml"
            self._firstboot().remove_initial_session(missing)
            self.assertFalse(missing.exists())


def _completed_text(returncode, stdout):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr="")


if __name__ == "__main__":
    unittest.main()
