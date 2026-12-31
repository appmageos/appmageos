"""Choosing partitions yourself, the installer daemon's part: which drives are refused, what the page is
told, and that an installation only ever writes to partitions it made, also when it stops halfway."""
import contextlib
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from installer_test_support import load_installer  # noqa: E402

MODULE = load_installer("appmage_installer_manual")
manual = MODULE.manual_partitions
MIB, GIB = 1024**2, 1024**3
PROFILE = {"fullName": "Test Person", "username": "test", "computerName": "test-pc", "language": "en_US.UTF-8",
           "keyboard": "us", "timezone": "Europe/Paris", "password": "x" * 10}


def drive(children=(), reasons=(), path="/dev/vda"):
    return {"path": path, "stableId": "S", "size": 100 * GIB, "model": "disk", "serial": "S", "ineligibleReasons": list(reasons),
            "children": list(children), "detectedOperatingSystems": []}


class DriveRefusalTest(unittest.TestCase):
    def refusal(self, *children, reasons=()):
        with mock.patch.object(MODULE, "source_disks", lambda: set()):
            return MODULE.manual_drive_refusal(drive(children, reasons))

    def test_a_drive_in_use_is_refused_with_its_reason(self):
        part = {"type": "part", "path": "/dev/vda1"}
        self.assertEqual(self.refusal({**part, "mountpoints": ["/mnt"]}), "DRIVE_MOUNTED")
        self.assertEqual(self.refusal({**part, "fstype": "swap", "mountpoints": ["[SWAP]"]}), "DRIVE_SWAP_IN_USE")
        self.assertEqual(self.refusal({**part, "fstype": "linux_raid_member"}), "DRIVE_IN_RAID")
        self.assertEqual(self.refusal({**part, "children": [{"type": "raid1", "path": "/dev/md0"}]}), "DRIVE_IN_RAID")
        self.assertEqual(self.refusal({**part, "fstype": "crypto_LUKS", "children": [{"type": "crypt", "path": "/dev/mapper/x"}]}), "DRIVE_VOLUME_OPEN")
        self.assertEqual(self.refusal({**part, "children": [{"type": "crypt", "mountpoints": ["/x"]}]}), "DRIVE_MOUNTED")
        self.assertEqual(self.refusal(part, reasons=["read-only"]), "DRIVE_READ_ONLY")
        self.assertEqual(self.refusal(part, reasons=["running-system-source", "contains-mounted-filesystem"]), "INSTALLER_RUNNING_FROM_TARGET")

    def test_a_closed_drive_is_not_refused(self):
        self.assertIsNone(self.refusal({"type": "part", "fstype": "crypto_LUKS", "mountpoints": [None]}, {"type": "part", "fstype": "swap"}, reasons=["contains-mounted-filesystem"][:0]))

    def test_the_stick_appmageos_runs_from(self):
        with mock.patch.object(MODULE, "source_disks", lambda: {"/dev/vda"}):
            self.assertEqual(MODULE.manual_drive_refusal(drive()), "INSTALLER_RUNNING_FROM_TARGET")


class PlannedPartitionTest(unittest.TestCase):
    UUID = "aaaaaaaa-0000-4000-8000-000000000001"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.sys = pathlib.Path(directory.name)
        self.entries = ()
        for target, name, value in ((MODULE, "SYS_BLOCK", self.sys),
                                    (manual, "read_table", lambda _path, _sector: mock.Mock(entries=self.entries))):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def shown(self, number, start, size):
        node = self.sys / f"vda{number}"
        node.mkdir(exist_ok=True)
        (node / "start").write_text(f"{start}\n")
        (node / "size").write_text(f"{size}\n")

    def refused(self, part, sector=512):
        with self.assertRaises(MODULE.InstallerError) as caught:
            MODULE.planned_partition("/dev/vda", part, sector)
        self.assertEqual(caught.exception.code, "TARGET_CHANGED")

    def test_a_partition_that_is_not_the_planned_one_is_never_written(self):
        part = {"number": 4, "first": 2048, "sizeBytes": 10 * MIB, "uuid": self.UUID.upper()}
        self.entries = (manual.Entry(4, 2048, 22527, manual.VAR, self.UUID),)
        self.refused(part)
        self.shown(4, 2048, 20480)
        self.assertEqual(MODULE.planned_partition("/dev/vda", part, 512), "/dev/vda4")
        for start, size in ((4096, 20480), (2048, 22528)):
            self.shown(4, start, size)
            self.refused(part)

    def test_another_drive_with_the_same_layout_under_the_same_name_is_never_written(self):
        self.shown(4, 2048, 20480)
        self.entries = (manual.Entry(4, 2048, 22527, manual.VAR, "bbbbbbbb-0000-4000-8000-000000000001"),)
        self.refused({"number": 4, "first": 2048, "sizeBytes": 10 * MIB, "uuid": self.UUID})

    def test_sizes_on_a_drive_with_4096_byte_sectors(self):
        self.shown(1, 2048, 2048)   # sysfs always counts 512 bytes
        self.entries = (manual.Entry(1, 256, 511, manual.VAR, self.UUID),)
        self.assertEqual(MODULE.planned_partition("/dev/vda", {"number": 1, "first": 256, "sizeBytes": MIB, "uuid": self.UUID}, 4096), "/dev/vda1")


class KernelViewTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.disk = pathlib.Path(directory.name) / "vda"
        (self.disk / "queue").mkdir(parents=True)
        patch = mock.patch.object(MODULE, "SYS_BLOCK", pathlib.Path(directory.name))
        patch.start()
        self.addCleanup(patch.stop)

    def test_a_sector_size_that_is_not_known_is_never_guessed(self):
        for text in (None, "", "0", "abc", "1000"):
            if text is not None:
                (self.disk / "queue" / "logical_block_size").write_text(text)
            with self.assertRaises(MODULE.InstallerError, msg=repr(text)) as refused:
                MODULE.logical_sector("/dev/vda")
            self.assertEqual(refused.exception.code, "TARGET_NOT_ELIGIBLE")
        (self.disk / "queue" / "logical_block_size").write_text("4096\n")
        self.assertEqual(MODULE.logical_sector("/dev/vda"), 4096)

    def test_only_a_partition_that_contradicts_the_table_refuses(self):
        table = mock.Mock(sector=4096, entries=(manual.Entry(1, 256, 511, manual.ESP, "u"), manual.Entry(2, 512, 767, manual.VAR, "v")))
        MODULE.refuse_other_kernel_view("/dev/vda", table)   # shows none, as after an interrupted write
        node = self.disk / "vda1"
        node.mkdir()

        def show(number, start, size):
            for name, value in (("partition", number), ("start", start), ("size", size)):
                (node / name).write_text(str(value))

        show(1, 2048, 2048)
        MODULE.refuse_other_kernel_view("/dev/vda", table)
        for wrong in ((1, 256, 256), (1, 2048, 4096), (3, 2048, 2048)):
            show(*wrong)
            with self.assertRaises(MODULE.InstallerError, msg=str(wrong)) as refused:
                MODULE.refuse_other_kernel_view("/dev/vda", table)
            self.assertEqual(refused.exception.code, "TARGET_CHANGED")


