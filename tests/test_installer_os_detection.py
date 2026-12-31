import importlib.util
import pathlib
import subprocess
import unittest
from unittest import mock


from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd")


def _completed(returncode=0):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=b"", stderr=b"")


class DetectPartitionOsTest(unittest.TestCase):
    def test_esp_partition_is_never_reported_as_an_os(self):
        child = {"fstype": "vfat", "parttype": MODULE._ESP_PARTTYPE, "path": "/dev/vda1"}
        self.assertIsNone(MODULE.detect_partition_os(child))

    def test_windows_msr_and_winre_partitions_are_not_the_os_partition(self):
        for parttype in (MODULE._MSR_PARTTYPE, MODULE._WINRE_PARTTYPE):
            child = {"fstype": None, "parttype": parttype, "path": "/dev/vdb2"}
            self.assertIsNone(MODULE.detect_partition_os(child))

    def test_ntfs_partition_delegates_to_windows_detection(self):
        child = {"fstype": "ntfs", "parttype": "0700", "path": "/dev/vdb3"}
        with mock.patch.object(MODULE, "detect_windows_os", return_value={"name": "Windows"}) as detect:
            result = MODULE.detect_partition_os(child)
        detect.assert_called_once_with("/dev/vdb3")
        self.assertEqual(result, {"name": "Windows"})

    def test_linux_filesystems_delegate_to_linux_detection(self):
        for fstype in ("ext4", "ext3", "ext2", "btrfs", "xfs", "f2fs"):
            child = {"fstype": fstype, "parttype": "8300", "path": "/dev/vda2"}
            with mock.patch.object(MODULE, "detect_linux_os", return_value={"name": "Linux"}) as detect:
                result = MODULE.detect_partition_os(child)
            detect.assert_called_once_with("/dev/vda2", fstype)
            self.assertEqual(result, {"name": "Linux"})

    def test_looking_never_replays_a_journal(self):
        """"ro" alone writes to a file system that wasn't closed cleanly."""
        for fstype, option in (("ext4", "noload"), ("ext3", "noload"), ("xfs", "norecovery"), ("btrfs", "rescue=nologreplay")):
            with mock.patch.object(MODULE.subprocess, "run", return_value=mock.Mock(returncode=1)) as run:
                MODULE.detect_partition_os({"fstype": fstype, "parttype": "8300", "path": "/dev/vda2"})
            self.assertIn(option, run.call_args_list[0].args[0][2].split(","), fstype)

    def test_a_file_system_without_known_options_is_not_mounted(self):
        with mock.patch.object(MODULE.subprocess, "run") as run:
            self.assertIsNone(MODULE.detect_linux_os("/dev/vda2", "bcachefs"))
        run.assert_not_called()

    def test_unrecognized_filesystem_is_not_identified(self):
        child = {"fstype": "swap", "parttype": "8200", "path": "/dev/vda4"}
        self.assertIsNone(MODULE.detect_partition_os(child))


class DetectWindowsOsTest(unittest.TestCase):
    def test_successful_mount_with_system32_present_reports_high_confidence(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)) as run, \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-x"), \
                mock.patch.object(MODULE.pathlib.Path, "is_dir", return_value=True), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_windows_os("/dev/vdb3")

        self.assertEqual(result, {"name": "Windows", "kind": "windows", "confidence": "high"})
        mount_call = run.call_args_list[0]
        self.assertEqual(mount_call.args[0][0], "ntfs-3g")
        self.assertIn("ro", mount_call.args[0])
        umount_call = run.call_args_list[-1]
        self.assertEqual(umount_call.args[0][0], "umount")

    def test_mount_failure_returns_none_without_raising(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(1)), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-x"), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_windows_os("/dev/vdb3")
        self.assertIsNone(result)

    def test_mounted_but_no_system32_returns_none(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-x"), \
                mock.patch.object(MODULE.pathlib.Path, "is_dir", return_value=False), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_windows_os("/dev/vdb3")
        self.assertIsNone(result)

    def test_unexpected_exception_is_swallowed_and_still_unmounts(self):
        with mock.patch.object(MODULE.subprocess, "run", side_effect=[OSError("boom"), _completed(0)]) as run, \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-x"), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_windows_os("/dev/vdb3")
        self.assertIsNone(result)
        # finally-block unmount still runs even though mount raised.
        self.assertEqual(run.call_args_list[-1].args[0][0], "umount")


class DetectLinuxOsTest(unittest.TestCase):
    def test_os_release_pretty_name_is_reported_high_confidence(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(0)), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-y"), \
                mock.patch.object(MODULE.pathlib.Path, "is_file", return_value=True), \
                mock.patch.object(
                    MODULE.pathlib.Path, "read_text",
                    return_value='PRETTY_NAME="Ubuntu 22.04 LTS"\nNAME="Ubuntu"\n',
                ), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_linux_os("/dev/vda2", "ext4")
        self.assertEqual(result, {"name": "Ubuntu 22.04 LTS", "kind": "linux", "confidence": "high"})

    def test_mount_failure_returns_none(self):
        with mock.patch.object(MODULE.subprocess, "run", return_value=_completed(32)), \
                mock.patch.object(MODULE.tempfile, "mkdtemp", return_value="/tmp/appmage-osdetect-y"), \
                mock.patch.object(MODULE.os, "rmdir"):
            result = MODULE.detect_linux_os("/dev/vda2", "ext4")
        self.assertIsNone(result)


