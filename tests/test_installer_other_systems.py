"""Another system on the drive (installer-other-systems.md): what can harm it, or can't be checked, is refused
before the first write. Real file systems in image files; nothing here touches a device."""
import contextlib
import hashlib
import json
import pathlib
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer, start_program

MODULE = load_installer("appmage_installerd_other_systems")
other = MODULE.other_systems
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "scripts"))
ROOT = pathlib.Path(__file__).resolve().parents[1]
MIB, GIB = 1024 ** 2, 1024 ** 3
REAL_RUN = subprocess.run
OWN = pathlib.PurePosixPath("loader/keys/AppMageOS")


def needs(*tools):
    return unittest.skipUnless(all(shutil.which(tool) for tool in tools), f"needs {', '.join(tools)}")


def run(*command, **kwargs):
    return subprocess.run([str(part) for part in command], capture_output=True, check=True, **kwargs).stdout


class ImageCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.image = self.folder / "disk.img"
        self.system = self.folder / "system"
        self.system.mkdir()
        missing = mock.patch.object(other, "HIBERNATE_LOCATION", self.folder / "no-note")
        missing.start()
        self.addCleanup(missing.stop)

    def blank(self, size):
        with open(self.image, "wb") as disk:
            disk.truncate(size)

    @contextlib.contextmanager
    def look(self, _device, _fstype):
        yield self.system

    def refused(self, call, *args, **kwargs):
        before = hashlib.sha256(self.image.read_bytes()).hexdigest() if self.image.exists() else None
        with self.assertRaises(MODULE.InstallerError) as caught:
            call(*args, **kwargs)
        if before:
            self.assertEqual(hashlib.sha256(self.image.read_bytes()).hexdigest(), before, "a refusal must not change a byte")
        return caught.exception.code

    def neighbours(self, fstype, **kwargs):
        parts = [{"path": str(self.image), "fstype": fstype}]
        return other.refuse_unsafe_neighbours(parts, parts, self.look, **kwargs)


@needs("mkfs.ext4", "dumpe2fs", "e2fsck", "resize2fs", "debugfs")
class ExtTest(ImageCase):
    def setUp(self):
        super().setUp()
        self.blank(200 * MIB)
        self.content = bytes(range(256)) * 40000
        (self.system / "file.bin").write_bytes(self.content)
        run("mkfs.ext4", "-q", "-F", "-d", self.system, self.image)

    def feature(self, *commands):
        for command in commands:
            run("debugfs", "-w", "-R", command, self.image)

    def test_a_closed_linux_is_made_smaller_and_keeps_its_files(self):
        self.neighbours("ext4")
        MODULE.shrink_partition_filesystem(str(self.image), "ext4", 80 * MIB)
        with open(self.image, "r+b") as disk:
            disk.truncate(80 * MIB)
        self.assertEqual(run("debugfs", "-R", "cat /file.bin", self.image), self.content)
        run("e2fsck", "-f", "-n", self.image)

    def test_a_linux_that_is_still_open_is_refused(self):
        self.feature("feature needs_recovery")
        self.assertEqual(self.refused(self.neighbours, "ext4"), "OTHER_SYSTEM_NOT_CLOSED")
        self.assertEqual(self.refused(MODULE.shrink_partition_filesystem, str(self.image), "ext4", 80 * MIB), "OTHER_SYSTEM_NOT_CLOSED")

    def test_errors_are_never_repaired(self):
        self.feature("set_inode_field /file.bin links_count 7")
        self.assertEqual(self.refused(MODULE.shrink_partition_filesystem, str(self.image), "ext4", 80 * MIB), "SHRINK_FILESYSTEM_DAMAGED")

    def test_a_size_smaller_than_the_files_is_refused(self):
        self.assertEqual(self.refused(MODULE.shrink_partition_filesystem, str(self.image), "ext4", 5 * MIB), "SHRINK_TOO_FAR")


@needs("mkfs.btrfs", "btrfs")
class BtrfsTest(ImageCase):
    def setUp(self):
        super().setUp()
        self.blank(300 * MIB)
        run("mkfs.btrfs", "-q", "-f", self.image)

    def test_a_closed_one_passes(self):
        self.neighbours("btrfs")
        other.refuse_unsafe_shrink(str(self.image), "btrfs", 200 * MIB)

    def test_one_that_spans_drives_or_is_open_is_refused(self):
        header = other.btrfs_header(str(self.image))
        for changed, code in (({"num_devices": "2"}, "SHRINK_UNSUPPORTED"), ({"log_root": "30408704"}, "OTHER_SYSTEM_NOT_CLOSED")):
            with mock.patch.object(other, "btrfs_header", return_value={**header, **changed}):
                self.assertEqual(self.refused(other.refuse_unsafe_shrink, str(self.image), "btrfs", 200 * MIB), code)

    def test_a_resize_that_can_not_be_closed_stops_before_the_partition_is_cut(self):
        self.blank(MIB)

        def answer(args, **_kwargs):
            said = "log_root\t0\nnum_devices\t1\ndev_item.devid\t3\n" if "dump-super" in args else ""
            calls.append(list(args))
            return subprocess.CompletedProcess(args, 32 if args[0] == "umount" else 0, said, "")
        calls = []
        with mock.patch.object(other.subprocess, "run", side_effect=answer):
            self.assertEqual(self.refused(MODULE.shrink_partition_filesystem, "/dev/vdb2", "btrfs", 40 * GIB), "SHRINK_PARTITION_IN_USE")
        self.assertIn(f"3:{40 * GIB}", next(call for call in calls if "resize" in call))


