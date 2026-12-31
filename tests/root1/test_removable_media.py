"""USB sticks, cards and external disks (project/docs/architecture/specs/removable-media.md)."""
from __future__ import annotations
import errno, json, os, pathlib, re, struct, subprocess, sys, tempfile, threading, time, unittest
from types import SimpleNamespace
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; APPMAGE = ROOT / "mkosi.extra/usr/lib/appmage"; sys.path.insert(0, str(APPMAGE))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from appmage_dbus_server import removable_media as media, removable_media_end as end  # noqa: E402
import dbus_isolation  # noqa: E402
from root1_call import Root  # noqa: E402

PATCHES = []
UID = 1000


def setUpModule(): dbus_isolation.isolate(PATCHES, dbus_isolation.fake_dbus_module())
def tearDownModule(): dbus_isolation.restore(PATCHES)


class Computer:
    """A small sysfs, /proc and /dev, and a mount table that systemd-mount and umount change."""

    def __init__(self, root):
        self.root = pathlib.Path(root)
        self.media = self.root / "media"
        self.table, self.calls, self.busy, self.refuse_rw = [], [], set(), set()
        self.file_system, self.label = {}, {}
        self.during = {}  # program -> what happens to the computer while it runs
        for folder in ("sys/class/block", "sys/dev/block", "sys/fs/btrfs", "proc/self", "dev/disk/by-diskseq"):
            (self.root / folder).mkdir(parents=True)
        (self.root / "proc/swaps").write_text("Filename Type Size Used Priority\n")
        self.disk("nvme0n1", "pci0000:00/0000:00:01.0/nvme/nvme0", 1, parts=["nvme0n1p1", "nvme0n1p2"])
        self.row("nvme0n1p2", "/var")

    def disk(self, name, where, sequence, parts=(), removable="0", kind=None):
        folder = self.root / "sys/devices" / where / "block" / name
        folder.mkdir(parents=True)
        (folder / "diskseq").write_text(f"{sequence}\n"); (folder / "removable").write_text(f"{removable}\n")
        if kind:
            (folder / "device").mkdir(); (folder / "device/type").write_text(f"{kind}\n")
        for index, child in enumerate((name, *parts)):
            place = folder if child == name else folder / child
            place.mkdir(exist_ok=True)
            if child != name:
                (place / "partition").write_text(f"{index}\n")
            (place / "dev").write_text(f"{sequence}:{index}\n"); (place / "holders").mkdir()
            (self.root / "sys/class/block" / child).symlink_to(place)
            (self.root / "sys/dev/block" / f"{sequence}:{index}").symlink_to(place)
            (self.root / "dev" / child).write_bytes(bytes(0x11000))
            (self.root / "dev/disk/by-diskseq" / (str(sequence) + (f"-part{index}" if index else ""))).symlink_to(self.root / "dev" / child)
            self.file_system[child] = "vfat"; self.label[child] = "PHOTOS"

    def stick(self, name="sdb", sequence=57, **more):
        parts = more.pop("parts", [f"{name}1"])
        self.disk(name, f"pci0000:00/0000:00:14.0/usb1/1-{sequence}/1-{sequence}:1.0/host3/target3:0:0/3:0:0:0", sequence, parts, removable=more.pop("removable", "1"), **more)

    def pull(self, name):
        for child in [path.name for path in (self.root / "sys/class/block").iterdir() if path.name.startswith(name)]:
            number = (self.root / "sys/class/block" / child / "dev").read_text().strip()
            (self.root / "sys/dev/block" / number).unlink(); (self.root / "sys/class/block" / child).unlink(); (self.root / "dev" / child).unlink()

    def swap(self, name="sdb", sequence=58):
        """The disk is pulled out and another one gets its name."""
        self.pull(name); self.stick(name, sequence)

    def format(self, name, kind, devices=1, features=(0, 0), journal=(0, 0)):
        """The first blocks of a disk: only what says on how many disks the file system lives."""
        self.file_system[name] = kind; content = bytearray(0x11000)
        if kind == "btrfs":
            content[0x10040:0x10048] = b"_BHRfS_M"; struct.pack_into("<Q", content, 0x10088, devices)
        else:
            content[0x438:0x43A] = b"\x53\xef"; struct.pack_into("<II", content, 0x45C, *features); struct.pack_into("<II", content, 0x4E0, *journal)
        (self.root / "dev" / name).write_bytes(content)

    def row(self, name, path, kind="vfat"):
        self.number = getattr(self, "number", 20) + 1
        self.table.append({"id": str(self.number), "device": (self.root / "sys/class/block" / name / "dev").read_text().strip(), "path": str(path), "type": kind, "source": str(self.root / "dev" / name)})

    def mounted(self, path): return any(row["path"] == str(path) for row in self.table)

    def run(self, command, **_options):
        self.calls.append(command)
        self.during.pop(command[0], lambda: None)()
        done = lambda code=0, out="", err="": subprocess.CompletedProcess(command, code, out, err)
        if command[0] == "lsblk":
            name = self.name(command[-1])
            return done(out=json.dumps({"blockdevices": [{"fstype": self.file_system.get(name), "label": self.label.get(name), "model": "Stick", "ro": False, "type": "part"}]}))
        if command[0] == "systemd-mount":
            name = self.name(command[-2])
            if name in self.refuse_rw and "rw" in options(command):
                return done(1)
            self.row(name, command[-1], self.file_system[name]); return done()
        if command[0] == "umount":
            if command[-1] in self.busy and "--lazy" not in command:
                return done(32, err=f"umount: {command[-1]}: target is busy.")
            self.table[:] = [row for row in self.table if row["path"] != command[-1]]
        if command[0] == "systemd-escape":
            return done(out=command[-1].strip("/").replace("/", "-") + ".mount\n")
        return done()

    @staticmethod
    def name(node): return pathlib.Path(os.path.realpath(node)).name

    def ran(self, program): return [command for command in self.calls if command[0] == program]