@unittest.skipUnless(shutil.which("sgdisk") and shutil.which("mkfs.vfat"), "needs sgdisk and mkfs.vfat")
class InstallTest(unittest.TestCase):
    """The whole run on an image: the table is really written, and the "kernel" is a folder of partition
    nodes made from the table on the image. Programs are recorded, not run."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.image = str(self.root / "vda")
        with open(self.image, "wb") as handle:
            handle.truncate(100 * GIB)
        subprocess.run(["sgdisk", "-o", "-n1:1M:+100M", f"-t1:{manual.ESP}", "-n2:101M:+64M", f"-t2:{manual.WINDOWS_DATA}",
                        "-n3:165M:+50G", "-n4:0:+200M", self.image], check=True, capture_output=True)
        subprocess.run(["mkfs.vfat", "--offset", "2048", "-F32", self.image, str(100 * 1024)], check=True, capture_output=True)
        with open(self.image, "r+b") as handle:
            handle.seek(101 * MIB)
            handle.write(b"windows" * 1000)
        self.sys = self.root / "sys"
        self.writes, self.steps = [], []
        self.stop_at = None
        for name, value in {
            "SYS_BLOCK": self.sys, "inventory": lambda: [drive(path=self.image)], "source_disks": lambda: set(),
            "partition_device_path": lambda disk, number: f"{disk}{number}",
            "reread_partition_table": self.kernel, "live_coexist_source": lambda: {
                "rootPartition": "/dev/live2", "rootBytes": 3 * GIB, "rootFstype": "erofs", "espPartition": "/dev/live1",
                "verity": {"verityPartition": "/dev/live3", "verityBytes": 30 * MIB, "dataUuid": "11111111-1111-1111-1111-111111111111",
                           "hashUuid": "22222222-2222-2222-2222-222222222222"}},
            "current_appmageos_root_label": lambda: "AppMageOS_9", "boot_files_bytes": lambda _d: MIB, "new_progress": mock.MagicMock,
            "measured": lambda *_a: contextlib.nullcontext(), "discard_new_partitions": lambda devices: self.write("discard", *devices),
            "dd_with_progress": lambda _s, target, *_a: self.write("copy", target), "grow_root_filesystem": lambda target, _f: self.write("grow", target),
            "new_var_mounted": self.var_mounted, "establish_new_var": lambda *_a: self.write("var"),
            "make_protected_var": lambda device, *_a: self.write("encrypt", device),
            "protected_var_mounted": lambda device, *_a: self.var_mounted(device),
            "merge_appmageos_into_esp": self.merge, "register_efi_boot_entry": lambda _d, esp, _p, **_k: self.write("entry", esp),
            "flush_target": lambda *_a: self.write("flush"), "retire_installer_service": lambda: None,
            "mounted_untouched": lambda *_a: contextlib.nullcontext(self.root),
        }.items():
            patch = mock.patch.object(MODULE, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(MODULE.subprocess, "run", self.program)
        self.real_run = subprocess.run
        patch.start()
        self.addCleanup(patch.stop)
        self.kernel(self.image)
        self.real_run(["mkfs.vfat", "-F32", f"{self.image}1"], check=True, capture_output=True)
        patch = mock.patch.object(MODULE.other_systems, "HIBERNATE_LOCATION", self.root / "no-note")
        patch.start()
        self.addCleanup(patch.stop)
        clear = manual.clear_signatures
        patch = mock.patch.object(manual, "clear_signatures", lambda device, size: (self.write("clear", device), clear(device, size)))
        patch.start()
        self.addCleanup(patch.stop)

    def kernel(self, disk):
        shutil.rmtree(self.sys, ignore_errors=True)
        (self.sys / "vda" / "queue").mkdir(parents=True)
        (self.sys / "vda" / "queue" / "logical_block_size").write_text("512")
        for entry in manual.read_table(disk, 512).entries:
            node = self.sys / "vda" / f"vda{entry.number}"
            node.mkdir()
            (self.sys / node.name).symlink_to(node)
            (node / "partition").write_text(str(entry.number))
            (node / "start").write_text(str(entry.first))
            (node / "size").write_text(str(entry.last - entry.first + 1))
            with open(f"{disk}{entry.number}", "ab") as handle:
                handle.truncate((entry.last - entry.first + 1) * 512)

    def write(self, step, *targets):
        self.steps.append(step)
        self.writes += [target for target in targets if target]
        if self.stop_at is not None and len(self.steps) > self.stop_at:
            raise RuntimeError("the power went")

    def program(self, args, **_kwargs):
        if args[0] in ("blkid", "fsck.vfat"):   # both only read
            return self.real_run(args, **_kwargs)
        if args[0] != "udevadm":
            self.assertTrue(args[0].startswith("mkfs."), args)
            self.write(args[0], args[-1])
        return subprocess.CompletedProcess(args, 0, "", "")

    @contextlib.contextmanager
    def var_mounted(self, device, *_a):
        self.write("var file system", device)
        yield self.root

    def merge(self, _source, esp, xbootldr, *, new_esp):
        self.assertEqual(new_esp, not esp.endswith("vda1"))
        self.write("boot files", esp, xbootldr)
        return {"ukiNames": ["a.efi"], "systemdBootLoaderPath": "\\x"}

    def plan(self, choices):
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.require_available = lambda: "live"
        service.sender_uid = lambda _sender: 1000
        service.plans = {}
        with mock.patch.object(MODULE, "manual_esp_report", lambda *_a: {"number": 1, "freeBytes": 50 * MIB, "loaderTaken": False}), \
                mock.patch.object(MODULE, "validated_profile", lambda *_a, **_k: ({"username": "test", "language": "en_US.UTF-8"}, "secret-password")):
            reply = json.loads(service.CreateManualPlan("S", json.dumps(choices), json.dumps(PROFILE), sender=":1.1"))
        return reply, service.plans[reply["id"]]

    def kept(self):
        with open(self.image, "rb") as handle:
            handle.seek(MIB)
            files = hashlib.sha256(handle.read(164 * MIB)).hexdigest()
        return files, [e for e in manual.read_table(self.image, 512).entries if e.number in (1, 2)]

    def test_every_write_goes_to_a_partition_of_this_run_and_the_efi_partition_is_last(self):
        reply, plan = self.plan({"p3": "use", "p4": "format-exfat"})
        self.assertNotIn("secret-password", json.dumps(reply))
        self.assertEqual([r["number"] for r in reply["erased"]], [3, 4])
        before = self.kept()
        result = MODULE.execute_manual_install(plan, "secret-password")
        self.assertTrue(result["success"])
        made = {f"{self.image}{part['number']}" for part in plan["made"]}
        esp = f"{self.image}1"
        self.assertLessEqual(set(self.writes), made | {esp})
        self.assertNotIn(self.image, self.writes)
        first_esp = self.steps.index("boot files")
        self.assertEqual(self.steps[first_esp:], ["boot files", "entry", "flush"])
        self.assertIn(f"{self.image}4", self.writes)
        self.assertEqual(self.kept(), before)
        table = {part["role"]: part for part in plan["made"]}
        self.assertEqual(table["root"]["uuid"], "11111111-1111-1111-1111-111111111111")
        self.assertEqual(table["root"]["name"], "AppMageOS_9")

    def test_stopped_at_any_step_the_kept_partitions_are_as_they_were(self):
        _reply, plan = self.plan({"p3": "use", "p4": "format-ext4"})
        before = self.kept()
        with open(self.image, "rb") as handle:
            head = handle.read(MIB)
            handle.seek(-MIB, 2)
            tail = handle.read()
        MODULE.execute_manual_install(plan, "x" * 10)
        count = len(self.steps)
        self.assertGreater(count, 12)
        for stop in range(count):
            with open(self.image, "r+b") as handle:
                handle.write(head)
                handle.seek(-MIB, 2)
                handle.write(tail)
            self.kernel(self.image)
            self.steps, self.writes, self.stop_at = [], [], stop
            with self.assertRaises(RuntimeError):
                MODULE.execute_manual_install(plan, "x" * 10)
            self.assertEqual(self.kept(), before, f"stopped at {self.steps[-1]}")
            if "boot files" not in self.steps:
                self.assertNotIn(f"{self.image}1", self.writes)

    def test_a_drive_that_came_into_use_or_changed_is_not_written(self):
        _reply, plan = self.plan({"p3": "use"})
        before = self.kept()
        with mock.patch.object(MODULE, "manual_drive_refusal", lambda _d: "DRIVE_MOUNTED"), self.assertRaises(MODULE.InstallerError) as busy:
            MODULE.execute_manual_install(plan, "x" * 10)
        self.real_run(["sgdisk", "-d4", self.image], check=True, capture_output=True)
        with self.assertRaises(MODULE.InstallerError) as old_view:
            MODULE.execute_manual_install(plan, "x" * 10)
        self.assertEqual(old_view.exception.code, "TARGET_CHANGED")
        self.kernel(self.image)
        with self.assertRaises(MODULE.InstallerError) as changed:
            MODULE.execute_manual_install(plan, "x" * 10)
        self.assertEqual((busy.exception.code, changed.exception.code), ("DRIVE_MOUNTED", "TARGET_CHANGED"))
        self.assertEqual((self.writes, self.kept()), ([], before))

    def test_an_unknown_sector_size_or_a_held_drive_stops_before_the_write(self):
        _reply, plan = self.plan({"p3": "use"})
        with open(self.image, "rb") as handle:
            head = handle.read(MIB)
        with mock.patch.object(manual, "claimed", side_effect=manual.PartitionError("DISK_BUSY", "held")), self.assertRaises(MODULE.InstallerError) as held:
            MODULE.execute_manual_install(plan, "x" * 10)
        (self.sys / "vda" / "queue" / "logical_block_size").unlink()
        with self.assertRaises(MODULE.InstallerError) as unknown:
            MODULE.execute_manual_install(plan, "x" * 10)
        self.assertEqual((held.exception.code, unknown.exception.code), ("DISK_BUSY", "TARGET_NOT_ELIGIBLE"))
        with open(self.image, "rb") as handle:
            self.assertEqual(handle.read(MIB), head)
        self.assertEqual(self.writes, [])

    def test_the_efi_partition_is_looked_at_again_for_the_plan(self):
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.require_available = lambda: "live"
        looks = []
        with mock.patch.object(MODULE, "manual_esp_report", lambda *_a: looks.append(1) or {"number": 1, "freeBytes": 50 * MIB, "loaderTaken": False}):
            service.CheckPartitionChoices("S", "{}")
            service.CheckPartitionChoices("S", '{"p3": "use"}')
            self.assertEqual(len(looks), 1)
            service._manual_plan("S", '{"p3": "use"}', look_again=True)
        self.assertEqual(len(looks), 2)

    def test_a_plan_with_a_problem_is_refused_and_a_check_says_all_of_it(self):
        with self.assertRaises(Exception) as refused:
            self.plan({"p4": "use"})
        self.assertIn("SPACE_TOO_SMALL", str(refused.exception))
        service = MODULE.InstallerService.__new__(MODULE.InstallerService)
        service.require_available = lambda: "live"
        with mock.patch.object(MODULE, "manual_esp_report", lambda *_a: {"number": 1, "freeBytes": 0, "loaderTaken": False}):
            answer = json.loads(service.CheckPartitionChoices("S", "{}"))
        self.assertEqual([p["code"] for p in answer["problems"]], ["EFI_PARTITION_FULL", "SPACE_TOO_SMALL"])
        self.assertEqual(answer["rows"][0]["fstype"], "vfat", "read from the drive itself, without a partition device")
        self.assertIsNone(answer["rows"][1]["fstype"])


class ProtectedVarTest(unittest.TestCase):
    def run_it(self, fail=None, key="the-recovery-key"):
        calls = []

        def run(args, **_kwargs):
            calls.append(args)
            if fail and args[0] == fail:
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, 0, "", "")

        with tempfile.TemporaryDirectory() as scratch, \
                mock.patch.object(MODULE.disk_protection, "SCRATCH_ROOT", pathlib.Path(scratch)), \
                mock.patch.object(MODULE.disk_protection, "pcr_public_key", lambda: "/key.pem"), \
                mock.patch.object(MODULE.disk_protection, "luks_metadata", lambda *_a: {"tokens": {"0": {"type": "systemd-tpm2"}}}), \
                mock.patch.object(MODULE.disk_protection, "finish_tokens", lambda device, language: calls.append(["tokens", device, language])), \
                mock.patch.object(MODULE.subprocess, "run", run):
            try:
                MODULE.make_protected_var("/dev/vda9", key, "de_DE.UTF-8", mock.MagicMock())
            finally:
                self.assertFalse(any(key in str(arg) for call in calls for arg in call), "the key is never an argument")
        return calls

    def test_the_container_is_made_on_the_partition_and_gets_both_slots(self):
        calls = self.run_it()
        self.assertEqual([call[0] for call in calls], ["cryptsetup", "systemd-cryptenroll", "tokens", "cryptsetup", "mkfs.btrfs", "cryptsetup"])
        self.assertIn("luksFormat", calls[0])
        self.assertNotIn("--wipe-slot=tpm2", calls[1])
        self.assertEqual((calls[0][-1], calls[1][-1]), ("/dev/vda9", "/dev/vda9"))

    def test_only_a_key_the_installer_made_gets_the_small_derivation(self):
        self.assertIn("pbkdf2", self.run_it(key=MODULE.recovery_key.make())[0])
        self.assertFalse(any("pbkdf" in arg for arg in self.run_it(key=str(MODULE.recovery_key.make()))[0]))

    def test_the_partition_systemd_repart_makes_follows_the_same_rule(self):
        def definition(key):
            seen = []

            def repart(command, *_args):
                folder = next(arg.partition("=")[2] for arg in command if arg.startswith("--definitions="))
                seen.append((pathlib.Path(folder) / "50-var.conf").read_text())
            scratch = self.enterContext(tempfile.TemporaryDirectory())
            source = lambda *_a: contextlib.nullcontext(pathlib.Path(scratch))
            with mock.patch.object(MODULE.disk_protection, "SCRATCH_ROOT", pathlib.Path(scratch)), \
                    mock.patch.object(MODULE.disk_protection, "pcr_public_key", lambda: "/key.pem"), \
                    mock.patch.object(MODULE.disk_protection, "finish_tokens", lambda *_a: None), \
                    mock.patch.object(MODULE, "var_partitions_on", mock.Mock(side_effect=[[], ["/dev/vda9"]])), \
                    mock.patch.multiple(MODULE, read_only_source_var=source, repart_copy_view=source,
                                        run_repart_with_progress=repart, reread_partition_table=lambda *_a: None), \
                    mock.patch.object(MODULE.subprocess, "run", lambda args, **_k: subprocess.CompletedProcess(args, 0, "", "")):
                MODULE.create_protected_var("/dev/vda", key, source_device="/dev/sda9", partuuid=None, size_bytes=None,
                                            language="de_DE.UTF-8", progress=mock.MagicMock())
            return seen[0].splitlines()
        made = MODULE.recovery_key.make()
        self.assertIn("EncryptKDF=minimal", definition(made))
        self.assertFalse(any("EncryptKDF" in line for line in definition(str(made))))

    def test_a_failure_is_never_an_unencrypted_drive(self):
        for program in ("cryptsetup", "mkfs.btrfs"):
            with self.assertRaises(MODULE.InstallerError) as failed:
                self.run_it(fail=program)
            self.assertEqual(failed.exception.code, "ENCRYPTION_SETUP_FAILED")


if __name__ == "__main__":
    unittest.main()