class HibernatedTest(ImageCase):
    def swap(self, mark, page=4096):
        with open(self.image, "wb") as disk:
            disk.truncate(MIB)
            disk.seek(page - 10)
            disk.write(mark)

    def test_the_memory_of_a_hibernated_system_is_found_in_every_page_size(self):
        for mark in (b"S1SUSPEND\0", b"S2SUSPEND\0", b"ULSUSPEND\0", b"LINHIB0001"):
            for page in (4096, 16384, 65536):
                self.swap(mark, page)
                self.assertEqual(self.refused(self.neighbours, "swap"), "OTHER_SYSTEM_HIBERNATED")
        self.swap(b"SWAPSPACE2")
        self.neighbours("swap")

    def test_the_swap_of_another_drive_counts_too(self):
        self.swap(b"S1SUSPEND\0")
        swap = {"path": str(self.image), "fstype": "swap"}
        self.assertEqual(self.refused(other.refuse_unsafe_neighbours, [], [swap], self.look), "OTHER_SYSTEM_HIBERNATED")

    def test_a_swap_file_named_in_the_system_s_own_table(self):
        root = self.system / "@"
        (root / "etc").mkdir(parents=True)
        (root / "etc" / "fstab").write_text("# x\nUUID=1 / btrfs defaults 0 0\n/data/memory none swap sw 0 0\n")
        header = mock.patch.object(other, "refuse_open_linux")
        with header:
            self.assertEqual(self.refused(self.neighbours, "btrfs"), "OTHER_SYSTEM_NOT_CHECKED")   # named, not found
            (root / "data").mkdir()
            (root / "data" / "memory").write_bytes(bytes(4086) + b"SWAPSPACE2")
            self.neighbours("btrfs")
            (root / "data" / "memory").write_bytes(bytes(4086) + b"S1SUSPEND\0")
            self.assertEqual(self.refused(self.neighbours, "btrfs"), "OTHER_SYSTEM_HIBERNATED")

    def test_a_swap_file_named_only_by_a_systemd_unit(self):
        units = self.system / "etc" / "systemd" / "system"
        units.mkdir(parents=True)
        (units / "data-memory.swap").write_text("[Swap]\nWhat=/data/memory\n")
        with mock.patch.object(other, "refuse_open_linux"):
            self.assertEqual(self.refused(self.neighbours, "btrfs"), "OTHER_SYSTEM_NOT_CHECKED")
            (self.system / "data").mkdir()
            (self.system / "data" / "memory").write_bytes(bytes(4086) + b"S1SUSPEND\0")
            self.assertEqual(self.refused(self.neighbours, "btrfs"), "OTHER_SYSTEM_HIBERNATED")

    def test_a_link_out_of_the_other_system_is_not_followed(self):
        outside = self.folder / "outside"
        outside.write_bytes(bytes(4086) + b"S1SUSPEND\0")
        (self.system / "swapfile").symlink_to(outside)
        self.assertEqual(other.swap_files(self.system), [])

    def note(self, tree, own=(), text=None, **said):
        path = self.folder / "note"
        path.write_bytes(b"\7\0\0\0" + (text or json.dumps({"osReleaseId": "fedora", "uuid": "0a1b2c3d-1111-2222-3333-444455556666", **said})).encode("utf-16-le") + b"\0\0")
        with mock.patch.object(other, "HIBERNATE_LOCATION", path):
            answer = other.hibernation_note(tree if callable(tree) else lambda: tree, own)
        self.assertTrue(path.exists(), "the note stays")
        return answer

    def test_systemd_s_note_is_compared_with_the_connected_drives(self):
        swap = {"path": "/dev/vdb5", "fstype": "swap", "uuid": "0A1B2C3D-1111-2222-3333-444455556666"}
        luks = {"path": "/dev/vdb6", "fstype": "crypto_LUKS", "uuid": "ffffffff-1111-2222-3333-444455556666"}
        plain = {"path": "/dev/vdb7", "fstype": "ext4", "uuid": "eeeeeeee-1111-2222-3333-444455556666"}
        drive = lambda *children: [{"path": "/dev/vdb", "children": list(children)}]
        self.assertIsNone(other.hibernation_note(lambda: self.fail("no note, no look")))
        self.assertIsNone(self.note(drive(swap), osReleaseId="appmageos"))
        self.assertEqual(self.note(drive(plain, swap)), {"state": "found", "system": "fedora", "partition": "/dev/vdb5"})
        self.assertEqual(self.note(drive({**luks, "children": [{**swap, "path": "/dev/mapper/x"}]}))["partition"], "/dev/mapper/x")
        self.assertEqual(self.note(drive({"path": "/dev/vdb8", "partuuid": swap["uuid"]}))["state"], "found")
        self.assertEqual(self.note(drive(plain))["state"], "gone")
        self.assertEqual(self.note(drive({**luks, "children": [plain]}))["state"], "gone", "an open container shows what is in it")
        for kind in ("crypto_LUKS", "LVM2_member", "linux_raid_member"):
            self.assertEqual(self.note(drive(plain, {**luks, "fstype": kind}))["state"], "hidden", kind)
        self.assertEqual(self.note(drive(plain, luks), own={"/dev/vdb6"})["state"], "gone", "AppMageOS's own hides nothing")
        self.assertEqual(self.note(mock.Mock(side_effect=OSError("lsblk")))["state"], "hidden")
        for broken in ({"text": "not json"}, {"text": "[]"}, {"uuid": None}, {"uuid": "../x"}, {"uuid": "00000000-0000-0000-0000-000000000000"}):
            self.assertEqual(self.note(drive(plain), **broken)["state"], "unreadable", broken)
        self.assertIsNone(self.note(drive(plain), osReleaseId="<b>x</b>")["system"])

    def test_only_a_note_that_fits_no_drive_can_be_confirmed(self):
        for state, code in (("found", "OTHER_SYSTEM_HIBERNATED"), ("hidden", "HIBERNATED_SYSTEM_HIDDEN"), ("unreadable", "HIBERNATION_NOTE_UNREADABLE")):
            for said in (False, True):
                self.assertEqual(self.refused(other.refuse_hibernated, [], [], {"state": state}, said), code)
        for said in (False, None, "true", 1):
            self.assertEqual(self.refused(other.refuse_hibernated, [], [], {"state": "gone"}, said), "HIBERNATED_SYSTEM_NOT_CONFIRMED")
        other.refuse_hibernated([], [], {"state": "gone"}, True)
        self.assertEqual(self.refused(other.refuse_unsafe_neighbours, [], [], self.look, note={"state": "gone"}), "HIBERNATED_SYSTEM_NOT_CONFIRMED")
        other.refuse_unsafe_neighbours([], [], self.look, note={"state": "gone"}, confirmed_gone=True)

    def test_a_check_that_runs_out_of_time_says_so(self):
        with mock.patch.object(other.subprocess, "run", side_effect=other.subprocess.TimeoutExpired("x", 1)):
            self.assertEqual(self.refused(self.neighbours, "ext4"), "DRIVE_CHECK_TOO_SLOW")

    def test_what_can_not_be_looked_into_is_refused(self):
        self.assertEqual(self.refused(self.neighbours, "LVM2_member"), "OTHER_SYSTEM_NOT_CHECKED")

        @contextlib.contextmanager
        def closed(*_args):
            yield None
        self.assertEqual(self.refused(other.refuse_unsafe_neighbours, [{"path": "/x", "fstype": "xfs"}], [], closed), "OTHER_SYSTEM_NOT_CHECKED")
        with mock.patch.object(other.subprocess, "run", side_effect=FileNotFoundError("tool")):
            for fstype in ("ext4", "btrfs", "ntfs"):
                self.assertEqual(self.refused(self.neighbours, fstype), "OTHER_SYSTEM_NOT_CHECKED")