def options(command): return next(item for item in command if item.startswith("--options=")).split("=", 1)[1].split(",")


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.pc = pc = Computer(folder.name)
        disks = media.Disks(pc.root / "sys", pc.root / "proc", pc.root / "dev")
        disks.mounts = lambda: [dict(row) for row in pc.table]
        disks.sequence, self.locked = self.sequence, False
        self.at_screen, self.signed_in = {UID}, None  # signed_in None: whoever is at the screen
        self.service = SimpleNamespace(sender_uid=lambda _sender: UID, log=mock.Mock())
        self.ops = media.RemovableMediaOperations(self.service, disks, pc.run, present=lambda uid: uid in self.at_screen,
                                                  sessions=SimpleNamespace(read=self.sign_ins))
        self.synced, self.given, self.held = [], [], {}
        self.disks = disks
        for target, name, value in ((media, "MOUNT_ROOT", pc.media), (media, "person_only", lambda folder, uid: self.given.append((folder, uid))),
                                    (media.os.path, "ismount", pc.mounted), (self.ops, "_sync_file_system", self.synced.append),
                                    (media.pwd, "getpwuid", lambda uid: SimpleNamespace(pw_uid=uid, pw_gid=uid + 1))):
            patch = mock.patch.object(target, name, value); patch.start(); self.addCleanup(patch.stop)

    def sequence(self, handle):
        name = os.path.basename(os.readlink(f"/proc/self/fd/{handle}")).removesuffix(" (deleted)")
        return self.held.setdefault(handle, (self.pc.root / "sys/class/block" / name / "diskseq").read_text().strip())

    def sign_ins(self): return [{"uid": uid, "active": True, "locked": self.locked} for uid in (self.at_screen if self.signed_in is None else self.signed_in)]

    def run_action(self, action, volume="sdb1:57", uid=UID):
        self.held.clear(); return self.ops.run(action, volume, uid)

    def refused(self, code, action="mount", volume="sdb1:57"): self.assertEqual(self.run_action(action, volume).get("code"), code); return self.pc.ran("systemd-mount") + self.pc.ran("umount")


class Opening(Case):
    def test_the_person_owns_what_is_on_the_stick(self):
        self.pc.stick()
        answer = self.run_action("mount")
        self.assertEqual(answer["path"], str(self.pc.media / "1000/PHOTOS")); self.assertTrue(answer["ok"])
        [command] = self.pc.ran("systemd-mount")
        self.assertTrue({"uid=1000", "gid=1001", "nodev", "nosuid", "noexec", "rw", "x-systemd.device-bound=yes"} <= set(options(command)))
        self.assertIn("--type=vfat", command)
        self.assertEqual(self.given, [(self.pc.media / "1000", UID)], "the folder above lets this person in, and only them")

    def test_every_file_system_without_owners_gets_the_person(self):
        for number, kind in enumerate(("vfat", "exfat", "ntfs", "iso9660", "udf")):
            name = f"sd{chr(98 + number)}"; self.pc.stick(name, 60 + number); self.pc.file_system[f"{name}1"] = kind
            self.assertTrue(self.run_action("mount", f"{name}1:{60 + number}")["ok"])
            self.assertTrue({"uid=1000", "gid=1001"} <= set(options(self.pc.ran("systemd-mount")[-1])), kind)

    def test_opening_twice_is_one_mount(self):
        self.pc.stick(); first = self.run_action("mount")
        self.assertEqual(self.run_action("mount")["path"], first["path"]); self.assertEqual(len(self.pc.ran("systemd-mount")), 1)

    def test_a_windows_disk_that_was_not_ejected_opens_for_reading_and_says_so(self):
        self.pc.stick(); self.pc.file_system["sdb1"] = "ntfs"; self.pc.refuse_rw.add("sdb1")
        answer = self.run_action("mount")
        self.assertTrue(answer["ok"] and answer["needsRepair"]); self.assertIn("ro", options(self.pc.ran("systemd-mount")[-1]))

    def test_what_cannot_be_opened_has_a_reason(self):
        self.pc.stick()
        for kind, code in ((None, "NO_FILE_SYSTEM"), ("crypto_LUKS", "ENCRYPTED"), ("BitLocker", "ENCRYPTED"), ("hfsplus", "UNSUPPORTED")):
            self.pc.file_system["sdb1"] = kind; self.assertEqual(self.refused(code), [])

    def test_names_are_one_plain_folder(self):
        for label, name in (("My Stick", "My Stick"), ("../../etc", "etc"), ("a/b\n\x00c", "a b c"), (".hidden", "hidden"), ("", "Model"), ("படங்கள்", "படங்கள்"), ("x" * 200, "x" * 64)):
            self.assertEqual(media.folder_name(label, "Model"), name)
            self.assertNotIn("/", media.folder_name(label))
        self.assertEqual(media.folder_name("..", None), "USB")

    def test_two_sticks_with_one_name_get_two_folders(self):
        self.pc.stick(); self.pc.stick("sdc", 58)
        self.assertNotEqual(self.run_action("mount")["path"], self.run_action("mount", "sdc1:58")["path"])

    def test_a_new_linux_disk_is_given_to_the_person_a_used_one_is_not(self):
        folder = self.pc.root / "ext4"; folder.mkdir(); (folder / "lost+found").mkdir()
        account = SimpleNamespace(pw_uid=1000, pw_gid=1001)
        with mock.patch.object(media.os, "fchown") as chown, mock.patch.object(media.os, "fstat", lambda _fd: SimpleNamespace(st_uid=0)):
            self.ops._give_new_disk(folder, account); self.assertEqual(chown.call_args.args[1:], (1000, 1001))
            chown.reset_mock(); (folder / "data").write_text("x"); self.ops._give_new_disk(folder, account); chown.assert_not_called()

    def test_the_folder_above_is_for_one_person(self):
        with mock.patch.object(media.os, "setxattr") as setter:
            ACL(self.pc.media, 1000)
            _folder, name, value = setter.call_args.args
        self.assertEqual(name, "system.posix_acl_access"); self.assertEqual(struct.unpack("<I", value[:4]), (2,))
        entries = [struct.unpack("<HHI", value[at:at + 8]) for at in range(4, len(value), 8)]
        self.assertIn((0x02, 5, 1000), entries); self.assertIn((0x20, 0, 0xFFFFFFFF), entries); self.assertIn((0x04, 0, 0xFFFFFFFF), entries)


