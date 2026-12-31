"""Windows is made smaller only when it was shut down fully. A hibernated Windows (Fast Startup leaves one
too) and a disk marked for a check are refused before the first write, although `ntfsresize --check` passes both."""
import hashlib
import json
import pathlib
import shutil
import struct
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer
from tests.test_installer_gpt_backup import SOURCE, coexist_disk

MODULE = load_installer("appmage_installerd_windows_shutdown")
GIB = 1024 ** 3
TOOLS = ("mkntfs", "ntfscp", "ntfscat", "ntfsinfo", "ntfsresize", "ntfs-3g.probe")


def mark_for_check(image):
    """Sets "needs a check" in the $Volume record of an NTFS image, in the table and in its copy."""
    with open(image, "r+b") as disk:
        boot = disk.read(512)
        cluster = boot[13] * 512
        for table in struct.unpack_from("<QQ", boot, 48):
            place = table * cluster + 3 * 1024
            disk.seek(place)
            record = bytearray(disk.read(1024))
            at = struct.unpack_from("<H", record, 20)[0]
            while struct.unpack_from("<I", record, at)[0] != 0x70:
                at += struct.unpack_from("<I", record, at + 4)[0]
            flags = at + struct.unpack_from("<H", record, at + 20)[0] + 10
            struct.pack_into("<H", record, flags, struct.unpack_from("<H", record, flags)[0] | 1)
            disk.seek(place)
            disk.write(record)


@unittest.skipUnless(all(shutil.which(tool) for tool in TOOLS), "needs the NTFS tools of the image")
class RealNtfsImageTest(unittest.TestCase):
    TARGET = 60_000_000

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.image = self.folder / "windows.img"
        with open(self.image, "wb") as disk:
            disk.truncate(200_000_000)
        self.tool("mkntfs", "-F", "-Q", "-q", self.image)
        self.content = bytes(range(256)) * 8000
        self.put("file.bin", self.content)

    def tool(self, *command):
        return subprocess.run([str(part) for part in command], capture_output=True, check=True).stdout

    def put(self, name, content):
        source = self.folder / "source"
        source.write_bytes(content)
        self.tool("ntfscp", "-q", self.image, source, name)

    def digest(self):
        return hashlib.sha256(self.image.read_bytes()).hexdigest()

    def refused(self, call):
        before = self.digest()
        with self.assertRaises(MODULE.InstallerError) as caught:
            call(str(self.image))
        self.assertEqual(self.digest(), before, "a refusal must not change a byte")
        return caught.exception.code

    def test_a_windows_that_was_shut_down_is_made_smaller_and_keeps_its_files(self):
        # Windows leaves an empty hiberfil.sys behind after a full shutdown.
        self.put("hiberfil.sys", bytes(8192))
        MODULE.other_systems.shrink_ntfs(str(self.image), self.TARGET)
        with open(self.image, "r+b") as disk:
            disk.truncate(self.TARGET)
        self.assertEqual(self.tool("ntfscat", "-f", self.image, "file.bin"), self.content)

    def test_a_hibernated_windows_is_refused(self):
        self.put("hiberfil.sys", b"hibr" + bytes(8188))
        for call in (MODULE.other_systems.refuse_unsafe_windows, lambda device: MODULE.other_systems.shrink_ntfs(device, self.TARGET)):
            self.assertEqual(self.refused(call), "WINDOWS_HIBERNATED")

    def test_a_disk_marked_for_a_check_is_refused(self):
        mark_for_check(self.image)
        for call in (MODULE.other_systems.refuse_unsafe_windows, lambda device: MODULE.other_systems.shrink_ntfs(device, self.TARGET)):
            self.assertEqual(self.refused(call), "WINDOWS_NEEDS_REPAIR")

    def test_a_size_smaller_than_the_files_is_refused(self):
        self.assertEqual(self.refused(lambda device: MODULE.other_systems.shrink_ntfs(device, 1_000_000)), "SHRINK_TOO_FAR")