class EncryptedTest(ImageCase):
    def test_only_the_person_s_own_yes_passes_and_never_past_a_known_hibernation(self):
        for fstype in ("BitLocker", "crypto_LUKS"):
            for answer in (False, None, "true", 1):
                self.assertEqual(self.refused(self.neighbours, fstype, confirmed_shut_down=answer), "OTHER_SYSTEM_NOT_CONFIRMED")
            self.neighbours(fstype, confirmed_shut_down=True)
        swap = self.folder / "swap"
        swap.write_bytes(bytes(4086) + b"S1SUSPEND\0")
        parts = [{"path": "/dev/vdb3", "fstype": "crypto_LUKS"}, {"path": str(swap), "fstype": "swap"}]
        self.assertEqual(self.refused(other.refuse_unsafe_neighbours, parts, parts, self.look, confirmed_shut_down=True), "OTHER_SYSTEM_HIBERNATED")

    def test_the_service_takes_only_a_real_yes(self):
        for text, expected in (('{"otherSystemShutDown": true}', True), ('{"otherSystemShutDown": "true"}', False), ("{}", False), ("[]", False), ("x", False)):
            self.assertIs(MODULE.confirmed_shut_down(text), expected)


@needs("mkfs.vfat", "fsck.vfat")
class EfiPartitionTest(ImageCase):
    def setUp(self):
        super().setUp()
        self.blank(100 * MIB)
        run("mkfs.vfat", "-F32", self.image)

    def check(self, *, need=8 * MIB, ours=False, others_closed=False):
        return other.refuse_unsafe_efi(str(self.image), self.look, need_bytes=need, own_folder=OWN, ours=ours, others_closed=lambda: others_closed)

    def test_a_closed_one_with_room_passes_and_a_marked_one_does_not(self):
        self.check()
        with open(self.image, "r+b") as disk:
            disk.seek(0x41)
            disk.write(b"\1")
        self.assertEqual(self.refused(self.check), "EFI_PARTITION_NOT_CHECKED")

    def test_the_mark_and_nothing_else_passes_when_every_other_system_was_seen_closed(self):
        def write(place, data):
            with open(self.image, "r+b") as disk:
                disk.seek(place)
                disk.write(data)
        self.assertIs(self.check(others_closed=True), False)
        for bits, place in ((32, 0x41), (16, 0x25)):
            run("mkfs.vfat", f"-F{bits}", self.image)
            write(place, b"\1")
            self.assertIs(self.check(others_closed=True), True)
            self.assertEqual(self.refused(self.check), "EFI_PARTITION_NOT_CHECKED")
            reserved = int.from_bytes(self.image.read_bytes()[14:16], "little") * 512
            write(reserved + 100 * bits // 8, b"\x65\0\0\x0f"[:bits // 8])   # a cluster that no file owns
            self.assertEqual(self.refused(self.check, others_closed=True), "EFI_PARTITION_NOT_CHECKED", f"FAT{bits} with errors")
        write(0x25, b"\1")
        for code, said in ((1, "Dirty bit is set. Fs was not properly unmounted and some data may be corrupt.\nSomething new.\n"), (1, ""), (2, ""), (0, "")):
            with mock.patch.object(other, "read", return_value=mock.Mock(returncode=code, stdout=said, stderr="")):
                self.assertEqual(other.fat_state(self.image), "errors", (code, said))

    def test_who_counts_as_seen_closed(self):
        def seen(*kinds, everywhere=(), note=None):
            parts = [kind if isinstance(kind, dict) else {"fstype": kind} for kind in kinds]
            return other.all_seen_closed(parts, [*parts, *({"fstype": kind} for kind in everywhere)], note)
        for kinds in (("ntfs",), ("ext4", "swap"), ("btrfs", "ntfs", "exfat"), ("ntfs", {"parttype": other.MICROSOFT_RESERVED.upper(), "fstype": None})):
            self.assertTrue(seen(*kinds), kinds)
        for kinds in ((), ("swap",), ("ntfs", "xfs"), ("f2fs",), ("ntfs", None), ("ntfs", "BitLocker"), ("ext4", "crypto_LUKS")):
            self.assertFalse(seen(*kinds), kinds)
        self.assertFalse(seen("ntfs", everywhere=("crypto_LUKS",)))
        self.assertFalse(seen("ntfs", note={"state": "gone"}))
        # A Windows on another drive may use the same EFI partition.
        for state, closed in ((None, True), (other.InstallerError("WINDOWS_HIBERNATED", ""), False)):
            with mock.patch.object(other, "refuse_unsafe_windows", side_effect=state) as asked:
                parts = [{"path": "/dev/vda3", "fstype": "ntfs"}]
                self.assertIs(other.all_seen_closed(parts, [*parts, {"path": "/dev/vdb2", "fstype": "NTFS"}], None), closed)
                asked.assert_called_once_with("/dev/vdb2")

    def test_the_mark_of_a_crashed_appmageos_stops_nobody_from_repairing_it(self):
        with open(self.image, "r+b") as disk:
            disk.seek(0x41)
            disk.write(b"\1")
        other.refuse_unsafe_efi(str(self.image), self.look, need_bytes=MIB, own_folder=OWN, ours=True, alone=True)
        parts = [{"type": "part", "path": str(self.image), "fstype": "vfat"}, {"type": "part", "path": "/dev/vdb2", "fstype": "erofs"}]
        disk = {"path": "/dev/vdb", "children": parts}
        with mock.patch.object(MODULE, "manual_drive_refusal", return_value=None), mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "mounted_untouched", self.look), \
                mock.patch.object(MODULE, "find_existing_appmageos_partitions", return_value={"root": "/dev/vdb2"}):
            MODULE.refuse_unsafe_drive(disk, [disk], parts, esp_path=str(self.image))
            kept = [*parts, {"type": "part", "path": "/dev/vdb3", "fstype": "BitLocker"}]
            self.assertEqual(self.refused(MODULE.refuse_unsafe_drive, disk, [disk], kept, esp_path=str(self.image), confirmed=True), "EFI_PARTITION_NOT_CHECKED")

    def test_a_copy_of_the_boot_sector_that_differs_harms_nothing_and_real_errors_do(self):
        def write(place, data):
            with open(self.image, "r+b") as disk:
                disk.seek(place)
                disk.write(data)
        write(6 * 512 + 0x47, b"OTHERNAME  ")   # the name, in the copy only
        said = REAL_RUN(["fsck.vfat", "-n", str(self.image)], capture_output=True, text=True, check=False).stdout
        self.assertIn("differences between boot sector and its backup", said)
        self.check()
        reserved = int.from_bytes(self.image.read_bytes()[14:16], "little") * 512
        write(reserved + 100 * 4, b"\x65\0\0\x0f")   # a cluster that no file owns
        self.assertEqual(self.refused(self.check), "EFI_PARTITION_NOT_CHECKED")

    def test_the_mark_alone_is_read_for_fat16_and_fat32(self):
        for fat32, place in ((True, 0x41), (False, 0x25)):
            sector = bytearray(512)
            sector[510:512] = b"\x55\xaa"
            sector[22:24] = b"\0\0" if fat32 else b"\x10\0"
            self.assertFalse(other.fat_marked_open(sector))
            sector[place] = 1
            self.assertTrue(other.fat_marked_open(sector))
        self.assertTrue(other.fat_marked_open(b""))

    def test_too_little_room(self):
        self.assertEqual(self.refused(self.check, need=2 ** 60), "EFI_PARTITION_FULL")

    def test_another_system_s_start_program_or_menu_is_never_replaced(self):
        signers = ROOT / "mkosi.extra/usr/share/appmage/secureboot/start-program-signers"
        patcher = mock.patch.object(other.secureboot_keys, "RELEASE_CERTIFICATES", signers)
        patcher.start()
        self.addCleanup(patcher.stop)
        again = lambda: other.refuse_foreign_start_program(str(self.image), self.look)  # noqa: E731
        for path in ("EFI/systemd/systemd-bootx64.efi", "loader/loader.conf", "loader/entries/arch.conf"):
            file = self.system / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(start_program(b"other"))
            self.assertEqual(self.refused(self.check), "EFI_LOADER_TAKEN", path)
            if path.endswith(".efi"):   # an AppMageOS on the drive doesn't make it ours: it may have come later
                self.assertEqual(self.refused(self.check, ours=True), "EFI_LOADER_TAKEN")
                self.assertEqual(self.refused(again), "EFI_LOADER_TAKEN")
                file.write_bytes(b"")   # nobody can say whose it is
                self.assertEqual(self.refused(self.check, ours=True), "EFI_PARTITION_NOT_CHECKED")
                self.assertEqual(self.refused(again), "EFI_PARTITION_NOT_CHECKED")
                file.write_bytes(start_program(ssl.PEM_cert_to_DER_cert((signers / "0.3.0.crt").read_text())))
                self.check()
                again()
            else:
                self.check(ours=True)
            file.unlink()
        (self.system / OWN).mkdir(parents=True)
        (self.system / "loader" / "loader.conf").write_text("ours")
        self.check()