ACL = media.person_only


class OnlyPluggedInDisks(Case):
    def test_internal_disks_are_never_touched(self):
        for volume in ("nvme0n1p1:1", "nvme0n1:1"):
            for action in ("mount", "unmount", "eject"): self.assertEqual(self.refused("NOT_REMOVABLE", action, volume), [])
        self.pc.disk("mmcblk0", "platform/emmc/mmc0/mmc0:0001", 5, ["mmcblk0p1"], kind="MMC"); self.refused("NOT_REMOVABLE", volume="mmcblk0p1:5")
        self.pc.disk("mmcblk1", "platform/sd/mmc1/mmc1:0002", 6, ["mmcblk1p1"], kind="SD"); self.assertTrue(self.run_action("mount", "mmcblk1p1:6")["ok"])

    def test_the_stick_the_system_runs_from_is_never_touched(self):
        self.pc.stick(parts=["sdb1", "sdb2"]); self.pc.row("sdb2", "/")
        for volume in ("sdb1:57", "sdb:57", "sdb2:57"): self.assertEqual(self.refused("IN_USE_BY_SYSTEM", "eject", volume), [])

    def test_unlocked_raid_swap_and_pool_members_are_never_touched(self):
        self.pc.stick(); holder = self.pc.root / "sys/class/block/sdb1/holders/dm-0"; holder.mkdir()
        self.refused("IN_USE_BY_SYSTEM"); holder.rmdir()
        (self.pc.root / "proc/swaps").write_text(f"Filename\n{self.pc.root}/dev/sdb1 partition 1 0 -2\n"); self.refused("IN_USE_BY_SYSTEM")
        (self.pc.root / "proc/swaps").write_text("Filename\n")
        pool = self.pc.root / "sys/fs/btrfs/1-2-3-4-5/devices"; pool.mkdir(parents=True)
        for member in ("sdb1", "nvme0n1p2"): (pool / member).mkdir()
        self.refused("IN_USE_BY_SYSTEM")

    def test_a_request_never_reaches_the_disk_that_took_its_place(self):
        self.pc.stick(); self.pc.pull("sdb"); self.pc.stick(sequence=58)
        self.assertEqual(self.refused("GONE", "eject"), []); self.assertEqual(self.refused("GONE", volume="sdz1:9"), [])

    def test_what_only_looks_plugged_in_is_refused(self):
        for number, name in enumerate(("loop0", "nbd0", "md0", "zram0", "sr0")):
            self.pc.disk(name, f"pci/usb1/1-{number}/x{number}", 80 + number, removable="1"); self.refused("NOT_REMOVABLE", volume=f"{name}:{80 + number}")
        self.pc.disk("sdn", "platform/vhci_hcd.0/usb5/5-1/5-1:1.0/host9/target9:0:0/9:0:0:0", 90, ["sdn1"], removable="1"); self.refused("NOT_REMOVABLE", volume="sdn1:90")
        self.refused("INVALID_VOLUME", volume="dm-0:91")

    def test_only_exact_names_are_read(self):
        for volume in ("", "sdb1", "sdb1:0", "../sdb1:57", "/dev/sdb1:57", "sdb1:57 ", "sdb1:-1", "SDB1:57"): self.refused("INVALID_VOLUME", volume=volume)