class RefusalBeforeAnyWriteTest(unittest.TestCase):
    """With the commands replaced, so it also runs where the NTFS tools are missing."""

    def commands(self, answers):
        calls = []

        def run(args, **_kwargs):
            calls.append(list(args))
            answer = answers.get(args[0], 0)
            if isinstance(answer, Exception):
                raise answer
            return subprocess.CompletedProcess(args, answer, "", "")
        return calls, mock.patch.object(MODULE.subprocess, "run", side_effect=run)

    def test_nothing_is_forced_and_a_check_that_can_not_run_refuses(self):
        calls, patched = self.commands({})
        with patched:
            MODULE.other_systems.shrink_ntfs("/dev/vdb3", 20 * GIB)
        self.assertEqual([call[0] for call in calls], ["ntfs-3g.probe", "ntfsinfo", "ntfsresize", "ntfsresize", "ntfsresize"])
        self.assertFalse([call for call in calls if {"--force", "-f", "-ff"} & set(call)])
        _calls, patched = self.commands({"ntfs-3g.probe": FileNotFoundError("ntfs-3g.probe")})
        with patched, self.assertRaises(MODULE.InstallerError) as caught:
            MODULE.other_systems.shrink_ntfs("/dev/vdb3", 20 * GIB)
        self.assertEqual(caught.exception.code, "OTHER_SYSTEM_NOT_CHECKED")

    def test_the_install_stops_before_the_partition_table_is_touched(self):
        plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": {"partition": "/dev/vdb1"}, "profile": {"username": "alex"},
                "changes": [{"action": "relocate-backup-gpt"},
                            {"action": "shrink", "partition": "/dev/vdb3", "fstype": "ntfs", "toBytes": 20 * GIB},
                            {"action": "create", "type": "root", "sizeBytes": 100}, {"action": "create", "type": "root-b", "sizeBytes": GIB},
                            {"action": "create", "type": "var", "sizeBytes": 20 * GIB}, {"action": "create", "type": "xbootldr", "sizeBytes": GIB}]}
        disk = coexist_disk("misplaced")
        disk["children"].append({"type": "part", "path": "/dev/vdb3", "fstype": "ntfs", "size": 60 * GIB})
        calls, patched = self.commands({"ntfs-3g.probe": 14})
        with patched, mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "gpt_backup_state", return_value="ok"), \
                mock.patch.object(MODULE, "live_coexist_source", return_value={**SOURCE, "rootBytes": 50}), \
                mock.patch.object(MODULE, "write_execution_progress"), mock.patch.object(MODULE, "clear_execution_progress"), \
                self.assertRaises(MODULE.InstallerError) as caught:
            MODULE.execute_coexist_install(plan, "pw")
        self.assertEqual(caught.exception.code, "WINDOWS_HIBERNATED")
        self.assertFalse([call for call in calls if call[0] in ("sgdisk", "ntfsresize", "dd")], calls)

    def test_the_plan_already_refuses(self):
        class Refused(Exception):
            def __init__(self, message, name=""):
                super().__init__(message)
        disk = coexist_disk("ok")
        disk["children"].append({"type": "part", "path": "/dev/vdb3", "fstype": "ntfs", "size": 60 * GIB})
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.plans = {}
        strategy = json.dumps({"useFreeSpaceBytes": 42 * GIB, "shrink": {"partition": "/dev/vdb3", "toBytes": 30 * GIB}})
        for answers, code in (({"ntfs-3g.probe": 14}, "WINDOWS_HIBERNATED"), ({"ntfsinfo": 1}, "WINDOWS_NEEDS_REPAIR")):
            _calls, patched = self.commands(answers)
            with patched, mock.patch.object(MODULE.dbus.exceptions, "DBusException", Refused, create=True), \
                    mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                    mock.patch.object(MODULE, "source_disks", return_value=set()), \
                    mock.patch.object(MODULE, "live_coexist_source", return_value=SOURCE), \
                    mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                    mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")), \
                    self.assertRaises(Refused) as caught:
                service.CreateCoexistPlan("S", strategy, "{}")
            self.assertTrue(str(caught.exception).startswith(f"{code}: "), caught.exception)
        self.assertEqual(service.plans, {})

    def test_the_card_and_the_plan_refuse_for_the_same_reason(self):
        """CheckAlongside answers the code that CreateCoexistPlan refuses with, whatever the reason."""
        class Refused(Exception):
            def __init__(self, message, name=""):
                super().__init__(message)
        ok = coexist_disk("ok")
        ok["children"].append({"type": "part", "path": "/dev/vdb3", "fstype": "ntfs", "size": 60 * GIB})
        no_efi = {**ok, "children": [child for child in ok["children"] if child["path"] == "/dev/vdb3"]}
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.plans = {}
        strategy = json.dumps({"useFreeSpaceBytes": 42 * GIB, "shrink": {"partition": "/dev/vdb3", "toBytes": 30 * GIB}})
        cases = [(ok, set(), {"ntfs-3g.probe": 14}, "WINDOWS_HIBERNATED"), (ok, set(), {"ntfsinfo": 1}, "WINDOWS_NEEDS_REPAIR"),
                 (ok, {"/dev/vdb"}, {}, "INSTALLER_RUNNING_FROM_TARGET"), (no_efi, set(), {}, "NO_EFI_PARTITION"),
                 ({**ok, "gptBackup": "beyond-end"}, set(), {}, "PARTITION_TABLE_DAMAGED")]
        for disk, running, answers, code in cases:
            _calls, patched = self.commands(answers)
            with self.subTest(code), patched, mock.patch.object(MODULE.dbus.exceptions, "DBusException", Refused, create=True), \
                    mock.patch.object(MODULE, "inventory", return_value=[disk]), \
                    mock.patch.object(MODULE, "source_disks", return_value=running), \
                    mock.patch.object(MODULE, "live_coexist_source", return_value=SOURCE), \
                    mock.patch.object(MODULE.InstallerService, "require_available", return_value="live"), \
                    mock.patch.object(MODULE, "validated_profile", return_value=({"username": "alex"}, "pw")):
                self.assertEqual(MODULE.alongside_answer("S"), {"refused": code})
                with self.assertRaises(Refused) as caught:
                    service.CreateCoexistPlan("S", strategy, "{}")
                self.assertTrue(str(caught.exception).startswith(f"{code}: "), caught.exception)


if __name__ == "__main__":
    unittest.main()