class DetectOperatingSystemsTest(unittest.TestCase):
    def test_only_partitions_are_considered_and_non_matches_are_skipped(self):
        children = [
            {"type": "disk", "fstype": "ntfs", "path": "/dev/vdb"},
            {"type": "part", "fstype": "vfat", "parttype": MODULE._ESP_PARTTYPE, "path": "/dev/vdb1"},
            {"type": "part", "fstype": "ntfs", "parttype": "0700", "path": "/dev/vdb3"},
        ]
        with mock.patch.object(MODULE, "detect_windows_os", return_value={"name": "Windows", "kind": "windows", "confidence": "high"}):
            result = MODULE.detect_operating_systems(children)
        self.assertEqual(result, [{"name": "Windows", "kind": "windows", "confidence": "high", "partition": "/dev/vdb3"}])

    def test_empty_or_none_children_produce_no_results(self):
        self.assertEqual(MODULE.detect_operating_systems([]), [])
        self.assertEqual(MODULE.detect_operating_systems(None), [])


class EstimateFreeBytesTest(unittest.TestCase):
    def test_subtracts_partition_sizes_from_disk_size(self):
        item = {"size": 1000}
        children = [
            {"type": "part", "size": 300},
            {"type": "part", "size": 200},
            {"type": "disk", "size": 999},  # not a partition, must be ignored
        ]
        self.assertEqual(MODULE.estimate_free_bytes(item, children), 500)

    def test_never_returns_negative(self):
        item = {"size": 100}
        children = [{"type": "part", "size": 500}]
        self.assertEqual(MODULE.estimate_free_bytes(item, children), 0)

    def test_missing_or_none_values_default_to_zero(self):
        self.assertEqual(MODULE.estimate_free_bytes({}, None), 0)


class FindExistingAppMageOsPartitionsTest(unittest.TestCase):
    """Reinstall-plan detection: only match a disk that
    genuinely has our own root-x86-64/var/xbootldr partition-name
    triple, never a partial/foreign lookalike."""

    def test_finds_the_full_triple_by_gpt_partition_name(self):
        children = [
            {"type": "part", "partlabel": "EFI system partition", "path": "/dev/vda1"},
            {"type": "part", "partlabel": "root-x86-64", "path": "/dev/vda5"},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            {"type": "part", "partlabel": "xbootldr", "path": "/dev/vda7"},
        ]
        result = MODULE.find_existing_appmageos_partitions(children)
        self.assertEqual(result, {"root-x86-64": "/dev/vda5", "var": "/dev/vda6", "xbootldr": "/dev/vda7"})

    def test_returns_none_if_any_of_the_three_is_missing(self):
        children = [
            {"type": "part", "partlabel": "root-x86-64", "path": "/dev/vda5"},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            # xbootldr missing -- a partial match must not count as "already here"
        ]
        self.assertIsNone(MODULE.find_existing_appmageos_partitions(children))

    def test_non_partition_children_and_unrelated_labels_are_ignored(self):
        children = [
            {"type": "disk", "partlabel": "root-x86-64"},  # not type=part, must not count
            {"type": "part", "partlabel": "ubuntu-root", "path": "/dev/vda2"},
        ]
        self.assertIsNone(MODULE.find_existing_appmageos_partitions(children))

    def test_empty_or_none_children_returns_none(self):
        self.assertIsNone(MODULE.find_existing_appmageos_partitions([]))
        self.assertIsNone(MODULE.find_existing_appmageos_partitions(None))

    def test_matches_the_new_version_carrying_root_label_too(self):
        # A coexist install made after the empty root-B change
        # labels root "AppMageOS_<version>", not the old literal
        # "root-x86-64" -- both must be recognized as "AppMageOS already
        # here" so reinstall detection doesn't regress for either an old
        # or a freshly-made install.
        children = [
            {"type": "part", "partlabel": "AppMageOS_0.2.0", "path": "/dev/vda5"},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            {"type": "part", "partlabel": "xbootldr", "path": "/dev/vda7"},
        ]
        result = MODULE.find_existing_appmageos_partitions(children)
        self.assertEqual(result, {"root-x86-64": "/dev/vda5", "var": "/dev/vda6", "xbootldr": "/dev/vda7"})

    def test_reports_root_b_when_present_and_of_the_right_type(self):
        children = [
            {"type": "part", "partlabel": "AppMageOS_0.2.0", "path": "/dev/vda5", "parttype": MODULE._ROOT_PARTTYPE},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            {"type": "part", "partlabel": "xbootldr", "path": "/dev/vda7"},
            {"type": "part", "partlabel": "_empty", "path": "/dev/vda8", "parttype": MODULE._ROOT_PARTTYPE},
        ]
        result = MODULE.find_existing_appmageos_partitions(children)
        self.assertEqual(result["root-b"], "/dev/vda8")

    def test_root_b_not_required_on_an_older_pre_a_b_install(self):
        # An install made before that change correctly has no root-b yet
        # -- that must not make an otherwise-valid triple look "foreign".
        children = [
            {"type": "part", "partlabel": "root-x86-64", "path": "/dev/vda5"},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            {"type": "part", "partlabel": "xbootldr", "path": "/dev/vda7"},
        ]
        result = MODULE.find_existing_appmageos_partitions(children)
        self.assertIsNotNone(result)
        self.assertNotIn("root-b", result)

    def test_an_unrelated_empty_labeled_partition_of_the_wrong_type_is_not_root_b(self):
        # A stray partition someone else happens to label "_empty" for
        # unrelated reasons must not be misattributed as our own root-B.
        children = [
            {"type": "part", "partlabel": "root-x86-64", "path": "/dev/vda5"},
            {"type": "part", "partlabel": "var", "path": "/dev/vda6"},
            {"type": "part", "partlabel": "xbootldr", "path": "/dev/vda7"},
            {"type": "part", "partlabel": "_empty", "path": "/dev/vda8", "parttype": MODULE._VAR_PARTTYPE},
        ]
        result = MODULE.find_existing_appmageos_partitions(children)
        self.assertNotIn("root-b", result)