class SeveralDisks(Case):
    """A file system that names further disks would make the kernel open those with root's rights."""

    def test_f2fs_is_not_opened(self):
        self.pc.stick(); self.pc.format("sdb1", "f2fs"); self.assertEqual(self.refused("UNSUPPORTED"), [])

    def test_a_btrfs_of_two_disks_is_refused_before_it_is_opened(self):
        self.pc.stick(); self.pc.format("sdb1", "btrfs", devices=2); self.assertEqual(self.refused("UNSUPPORTED"), [])

    def test_an_ext4_with_its_journal_on_another_disk_is_refused(self):
        self.pc.stick()
        for features, journal in (((0x4, 0), (0, 0x801)), ((0x4, 0), (0, 0)), ((0, 0x8), (0, 0)), ((0x4, 0), (8, 0x801))):
            self.pc.format("sdb1", "ext4", features=features, journal=journal); self.assertEqual(self.refused("UNSUPPORTED"), [], (features, journal))
        self.pc.format("sdb1", "ext4", features=(0x4, 0), journal=(8, 0))
        with mock.patch.object(self.ops, "_give_new_disk"): self.assertTrue(self.run_action("mount")["ok"])

    def test_a_pool_that_shows_another_member_once_open_is_closed_again(self):
        self.pc.stick(); self.pc.format("sdb1", "btrfs"); pool = self.pc.root / "sys/fs/btrfs/1-2-3-4-5/devices"
        def opened(*members):
            for member in members: (pool / member).mkdir(parents=True, exist_ok=True)
        with mock.patch.object(self.ops, "_give_new_disk"):
            for members in ((), ("sdb1", "nvme0n1p1")):
                self.pc.during["systemd-mount"] = lambda members=members: opened(*members)
                self.assertFalse(self.run_action("mount")["ok"], members); self.assertFalse(any(row["type"] == "btrfs" for row in self.pc.table), members)
            (pool / "nvme0n1p1").rmdir(); (pool / "sdb1").rmdir(); self.pc.during["systemd-mount"] = lambda: opened("sdb1")
            self.assertTrue(self.run_action("mount")["ok"])


class NothingStaysOpenUnchecked(Case):
    """Whatever ends a request early, no mount is left that was not looked at."""

    def slow(self, then=lambda: None):
        def times_out():
            then(); raise subprocess.TimeoutExpired("systemd-mount", media.MOUNT_TIMEOUT)
        self.pc.during["systemd-mount"] = times_out

    def test_a_disk_that_answers_too_late_is_given_up(self):
        self.pc.stick(); target = self.pc.media / "1000/PHOTOS"
        self.slow(lambda: self.pc.row("sdb1", target))
        self.assertEqual(self.run_action("mount")["code"], "FAILED"); self.assertFalse(self.pc.mounted(target)); self.assertFalse(target.exists())
        [stopped] = self.pc.ran("systemctl"); self.assertEqual(stopped[1], "stop"); self.assertTrue(stopped[-1].endswith("1000-PHOTOS.mount"))

    def test_a_mount_that_comes_up_after_the_request_is_checked_by_the_next_one(self):
        self.pc.stick(); self.pc.format("sdb1", "btrfs"); self.slow(); self.assertEqual(self.run_action("mount")["code"], "FAILED")
        place = self.pc.media / "1000/PHOTOS"; place.mkdir(exist_ok=True); self.pc.row("sdb1", place, "btrfs"); pool = self.pc.root / "sys/fs/btrfs/1-2-3-4-5/devices"
        for member in ("sdb1", "sdb"): (pool / member).mkdir(parents=True)
        self.assertTrue(self.run_action("mount")["ok"]); self.assertEqual(len(self.pc.ran("systemd-mount")), 1)
        (pool / "sdb").rmdir(); (pool / "sdb1").rmdir()  # the kernel no longer says who its members are
        with mock.patch.object(self.disks, "assert_unused_by_system"): self.assertEqual(self.run_action("mount")["code"], "UNSUPPORTED")
        self.assertFalse(any(row["type"] == "btrfs" for row in self.pc.table))

    def test_an_error_while_its_members_are_read_leaves_nothing_open(self):
        self.pc.stick(); self.pc.format("sdb1", "btrfs")
        with mock.patch.object(self.disks, "pool_is_only", side_effect=FileNotFoundError(errno.ENOENT, "x")): self.assertEqual(self.run_action("mount")["code"], "FAILED")
        self.assertFalse(any(row["type"] == "btrfs" for row in self.pc.table)); self.assertFalse((self.pc.media / "1000/PHOTOS").exists())

    def test_a_program_that_does_not_end_changes_neither_the_answer_nor_the_rest(self):
        self.pc.stick()
        def hangs(): raise subprocess.TimeoutExpired("systemctl", 1)
        self.slow(lambda: self.pc.row("sdb1", self.pc.media / "1000/PHOTOS")); self.pc.during["systemctl"] = hangs
        self.assertEqual(self.run_action("mount")["code"], "FAILED"); self.assertFalse(self.pc.mounted(self.pc.media / "1000/PHOTOS")); self.assertEqual(self.ops._working, set())