class ServiceAsksForTheNoteTest(unittest.TestCase):
    def test_every_way_that_keeps_other_systems_passes_the_note_and_only_a_real_yes(self):
        note = {"state": "gone", "system": "fedora", "partition": None}
        disk = {"path": "/dev/vdb", "children": []}
        with mock.patch.object(MODULE, "hibernation_note", return_value=note), mock.patch.object(MODULE, "source_disks", return_value=set()), \
                mock.patch.object(MODULE, "manual_drive_refusal", return_value=None):
            for ask in (lambda gone: MODULE.refuse_unsafe_drive(disk, [disk], [], gone=gone),
                        lambda gone: MODULE.refuse_unsafe_manual(disk, [disk], {"kept": [], "esp": None}, False, gone),
                        lambda gone: MODULE.refuse_hibernated_beside(disk, [disk], {}, gone)):
                with self.assertRaises(MODULE.InstallerError) as caught:
                    ask(False)
                self.assertEqual(caught.exception.code, "HIBERNATED_SYSTEM_NOT_CONFIRMED")
                ask(True)
        self.assertIs(MODULE.confirmed_shut_down('{"hibernatedSystemGone": true}', "hibernatedSystemGone"), True)
        self.assertIs(MODULE.confirmed_shut_down('{"otherSystemShutDown": true}', "hibernatedSystemGone"), False)

    def test_the_drives_are_read_with_their_ids_and_our_own_storage_hides_nothing(self):
        tree = {"blockdevices": [{"path": "/dev/vdb", "children": []}]}
        with mock.patch.object(MODULE, "command_json", return_value=tree) as asked, \
                mock.patch.object(MODULE, "find_existing_appmageos_partitions", return_value={"var": "/dev/vdb4"}), \
                mock.patch.object(other, "hibernation_note", side_effect=lambda connected, own: (connected(), own)):
            self.assertEqual(MODULE.hibernation_note(), (tree["blockdevices"], {"/dev/vdb4"}))
        for name in ("UUID", "PARTUUID", "FSTYPE", "PARTTYPE", "PARTLABEL"):
            self.assertIn(name, asked.call_args.args[0][-1].split(","))