class CurrentAppmageosRootLabelTest(unittest.TestCase):
    def test_uses_image_version_when_set(self):
        with mock.patch.object(MODULE.platform, "freedesktop_os_release", return_value={"IMAGE_VERSION": "0.2.0"}):
            self.assertEqual(MODULE.current_appmageos_root_label(), "AppMageOS_0.2.0")

    def test_falls_back_to_the_literal_legacy_name_when_version_is_unset(self):
        with mock.patch.object(MODULE.platform, "freedesktop_os_release", return_value={}):
            self.assertEqual(MODULE.current_appmageos_root_label(), "root-x86-64")


class RemoveAppMageOsBootEntriesRegexTest(unittest.TestCase):
    """Regression test for the real bug found live 2026-09-06: the
    original regex required end-of-line immediately after the label,
    but real `efibootmgr` output always appends the device path on the
    SAME line after a tab -- so the old pattern never matched anything,
    silently leaving duplicate "AppMageOS" NVRAM entries behind on every
    reinstall. This tests the regex directly against real captured
    efibootmgr output shapes rather than mocking subprocess, since the
    line-format assumption is exactly what broke."""

    PATTERN = MODULE._APPMAGEOS_BOOT_ENTRY_PATTERN

    def test_matches_real_efibootmgr_line_with_device_path_appended(self):
        line = "Boot0002* AppMageOS\tPciRoot(0x1)/Pci(0x1,0x2)/Pci(0x0,0x0)/NVMe(0x1,...)"
        match = MODULE.re.match(self.PATTERN, line)
        self.assertIsNotNone(match)
        self.assertEqual(match.group(1), "0002")

    def test_matches_a_second_duplicate_entry_with_a_different_boot_number(self):
        line = "Boot0003* AppMageOS\tPciRoot(0x1)/Pci(0x1,0x2)/Pci(0x0,0x0)/NVMe(0x1,...)"
        match = MODULE.re.match(self.PATTERN, line)
        self.assertEqual(match.group(1), "0003")

    def test_does_not_match_windows_boot_manager(self):
        line = "Boot0001* Windows Boot Manager\tHD(1,GPT,...)/File(...)"
        self.assertIsNone(MODULE.re.match(self.PATTERN, line))

    def test_does_not_match_a_label_that_merely_starts_with_appmageos(self):
        # Guards against a future accidental label like "AppMageOSBeta"
        # being treated as one of our own entries.
        line = "Boot0004* AppMageOSBeta\tHD(1,GPT,...)/File(...)"
        self.assertIsNone(MODULE.re.match(self.PATTERN, line))


if __name__ == "__main__":
    unittest.main()