class AnotherDiskTakesTheName(Case):
    def test_while_it_is_read_nothing_is_opened(self):
        self.pc.stick(); self.pc.during["lsblk"] = self.pc.swap
        self.assertEqual(self.refused("GONE"), [])

    def test_while_the_last_accounts_data_is_written_out_nothing_is_opened(self):
        self.pc.stick(); self.run_action("mount"); self.pc.calls.clear(); self.at_screen = {1001}; self.pc.during["umount"] = self.pc.swap
        self.assertEqual(self.run_action("mount", uid=1001)["code"], "GONE"); self.assertEqual(self.pc.ran("systemd-mount"), [])

    def test_while_it_is_opened_the_mount_is_given_up(self):
        self.pc.stick(); self.pc.during["systemd-mount"] = self.pc.swap
        self.assertEqual(self.run_action("mount")["code"], "GONE"); self.assertEqual([row["path"] for row in self.pc.table], ["/var"])

    def test_before_safe_is_said_and_before_it_is_switched_off(self):
        self.pc.stick(removable="0"); self.run_action("mount")
        for at in ("umount", "confirm"):
            confirmed = lambda _name: None
            if at == "umount": self.pc.during["umount"] = lambda: (self.pc.pull("sdb"), self.pc.stick("sdb", 58, removable="0"))
            else: confirmed = lambda name: name == "sdb" and (self.pc.pull("sdb"), self.pc.stick("sdb", 59, removable="0"))
            with mock.patch.object(self.ops, "_confirm_written", confirmed): answer = self.run_action("eject", "sdb:57" if at == "umount" else "sdb:58")
            self.assertEqual(answer, {"ok": False, "code": "GONE"}, at); self.assertEqual(self.pc.ran("udisksctl"), [])

    def test_programs_get_the_disk_by_its_number(self):
        self.pc.stick(); self.run_action("mount")
        self.assertTrue(self.pc.ran("lsblk")[0][-1].endswith("/dev/disk/by-diskseq/57-part1")); self.assertTrue(self.pc.ran("systemd-mount")[0][-2].endswith("/dev/disk/by-diskseq/57-part1"))

    def test_the_mark_is_taken_before_the_disk_is_checked(self):
        self.pc.stick(); real = self.disks.resolve
        with mock.patch.object(self.disks, "resolve", lambda volume: (self.assertIn("sdb", self.ops._working), real(volume))[1]): self.assertTrue(self.run_action("mount")["ok"])
        self.assertEqual(self.ops._working, set())


class OtherPeoplesMounts(Case):
    """Any account can mount something of its own and give it any source text and any name."""

    def fuse(self, path): self.pc.table.append({"id": "99", "device": "0:77", "path": path, "type": "fuse.anything", "source": str(self.pc.root / "dev/sdb1")})

    def test_a_mount_that_claims_to_be_the_stick_blocks_nothing(self):
        self.pc.stick(); self.fuse("/home/someone/x")
        self.assertTrue(self.run_action("mount")["ok"])
        with mock.patch.object(self.ops, "_confirm_written"): self.assertTrue(self.run_action("eject")["safeToRemove"])
        self.assertTrue(self.pc.mounted("/home/someone/x"))

    def test_a_mount_inside_the_stick_is_never_unmounted_by_root(self):
        self.pc.stick(); path = self.run_action("mount")["path"]; self.fuse(f"{path}/inside"); self.pc.busy.add(path)
        self.assertEqual(self.run_action("eject")["code"], "BUSY")
        self.run_action("tidy", "-"); self.assertNotIn(f"{path}/inside", [command[-1] for command in self.pc.ran("umount")])

    def test_a_mount_over_the_open_stick_is_never_taken_for_it(self):
        self.pc.stick(); path = self.run_action("mount")["path"]; self.fuse(path)
        self.assertEqual(self.run_action("eject")["code"], "BUSY"); self.assertEqual(self.synced, []); self.assertEqual(self.pc.ran("umount"), [])
        self.pc.table.pop()
        with mock.patch.object(self.ops, "_confirm_written"): self.assertTrue(self.run_action("eject")["safeToRemove"])

    def test_only_a_mount_that_is_still_the_same_is_unmounted(self):
        self.pc.stick(); path = self.run_action("mount")["path"]
        with mock.patch.object(self.ops, "_sync_file_system", lambda _path: self.pc.table[-1].update(device="9:9")), mock.patch.object(self.ops, "_confirm_written"):
            self.run_action("eject")
        self.assertEqual(self.pc.ran("umount"), []); self.assertTrue(self.pc.mounted(path))

    def test_names_that_are_not_text_break_nothing(self):
        lines = [b"30 1 0:77 / /home/a/\xff rw - fuse x rw", b"31 1 0:78 / /home/a/\x0cb\xe2\x80\xa8c rw - fuse x rw", b"32 1 57:1 / /srv/a\\040b rw - vfat /dev/sdb1 rw", b""]
        (self.pc.root / "proc/self/mountinfo").write_bytes(b"\n".join(lines))
        rows = media.Disks(self.pc.root / "sys", self.pc.root / "proc", self.pc.root / "dev").mounts()
        self.assertEqual([row["device"] for row in rows], ["0:77", "0:78", "57:1"]); self.assertEqual(rows[2]["path"], "/srv/a b"); self.assertIn("\x0c", rows[1]["path"])

    def test_a_program_with_such_a_name_is_still_named(self):
        process = self.pc.root / "proc/42"; (process / "fd").mkdir(parents=True); (process / "comm").write_bytes(b"a\xffb\n"); (process / "maps").write_bytes(b"\xff /stick/x\n")
        names, others = self.disks.programs_using("/stick", os.getuid())
        self.assertEqual((names, others), (["a?b"], False)); json.dumps(names).encode()

    def test_whatever_goes_wrong_is_an_answer(self):
        self.pc.stick()
        with mock.patch.object(self.disks, "facts", side_effect=UnicodeDecodeError("utf-8", b"", 0, 1, "x")): self.assertEqual(self.run_action("mount")["code"], "FAILED")
        self.assertEqual(self.ops._working, set())