class OneSharedCheckTest(unittest.TestCase):
    """"Alongside" and "choose partitions yourself" ask the same function, in the plan and before the first write."""

    def setUp(self):
        self.disk = {"stableId": "S", "path": "/dev/vdb", "size": 100 * GIB, "model": "m", "serial": "s", "gptBackup": "ok",
                     "estimatedFreeBytes": 90 * GIB, "detectedOperatingSystems": [], "ineligibleReasons": [],
                     "children": [{"type": "part", "path": "/dev/vdb1", "parttype": MODULE._ESP_PARTTYPE, "fstype": "vfat"},
                                  {"type": "part", "path": "/dev/vdb3", "fstype": "ntfs"}]}
        self.refusal = mock.Mock(side_effect=MODULE.InstallerError("WINDOWS_HIBERNATED"))
        for target, name, value in ((MODULE, "source_disks", lambda: set()), (MODULE, "inventory", lambda: [self.disk]),
                                    (other, "refuse_unsafe_neighbours", self.refusal),
                                    (MODULE.subprocess, "run", mock.Mock(side_effect=AssertionError("a command ran")))):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.plan = {"target": {"stableId": "S", "path": "/dev/vdb"}, "esp": 1, "otherSystemShutDown": "yes",
                     "kept": [{"kind": "partition", "number": 3, "fstype": "ntfs"}]}

    def test_by_hand(self):
        with self.assertRaises(MODULE.InstallerError) as caught:
            MODULE.execute_manual_install(self.plan, "pw")
        self.assertEqual(caught.exception.code, "WINDOWS_HIBERNATED")
        self.assertEqual(self.refusal.call_args.args[0], [{"path": "/dev/vdb3", "fstype": "ntfs"}])
        self.assertIs(self.refusal.call_args.kwargs["confirmed_shut_down"], False)

    def test_a_drive_in_use_in_a_raid_or_with_dynamic_disks(self):
        for changed, code in (({"mountpoints": ["/mnt"]}, "DRIVE_MOUNTED"), ({"fstype": "isw_raid_member"}, "DRIVE_IN_RAID"),
                              ({"parttype": "AF9B60A0-1431-4F62-BC68-3311714A69AD"}, "DRIVE_DYNAMIC")):
            disk = {**self.disk, "children": [self.disk["children"][0], {**self.disk["children"][1], **changed}]}
            with self.assertRaises(MODULE.InstallerError) as caught:
                MODULE.refuse_unsafe_drive(disk, [disk], [])
            self.assertEqual(caught.exception.code, code)
        self.assertEqual(MODULE.manual_drive_refusal({**self.disk, "fstype": "ddf_raid_member"}), "DRIVE_IN_RAID")

    def test_a_reinstall_next_to_another_system_looks_whose_start_program_it_is(self):
        parts = [{"type": "part", "path": "/dev/vdb1", "fstype": "vfat"}, {"type": "part", "path": "/dev/vdb4", "fstype": "btrfs"}]
        disk = {**self.disk, "children": parts}
        with mock.patch.object(other, "refuse_foreign_start_program") as looked:
            MODULE.refuse_foreign_start_program(disk, "/dev/vdb1", {"var": "/dev/vdb4"})
            looked.assert_not_called()   # alone on the drive: a broken AppMageOS can always be repaired
            parts.append({"type": "part", "path": "/dev/vdb5", "fstype": "ext4"})
            MODULE.refuse_foreign_start_program(disk, "/dev/vdb1", {"var": "/dev/vdb4"})
            looked.assert_called_once_with("/dev/vdb1", MODULE.mounted_untouched)

    def test_a_reinstall_is_stopped_only_by_a_known_hibernation(self):
        parts = [{"type": "part", "path": "/dev/vdb3", "fstype": "BitLocker"}, {"type": "part", "path": "/dev/vdb4", "fstype": "btrfs"}]
        disk = {**self.disk, "children": parts}
        with mock.patch.object(MODULE, "hibernation_note", return_value=None):
            MODULE.refuse_hibernated_beside(disk, [disk], {"var": "/dev/vdb4"})
            parts.append({"type": "part", "path": "/dev/vdb5", "fstype": "ntfs"})
            with mock.patch.object(other, "read", return_value=mock.Mock(returncode=14)), self.assertRaises(MODULE.InstallerError) as caught:
                MODULE.refuse_hibernated_beside(disk, [disk], {"var": "/dev/vdb4"})
        self.assertEqual(caught.exception.code, "WINDOWS_HIBERNATED")