class SameLabel(Case):
    def test_two_disks_opened_at_the_same_moment_get_two_folders(self):
        self.pc.stick(); self.pc.stick("sdc", 58); first, answers = threading.Event(), {}
        real = self.ops._systemd_mount
        def slow(*args):
            if not first.is_set(): first.set(); time.sleep(0.3)  # the other request arrives while the first folder is still empty
            return real(*args)
        with mock.patch.object(self.ops, "_systemd_mount", slow):
            threads = [threading.Thread(target=lambda volume=volume: answers.update({volume: self.ops.run("mount", volume, UID)})) for volume in ("sdb1:57", "sdc1:58")]
            threads[0].start(); first.wait(5); threads[1].start()
            for thread in threads: thread.join(10)
        self.assertEqual(len({answer["path"] for answer in answers.values()}), 2, answers)


class SignIns(unittest.TestCase):
    """What logind says. Only a complete answer without the account means that it has gone."""

    def read(self, sessions, fails=()):
        def interface(target, _name): return target
        def target(_service, path):
            if path == "/org/freedesktop/login1": return SimpleNamespace(ListSessions=lambda timeout: sessions)
            if path in fails: raise media.dbus.exceptions.DBusException("no answer")
            return SimpleNamespace(GetAll=lambda _interface, timeout: {"Class": "manager" if path.startswith("m") else "user", "Active": True, **({} if path == "s9" else {"LockedHint": path == "s3"})})
        with mock.patch.object(media.dbus, "Interface", interface, create=True):
            return media.Sessions(SimpleNamespace(bus=SimpleNamespace(get_object=target))).read()

    def test_answers(self):
        self.assertEqual(self.read([("1", 1000, "a", "seat0", "s1"), ("2", 1001, "b", "", "m2")]), [{"uid": 1000, "active": True, "locked": False}])
        self.assertEqual([item["locked"] for item in self.read([("3", 1000, "a", "seat0", "s3"), ("9", 1000, "a", "seat0", "s9")])], [True, None])
        self.assertIsNone(self.read([("1", 1000, "a", "seat0", "s1")], fails={"s1"}), "one that cannot be read makes the whole answer unknown")


class Ejecting(Case):
    def setUp(self):
        super().setUp(); self.pc.stick(parts=["sdb1", "sdb2"]); self.confirmed = []
        self.path = self.run_action("mount")["path"]
        patch = mock.patch.object(self.ops, "_confirm_written", self.confirmed.append); patch.start(); self.addCleanup(patch.stop)

    def test_safe_only_after_the_flush_the_unmount_and_the_disks_own_word(self):
        self.run_action("mount", "sdb2:57")
        answer = self.run_action("eject")
        self.assertEqual((answer["ok"], answer["safeToRemove"], answer["closed"]), (True, True, 2), "every part of the disk is closed")
        self.assertEqual(len(self.synced), 2); self.assertEqual(self.confirmed, ["sdb2", "sdb1", "sdb"])
        self.assertFalse(any("--lazy" in command for command in self.pc.ran("umount")))
        self.assertEqual(self.pc.ran("udisksctl"), [], "a stick is not switched off")
        self.assertFalse(os.path.exists(self.path))

    def test_a_program_that_uses_it_keeps_it_mounted_and_is_named(self):
        self.pc.busy.add(self.path)
        with mock.patch.object(self.disks, "programs_using", return_value=(["mpv"], False)): answer = self.run_action("eject")
        self.assertEqual(answer, {"ok": False, "code": "BUSY", "programs": ["mpv"], "otherAccounts": False}); self.assertTrue(self.pc.mounted(self.path))

    def test_a_write_error_is_never_called_safe(self):
        def fails(_path): raise media.Refused("WRITE_FAILED", errno="EIO")
        with mock.patch.object(self.ops, "_sync_file_system", fails): answer = self.run_action("eject")
        self.assertEqual(answer["code"], "WRITE_FAILED"); self.assertNotIn("safeToRemove", answer); self.assertEqual(self.pc.ran("umount"), [])

    def test_the_disks_own_answer_counts(self):
        for error, code in ((errno.EBUSY, "BUSY"), (errno.EIO, "WRITE_FAILED")):
            real = media.RemovableMediaOperations._confirm_written
            with mock.patch.object(media.os, "open", side_effect=OSError(error, "x")), self.assertRaises(media.Refused) as caught: real(self.ops, "sdb")
            self.assertEqual(caught.exception.answer["code"], code)
        with mock.patch.object(media.os, "open", return_value=99), mock.patch.object(media.os, "close"), \
                mock.patch.object(media.os, "fsync", side_effect=OSError(errno.EIO, "x")), self.assertRaises(media.Refused) as caught:
            real(self.ops, "sdb")
        self.assertEqual(caught.exception.answer["code"], "WRITE_FAILED")

    def test_another_accounts_open_disk(self):
        self.at_screen = {UID, 1001}
        self.assertEqual(self.run_action("eject", uid=1001)["code"], "OTHER_ACCOUNT"); self.assertTrue(self.pc.mounted(self.path))
        self.at_screen = {1001}
        for unknown in (None, "elsewhere"):
            self.ops.sessions.read = (lambda: None) if unknown is None else (lambda: [{"uid": UID}, {"uid": 1001}])
            self.assertEqual(self.run_action("mount", uid=1001)["code"], "OTHER_ACCOUNT", "no answer, or signed in elsewhere, is not gone")
            self.assertTrue(self.pc.mounted(self.path)); self.assertEqual(self.pc.ran("umount"), [])
        self.ops.sessions.read = self.sign_ins
        self.assertTrue(self.run_action("mount", uid=1001)["path"].startswith(str(self.pc.media / "1001"))); self.assertFalse(self.pc.mounted(self.path))

    def test_an_external_hard_disk_is_switched_off_unless_another_is_behind_the_same_plug(self):
        self.pc.stick("sdc", 70, removable="0")
        self.assertTrue(self.run_action("eject", "sdc:70")["poweredOff"])
        twin = self.pc.root / "sys/devices/pci0000:00/0000:00:14.0/usb1/1-70/1-70:1.0/host3/target3:0:0/3:0:0:1/block/sdd"
        twin.mkdir(parents=True); (self.pc.root / "sys/class/block/sdd").symlink_to(twin)
        self.assertFalse(self.run_action("eject", "sdc:70")["poweredOff"])

    def test_one_request_per_disk_at_a_time(self):
        self.ops._working.add("sdb"); self.assertEqual(self.run_action("eject")["code"], "WORKING"); self.assertIn("sdb", self.ops._working)

    def test_a_pulled_out_stick_leaves_nothing(self):
        self.pc.pull("sdb")
        self.assertEqual(self.run_action("tidy", "-"), {"ok": True, "removed": 1}); self.assertFalse(self.pc.mounted(self.path)); self.assertFalse(os.path.exists(self.path))


class Authorization(Case):
    def ask(self, root, action="mount"):
        self.pc.stick(); root.log = mock.Mock(); self.ops.service = root
        return json.loads(root.call("RemovableMedia", self.ops.begin, action, "sdb1:57")())

    def test_the_person_at_the_screen_needs_no_password(self):
        root = Root(admin=False); self.assertTrue(self.ask(root)["ok"]); self.assertEqual(root.asked, [("org.appmage.media.removable", True)])

    def test_the_live_session_has_an_account_with_a_system_number(self):
        self.at_screen = {947}; self.assertTrue(self.ask(Root(uid=947, admin=False))["ok"]); self.assertTrue(self.pc.mounted(self.pc.media / "947/PHOTOS"))

    def test_nothing_opens_behind_a_locked_screen_and_an_eject_still_works(self):
        self.pc.stick(); root = self.ops.service = Root(admin=False); root.log = mock.Mock()
        ask = lambda action: json.loads(root.call("RemovableMedia", self.ops.begin, action, "sdb1:57")())
        for self.locked, read in ((True, self.sign_ins), (None, self.sign_ins), (False, lambda: None)):
            self.ops.sessions.read = read
            self.assertEqual(ask("mount"), {"ok": False, "code": "LOCKED"}, self.locked); self.assertEqual(self.pc.calls, [])
        with mock.patch.object(self.ops, "_confirm_written"): self.assertTrue(ask("eject")["safeToRemove"])
        self.ops.sessions.read = self.sign_ins; self.assertTrue(ask("mount")["ok"])

    def test_everyone_else_is_refused(self):
        errors = (media.dbus.exceptions.DBusException, __import__("appmage_dbus_server.authorization", fromlist=["dbus"]).dbus.exceptions.DBusException)
        self.pc.stick("sdy", 90)
        for root in (Root(agent=False), Root(polkit=False), Root(uid=1001), Root(uid=0)):
            root.log = mock.Mock(); self.ops.service = root
            with self.assertRaises(errors): root.call("RemovableMedia", self.ops.begin, "mount", "sdy1:90")
        self.assertEqual(self.pc.ran("systemd-mount"), [])

    def test_the_action_is_closed_to_everyone_but_the_agent(self):
        policy = (ROOT / "mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy").read_text()
        action = policy.split('<action id="org.appmage.media.removable">')[1].split("</action>")[0]
        self.assertEqual(re.findall(r"<allow_\w+>(\w+)<", action), ["no", "no", "no"])
        self.assertIn('action.id === "org.appmage.media.removable"', (ROOT / "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules").read_text())