class NoLimitOnWritingTest(unittest.TestCase):
    """Ending a resize halfway loses the other system's files, so only a step that reads may be ended."""

    def test_every_step_that_writes_runs_to_its_end(self):
        calls = []

        def answer(args, **kwargs):
            calls.append((list(args), kwargs.get("timeout")))
            said = "log_root\t0\nnum_devices\t1\ndev_item.devid\t1\n" if "dump-super" in args else \
                "Filesystem state: clean\nBlock size: 4096\n" if args[0] == "dumpe2fs" else "minimum size of the filesystem: 1" if "-P" in args else ""
            return subprocess.CompletedProcess(args, 0, said, "")
        with mock.patch.object(other.subprocess, "run", side_effect=answer):
            for fstype in ("ntfs", "ext4", "btrfs"):
                MODULE.shrink_partition_filesystem("/dev/vdb3", fstype, 40 * GIB)
        reads = {"-n", "--check", "--no-action", "--readonly", "-P", "-h", "dump-super", "-m", "--readwrite"}
        writes = [(args, limit) for args, limit in calls if not reads & set(args)]
        self.assertEqual([args[0] for args, _limit in writes], ["ntfsresize", "e2fsck", "resize2fs", "mount", "btrfs", "umount"])
        self.assertEqual([limit for _args, limit in writes], [None] * 6)
        self.assertTrue(all(limit for args, limit in calls if reads & set(args)))


@needs("sgdisk")
class RoomBeforeTheShrinkTest(ImageCase):
    def setUp(self):
        super().setUp()
        self.blank(100 * GIB)
        run("sgdisk", "-n1:0:+100M", "-t1:ef00", "-n2:0:+80G", "-n3:0:+1G", self.image)

    def refused(self, call, *args, **kwargs):   # sparse: reading 100 GiB for a checksum says nothing here
        with self.assertRaises(MODULE.InstallerError) as caught:
            call(*args, **kwargs)
        return caught.exception.code

    def check(self, to_bytes, var, protected=False):
        sizes = {"root": 10 * GIB, "root-b": 10 * GIB, "var": var, "xbootldr": GIB}
        changes = [{"action": "create", "type": role, "sizeBytes": size} for role, size in sizes.items()]
        changes.append({"action": "shrink", "partition": f"{self.image}2", "toBytes": to_bytes})
        with mock.patch.object(MODULE, "logical_sector", return_value=512):
            MODULE.refuse_space_in_pieces(str(self.image), changes, protected)

    def test_space_that_lies_in_two_pieces_is_refused_before_anything_is_made_smaller(self):
        for protected in (False, True):
            self.check(40 * GIB, 18 * GIB, protected)
            # 40 GiB behind Windows and 18 GiB at the end: together enough, but no piece holds 38 GiB more.
            self.assertEqual(self.refused(self.check, 40 * GIB, 38 * GIB, protected), "SPACE_IN_PIECES")

    def test_the_same_sizes_are_what_sgdisk_can_make(self):
        self.check(40 * GIB, 18 * GIB)
        run("sgdisk", "-a1", "-d2", "-n2:206848:+40G", self.image)
        run("sgdisk", "-n4:0:+10240M", "-n5:0:+10240M", "-n6:0:+18432M", "-n7:0:+1024M", self.image)

    def test_a_table_whose_copy_is_not_at_the_end_of_a_larger_drive(self):
        with open(self.image, "r+b") as disk:
            disk.truncate(150 * GIB)
        self.assertEqual(MODULE.gpt_backup_state(str(self.image)), "misplaced")
        self.check(80 * GIB, 40 * GIB)   # 68 GiB lie behind the last partition
        self.assertEqual(self.refused(self.check, 80 * GIB, 60 * GIB), "SPACE_IN_PIECES")

    def test_sgdisk_failing_at_any_step_leaves_the_old_table(self):
        real = MODULE.sgdisk_partition_info
        before = real(str(self.image), 2)
        # The steps: read, copy the table, write, read back, put back. "after": it fails when its work is done.
        for step, after in (("-i", False), ("--backup", False), ("-a1", False), ("-a1", True), ("read back", False), ("--load-backup", False)):
            with self.subTest(step=step, after=after):
                run("sgdisk", "--backup", self.folder / "whole", self.image)
                calls = []

                def program(args, **kwargs):
                    if args[0] != "sgdisk":
                        return subprocess.CompletedProcess(args, 0, "", "")
                    calls.append(args)
                    name = "read back" if args[1] == "-i" and len(calls) > 1 else args[1].split("=")[0]
                    fails = name == step or (step == "--load-backup" and name == "read back")
                    if not fails or after:
                        done = REAL_RUN(args, **kwargs)
                    if fails:
                        raise subprocess.CalledProcessError(4, args)
                    return done
                with mock.patch.object(MODULE, "logical_sector", return_value=512), \
                        mock.patch.object(MODULE.subprocess, "run", side_effect=program), \
                        mock.patch.object(MODULE, "partition_number_from_device", return_value=2), \
                        mock.patch.object(MODULE.tempfile, "mkdtemp", return_value=str(self.folder)), \
                        self.assertRaises(Exception) as caught:
                    MODULE.resize_gpt_partition(str(self.image), "2", 40 * GIB)
                if step == "--load-backup":
                    self.assertIn("could not be put back", str(caught.exception))
                    run("sgdisk", f"--load-backup={self.folder / 'table'}", self.image)   # the copy that was kept is a good one
                self.assertEqual(real(str(self.image), 2), before)

    def test_a_start_that_is_not_aligned_stays_and_a_wrong_entry_is_put_back(self):
        run("sgdisk", "-Z", self.image)
        run("sgdisk", "-a1", "-n1:2049:+80G", "-c1:Windows", self.image)
        before = MODULE.sgdisk_partition_info(str(self.image), 1)
        with mock.patch.object(MODULE, "logical_sector", return_value=512), mock.patch.object(MODULE, "reread_partition_table"), \
                mock.patch.object(MODULE, "partition_number_from_device", return_value=1):
            real = MODULE.sgdisk_partition_info
            answers = iter([real, lambda *_a: {"wrong": True}])
            with mock.patch.object(MODULE, "sgdisk_partition_info", side_effect=lambda *a: next(answers)(*a)), self.assertRaises(RuntimeError):
                MODULE.resize_gpt_partition(str(self.image), "1", 40 * GIB)
            self.assertEqual(real(str(self.image), 1), before)
            with mock.patch.object(MODULE.subprocess, "run", side_effect=lambda args, **kw: REAL_RUN(args, **kw) if args[0] == "sgdisk" else None):
                MODULE.resize_gpt_partition(str(self.image), "1", 40 * GIB)
        self.assertEqual(MODULE.sgdisk_partition_info(str(self.image), 1), {**before, "last_sector": 2049 + 40 * GIB // 512 - 1})


class NothingIsForcedTest(unittest.TestCase):
    def setUp(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("check_other_systems", ROOT / "scripts/check-installer-other-systems.py")
        self.check = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.check)

    def found(self, text, name="x.py"):
        return self.check.problems_in(text, name)

    def test_the_commands_of_the_old_installer_are_refused(self):
        for line in ('run(["ntfsresize", "--force", "--size", str(n), d])', 'run(["ntfsresize", "-f", d])', 'run(["e2fsck", "-f", "-y", d])',
                     'run(["e2fsck", "-f", d])', 'run(["resize2fs", "-f", d])', 'run(["btrfs", "check", "--repair", d])', 'run(["ntfsfix", d])',
                     'run(["mount", "-o", "remove_hiberfile", d])', 'run(["ntfs-3g", "-o", "rw,force", d])', 'run(["mkfs.ext4", "-F", d])',
                     'run(["/usr/bin/ntfsresize", *["--force"], d])', 'run(["ntfsresize", d], input="y\\n")'):
            self.assertTrue(self.found(line), line)
        for line in ("ntfsresize --force /dev/x", "if ! e2fsck -y /dev/x; then", "mount -o remove_hiberfile /dev/x /y"):
            self.assertTrue(self.found("#!/bin/bash\n" + line, "x"), line)

    def test_reading_and_a_stated_reason_pass(self):
        for line in ('run(["e2fsck", "-f", "-n", d])', 'run(["ntfsresize", "--check", d])', 'run(["btrfs", "check", "--readonly", d])',
                     'run(["mkfs.vfat", "-F32", d])', 'run(["mount", "-o", "ro,noload", d])', 'run(["sync", "-f", d])',
                     '# foreign-fs: this program has just made the partition\nrun(["mkfs.btrfs", "-f", d])'):
            self.assertEqual(self.found(line), [], line)
        self.assertTrue(self.found('# foreign-fs: ok\nrun(["mkfs.btrfs", "-f", d])'))

    def test_the_tree_passes(self):
        self.assertEqual(self.check.main(), 0)


class TestDiskScriptTest(unittest.TestCase):
    def test_it_refuses_a_real_computer_before_it_looks_at_any_device(self):
        with tempfile.TemporaryDirectory() as folder:
            stub = pathlib.Path(folder) / "systemd-detect-virt"
            stub.write_text("#!/bin/sh\nexit 1\n")
            stub.chmod(0o755)
            for words in (("make", "/nonexistent/disk", "fits"), ("check", "/nonexistent/disk")):
                done = subprocess.run(["bash", str(ROOT / "scripts/test/windows-test-disk.sh"), *words], capture_output=True, text=True,
                                      env={"PATH": f"{folder}:/usr/bin:/bin"}, check=False)
                self.assertEqual((done.returncode, done.stderr.strip()), (1, "FAIL: only inside a virtual machine"))

    def test_the_start_program_of_the_windows_like_disks_is_not_taken_for_systemd_boot(self):
        signers = ROOT / "mkosi.extra/usr/share/appmage/secureboot/start-program-signers"
        patcher = mock.patch.object(other.secureboot_keys, "RELEASE_CERTIFICATES", signers)
        patcher.start()
        self.addCleanup(patcher.stop)
        original = start_program(b"other")
        for script in ("scripts/test/windows-test-disk.sh", "scripts/build-windows-coexist-fixture.sh"):
            with self.subTest(script), tempfile.TemporaryDirectory() as folder:
                change = re.search(r"LC_ALL=C sed '([^']+)'", (ROOT / script).read_text())
                self.assertIsNotNone(change, "the program is copied as it is")
                program = pathlib.Path(folder, "EFI/Boot/bootx64.efi")
                program.parent.mkdir(parents=True)
                program.write_bytes(original)
                self.assertTrue(other.efi_loader_taken(folder, "", ours=True))
                program.write_bytes(subprocess.run(["sed", change[1]], input=original, capture_output=True, check=True, env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"}).stdout)
                self.assertEqual(program.stat().st_size, len(original))
                self.assertFalse(other.efi_loader_taken(folder, "", ours=True))


if __name__ == "__main__":
    unittest.main()