class AfterTheLastSignOut(Case):
    def setUp(self):
        super().setUp(); self.later, self.work = [], []
        self.end = end.DisksLeftOpen(self.ops, later=lambda seconds, work: self.later.append((seconds, work)), start=self.work.append)

    def open(self):
        self.pc.stick(); self.pc.stick("sdc", 58); self.assertTrue(self.run_action("mount")["ok"]); self.assertTrue(self.run_action("mount", "sdc1:58")["ok"])

    def do(self):
        while self.work: self.work.pop(0)()

    def test_the_disks_are_written_out_and_closed(self):
        self.open(); self.signed_in = []; self.end.look("5", "/session/5"); self.end.look()
        self.assertEqual(len(self.work), 1, "one at a time, and never on the bus thread"); self.assertEqual(self.pc.ran("umount"), [])
        self.do(); self.assertFalse(any(media.own_place(row["path"]) for row in self.pc.table)); self.assertEqual(len(self.synced), 2)
        self.assertFalse(any("--lazy" in command for command in self.pc.ran("umount"))); self.assertEqual(self.later, []); self.assertEqual(self.ops._working, set())

    def test_the_clean_up_waits_for_someone_who_signs_in_again_and_opens_a_disk(self):
        held = []; tidy = self.ops.tidy
        self.ops.tidy = lambda uid: (held.append(self.ops._folder_lock(uid).locked()), tidy(uid))[1]
        self.assertEqual(self.end.close(UID), []); self.assertEqual(held, [True]); self.assertFalse(self.ops._folder_lock(UID).locked())

    def test_someone_who_is_signed_in_or_whose_state_is_not_known_keeps_them(self):
        self.open()
        for self.signed_in in ([UID], [UID, 1001]): self.end.look()
        self.ops.sessions.read = lambda: None; self.end.look()
        self.assertEqual(self.work, []); self.assertEqual(self.pc.ran("umount"), [])

    def test_one_that_is_still_in_use_is_tried_again_and_never_forced(self):
        self.open(); self.signed_in = []; path = str(self.pc.media / "1000/PHOTOS"); self.pc.busy.add(path)
        self.end.look(); self.do(); self.assertEqual([row["path"] for row in self.pc.table if media.own_place(row["path"])], [path])
        [(seconds, again)] = self.later; self.assertLess(seconds, 10); self.later.clear()
        self.signed_in = [UID]; again(); self.assertEqual(self.work, [], "back again: the disk is theirs")
        self.signed_in = []; self.pc.busy.clear(); again(); self.do(); self.assertFalse(self.pc.mounted(path)); self.assertEqual(self.later, [])

    def test_a_disk_that_stays_in_use_is_not_tried_for_ever(self):
        self.open(); self.signed_in = []; self.pc.busy.add(str(self.pc.media / "1000/PHOTOS")); self.end.look(); self.do()
        for _ in range(20):
            if self.later: self.later.pop()[1](); self.do()
        self.assertEqual(self.later, []); self.assertEqual(len([1 for command in self.pc.ran("umount") if command[-1].endswith("/PHOTOS")]), len(end.AGAIN) + 1)

    def test_logind_itself_must_say_it(self):
        bus = mock.Mock(); self.end.watch(bus); [call] = bus.add_signal_receiver.call_args_list
        self.assertEqual(call.kwargs["bus_name"], "org.freedesktop.login1"); self.assertEqual(call.kwargs["signal_name"], "SessionRemoved"); self.assertEqual(len(self.later), 1)

    def test_an_account_goes_only_when_its_disks_are_closed(self):
        self.open(); path = str(self.pc.media / "1000/PHOTOS"); go = threading.Event()
        self.pc.busy.add(path); self.assertIn("in use", end.close_for_removal(UID, media=self.ops)); self.pc.busy.clear()
        with mock.patch.object(self.ops, "_sync_file_system", lambda _row: go.wait(20)):
            began = time.monotonic(); self.assertIn("still being written", end.close_for_removal(UID, media=self.ops, wait=.1)); self.assertLess(time.monotonic() - began, 5)
            go.set()
            for _ in range(200):
                if not self.pc.mounted(path) and not self.ops._working: break
                time.sleep(.01)
        self.assertEqual(end.close_for_removal(UID, media=self.ops), ""); self.assertFalse((self.pc.media / "1000").exists())
        self.assertEqual(end.close_for_removal(1001, media=self.ops), "")


REAL = """
import json, os, subprocess, sys, types
sys.path.insert(0, sys.argv[1]); sys.modules["dbus"] = types.ModuleType("dbus")
from appmage_dbus_server import removable_media as media
base = sys.argv[2]; media.MOUNT_ROOT = media.pathlib.Path(base)
folder = f"{base}/0/MY STICK"; os.makedirs(folder)
subprocess.run(["mount", "-t", "tmpfs", "stick", folder], check=True)
service = types.SimpleNamespace(log=types.SimpleNamespace(event=lambda *a, **k: None))
ops = media.RemovableMediaOperations(service, present=lambda uid: True)
seen = [row for row in ops.disks.mounts() if row["path"] == folder]
program = subprocess.Popen(["sleep", "60"], cwd=folder)
try: ops._flush_and_unmount(seen[0], os.getuid()); busy = None
except media.Refused as refused: busy = refused.answer
still = os.path.ismount(folder); program.kill(); program.wait()
subprocess.run(["mount", "-t", "tmpfs", "over", folder], check=True)  # something of the person's own over the open disk
try: ops._sync_file_system(seen[0]); over = None
except media.Refused as refused: over = refused.answer["code"]
ops._flush_and_unmount(seen[0], os.getuid()); layers = [row["source"] for row in ops.disks.mounts() if row["path"] == folder]
subprocess.run(["umount", folder], check=True)
ops._flush_and_unmount(seen[0], os.getuid())
print(json.dumps({"seen": len(seen), "busy": busy, "still": still, "over": over, "layers": layers, "after": os.path.exists(folder)}))
"""


class RealKernel(unittest.TestCase):
    """A real mount in a private namespace: what umount says when a program holds it, and that nothing is forced."""

    def test_a_busy_mount_stays_and_a_free_one_goes(self):
        if subprocess.run(["unshare", "-Urm", "mount", "-t", "tmpfs", "x", "/mnt"], capture_output=True).returncode:
            self.fail("This check needs a private mount namespace (unshare -Urm); without it nothing here shows what the kernel really does.")
        with tempfile.TemporaryDirectory() as base:
            done = subprocess.run(["unshare", "-Urm", sys.executable, "-c", REAL, str(APPMAGE), base], capture_output=True, text=True, timeout=60)
            self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), {"seen": 1, "busy": {"ok": False, "code": "BUSY", "programs": ["sleep"], "otherAccounts": False}, "still": True, "over": "BUSY", "layers": ["stick", "over"], "after": False})


if __name__ == "__main__":
    unittest.main()
