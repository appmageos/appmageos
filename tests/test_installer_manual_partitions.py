"""Choosing partitions yourself (installer-manual-partitioning.md): the plan, and the table write.

Every test works on a sparse disk image file. The table is made with sgdisk and read back with sfdisk
as well, so the installer's own reader and writer are never the only witnesses."""
import errno
import hashlib
import json
import os
import pathlib
import random
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/lib/appmage"))
import appmage_manual_partitions as manual  # noqa: E402

MIB, GIB = 1024**2, 1024**3
ROOT_LABEL = re.compile(r"^(root-x86-64|AppMageOS_.+)$")
LINUX, WINDOWS, LUKS = manual.LINUX_DATA, manual.WINDOWS_DATA, "ca7d7ccb-63ed-4c53-861c-1742536059cc"
NEEDED = manual.Needed(
    fixed=(("root", 10 * GIB), ("root-verity", 128 * MIB), ("root-b", 10 * GIB), ("root-b-verity", 128 * MIB), ("xbootldr", GIB)),
    var_bytes=15 * GIB, esp_bytes=512 * MIB, esp_free_bytes=8 * MIB)
# number, start and size in MiB, type, name
DRIVE = (
    (1, 1, 100, manual.ESP, "EFI system partition"),
    (2, 101, 16, "e3c9e316-0b5c-4db8-817d-f92df00215ae", "Microsoft reserved partition"),
    (3, 120, 24, WINDOWS, "Basic data partition"),
    (4, 144, 50 * 1024, LINUX, "old linux"),
    (6, 144 + 50 * 1024, 12, LUKS, "secret"),
    (7, 160 + 50 * 1024, 200, LINUX, "photos"),
)
ESP_FREE = {"number": 1, "freeBytes": 40 * MIB, "loaderTaken": False}


@unittest.skipUnless(shutil.which("sgdisk") and shutil.which("sfdisk"), "needs sgdisk and sfdisk")
class Image(unittest.TestCase):
    size = 100 * GIB
    layout = DRIVE

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = str(pathlib.Path(directory.name) / "drive.img")
        with open(self.path, "wb") as handle:
            handle.truncate(self.size)
        self.sgdisk("-o", *(arg for n, start, size, kind, name in self.layout
                            for arg in (f"-n{n}:{start}M:+{size}M", f"-t{n}:{kind}", f"-c{n}:{name}")))
        rng = random.Random(1)
        with open(self.path, "r+b") as handle:
            for _n, start, size, _kind, _name in self.layout:
                handle.seek(start * MIB)
                handle.write(rng.randbytes(MIB))
                handle.seek((start + size - 1) * MIB)
                handle.write(rng.randbytes(MIB))

    def sgdisk(self, *args):
        subprocess.run(["sgdisk", *args, self.path], check=True, capture_output=True)

    def plan(self, choices, contents=None, esp=ESP_FREE, needed=NEEDED, **more):
        table = manual.read_table(self.path, 512)
        rows = manual.rows(table, contents or {}, ROOT_LABEL)
        return table, manual.make_plan(table, rows, choices, needed, esp=esp, **more)

    def codes(self, plan):
        return [problem["code"] for problem in plan["problems"]]

    def content(self, part):
        """Checksum of everything inside a partition (small ones; the start and end of a big one)."""
        digest, size = hashlib.sha256(), (part["last"] - part["first"] + 1) * 512
        with open(self.path, "rb") as handle:
            for begin in ([0] if size <= 256 * MIB else [0, size - 32 * MIB]):
                handle.seek(part["first"] * 512 + begin)
                digest.update(handle.read(min(size, 256 * MIB) if size <= 256 * MIB else 32 * MIB))
        return digest.hexdigest()

    def sfdisk(self):
        out = subprocess.run(["sfdisk", "--json", self.path], check=True, capture_output=True, text=True).stdout
        found = json.loads(out)["partitiontable"]["partitions"]
        return {int(re.search(r"(\d+)$", p["node"]).group(1)): p for p in found}


class RowsTest(Image):
    def test_partitions_and_free_space_in_the_order_they_lie(self):
        table = manual.read_table(self.path, 512)
        rows = manual.rows(table, {4: {"fstype": "ext4", "system": "Example Linux", "usedBytes": 5}}, ROOT_LABEL)
        self.assertEqual([r["id"] for r in rows][:6], ["p1", "p2", "p3", "p4", "p6", "p7"])
        self.assertEqual(rows[6]["kind"], "free")
        self.assertEqual(len(rows), 7, "the 3 and 4 MiB gaps are not offered as space")
        self.assertEqual(rows[0]["choices"], ["keep"], "an EFI partition is always kept")
        self.assertEqual(rows[1]["choices"], ["keep", "use"], "16 MiB is too small for a file system of its own")
        self.assertEqual(rows[3]["choices"], ["keep", "use", "format-ext4", "format-exfat"])
        self.assertEqual((rows[3]["system"], rows[3]["usedBytes"]), ("Example Linux", 5))
        self.assertIsNone(rows[5]["fstype"], "content that can't be read is unknown, never called empty")

    def test_the_table_agrees_with_sfdisk(self):
        entries = {e.number: e for e in manual.read_table(self.path, 512).entries}
        for number, seen in self.sfdisk().items():
            self.assertEqual((entries[number].first, entries[number].last - entries[number].first + 1), (seen["start"], seen["size"]))
            self.assertEqual((entries[number].type.upper(), entries[number].uuid.upper()), (seen["type"], seen["uuid"]))


class PlanTest(Image):
    def test_use_a_partition_and_keep_the_rest(self):
        _table, plan = self.plan({"p4": "use"}, {3: {"fstype": "ntfs", "system": "Windows"}, 4: {"system": "Example Linux"}})
        self.assertEqual(plan["problems"], [])
        self.assertEqual([r["number"] for r in plan["erased"]], [4])
        self.assertEqual([r["number"] for r in plan["kept"]], [1, 2, 3, 6, 7])
        self.assertEqual([m["role"] for m in plan["made"]], ["root", "root-verity", "root-b", "root-b-verity", "xbootldr", "var"])
        self.assertEqual([n["code"] for n in plan["notices"]], ["SYSTEM_WILL_NOT_START"])
        old = plan["erased"][0]
        for part in plan["made"]:
            self.assertTrue(old["first"] <= part["first"] <= part["last"] <= old["last"], part)
            self.assertEqual(part["first"] % 2048, 0)
        parts = sorted(plan["made"], key=lambda m: m["first"])
        for before, after in zip(parts, parts[1:]):
            self.assertLess(before["last"], after["first"])
        self.assertEqual(plan["made"][-1]["sizeBytes"], 50 * GIB - (21 * GIB + 256 * MIB), "the rest is for the person's files")
        self.assertTrue(all(m["number"] > 7 for m in plan["made"]))

    def test_nothing_to_erase(self):
        table = manual.read_table(self.path, 512)
        free = manual.rows(table, {}, ROOT_LABEL)[-1]["id"]
        _table, plan = self.plan({free: "use"})
        self.assertEqual((plan["problems"], plan["erased"]), ([], []))

    def test_everything_kept_says_how_much_space_is_missing(self):
        _table, plan = self.plan({})
        self.assertEqual(self.codes(plan), ["SPACE_TOO_SMALL"])
        self.assertEqual(plan["problems"][0]["missingBytes"], 36 * GIB + 256 * MIB)

    def test_format_keeps_place_and_size_with_a_new_identity(self):
        _table, plan = self.plan({"p4": "use", "p7": "format-exfat"})
        made = plan["made"][0]
        row = next(r for r in plan["erased"] if r["number"] == 7)
        self.assertEqual((made["number"], made["first"], made["last"], made["format"], made["type"]), (7, row["first"], row["last"], "exfat", WINDOWS))
        self.assertNotEqual(made["uuid"], row["uuid"])

    def test_neighbours_are_one_piece_and_the_rest_stays_whole(self):
        self.sgdisk("-Z")
        self.sgdisk("-o", "-n1:1M:+512M", f"-t1:{manual.ESP}", "-n2:513M:+12G", "-n3:0:+12G", "-n4:0:+1G", "-n5:0:+18G")
        _t, plan = self.plan({"p2": "use", "p3": "use", "p5": "use"})
        self.assertEqual(plan["problems"], [], "both system copies fit only in p2 and p3 taken together")
        var, kept = plan["made"][-1], next(r for r in plan["kept"] if r["number"] == 4)
        self.assertGreater(var["first"], kept["last"])
        self.assertEqual(self.codes(self.plan({"p2": "use", "p5": "use"})[1]), ["SPACE_TOO_SMALL"])

    def test_enough_space_in_pieces_that_are_too_small(self):
        self.sgdisk("-Z")
        self.sgdisk("-o", "-n1:1M:+512M", f"-t1:{manual.ESP}", *(a for i in range(2, 12) for a in (
            f"-n{i}:0:+{'9G' if i % 2 == 0 else '100M'}",)))
        _t, plan = self.plan({f"p{i}": "use" for i in range(2, 12, 2)})
        self.assertEqual(self.codes(plan), ["SPACE_IN_PIECES"])

    def test_no_efi_partition_makes_one(self):
        self.sgdisk("-d1")
        _t, plan = self.plan({"p4": "use"}, esp=None)
        self.assertEqual(plan["problems"], [])
        esp = next(m for m in plan["made"] if m["role"] == "esp")
        self.assertEqual((esp["sizeBytes"], esp["type"], plan["esp"]), (512 * MIB, manual.ESP, None))

    def test_an_efi_partition_without_room_or_with_the_same_loader_is_refused(self):
        self.assertEqual(self.codes(self.plan({"p4": "use"}, esp={"number": 1, "freeBytes": MIB, "loaderTaken": True})[1]), ["EFI_PARTITION_FULL", "EFI_LOADER_TAKEN"])
        self.assertEqual(self.codes(self.plan({"p4": "use"}, esp={"number": 1, "freeBytes": None, "loaderTaken": False})[1]), ["EFI_PARTITION_FULL"])

    def test_with_two_efi_partitions_the_one_that_was_looked_at_is_the_one_written(self):
        """Number and place on the drive differ: number 3 lies first."""
        self.sgdisk("-Z")
        self.sgdisk("-o", "-n3:1M:+100M", f"-t3:{manual.ESP}", "-n2:200M:+100M", f"-t2:{manual.ESP}", "-n4:400M:+50G")
        table = manual.read_table(self.path, 512)
        self.assertEqual(manual.efi_partition(table).number, 2)
        looked = {**ESP_FREE, "number": 2, "loaderTaken": True}
        plan = self.plan({"p4": "use"}, esp=looked)[1]
        self.assertEqual((plan["esp"], self.codes(plan)), (2, ["EFI_LOADER_TAKEN"]))
        for other in ({**ESP_FREE, "number": 3}, None):
            with self.assertRaises(manual.PartitionError) as refused:
                self.plan({"p4": "use"}, esp=other)
            self.assertEqual(refused.exception.code, "TARGET_CHANGED")

    def test_another_appmageos_or_start_up_partition_cannot_be_kept(self):
        self.sgdisk(f"-t3:{manual.ROOT}", "-c3:AppMageOS_0.3.0", f"-t7:{manual.XBOOTLDR}", "-c7:Linux Extended Boot")
        self.assertEqual(self.codes(self.plan({"p4": "use"})[1]), ["KEPT_APPMAGEOS", "KEPT_STARTUP_PARTITION"])
        self.assertEqual(self.codes(self.plan({"p4": "use", "p3": "use", "p7": "use"})[1]), [])

    def test_bitlocker_and_lvm_are_said(self):
        _t, plan = self.plan({"p4": "use", "p7": "use"}, {3: {"fstype": "BitLocker"}, 7: {"fstype": "LVM2_member"}})
        self.assertEqual([(n["code"], n["row"]) for n in plan["notices"]], [("BITLOCKER_KEPT", "p3"), ("LVM_GROUP_LOST", "p7")])

    def test_a_choice_that_was_not_offered_is_refused(self):
        for choices in ({"p1": "use"}, {"p1": "format-ext4"}, {"p2": "format-ext4"}, {"p99": "use"}, {"p4": "format-ntfs"}):
            with self.assertRaises(manual.PartitionError) as caught:
                self.plan(choices)
            self.assertEqual(caught.exception.code, "STRATEGY_INVALID")


class UnsupportedTablesTest(Image):
    def refused(self):
        with self.assertRaises(manual.PartitionError) as caught:
            manual.read_table(self.path, 512)
        return caught.exception.code

    def test_mbr_no_table_and_hybrid(self):
        self.sgdisk("-h", "3")
        self.assertEqual(self.refused(), "TABLE_NOT_SUPPORTED")
        self.sgdisk("-Z")
        self.assertEqual(self.refused(), "TABLE_NOT_SUPPORTED")
        subprocess.run(["sfdisk", self.path], input="label: dos\n2048,40960,7\n", text=True, check=True, capture_output=True)
        self.assertEqual(self.refused(), "TABLE_NOT_SUPPORTED")

    def test_both_copies_damaged_or_a_larger_drive(self):
        with open(self.path, "r+b") as handle:
            handle.truncate(60 * GIB)
        self.assertEqual(self.refused(), "PARTITION_TABLE_DAMAGED")
        with open(self.path, "r+b") as handle:
            handle.seek(512)
            handle.write(bytes(512))
        self.assertEqual(self.refused(), "PARTITION_TABLE_DAMAGED")


class TableWriteTest(Image):
    CHOICES = {"p4": "use", "p7": "format-ext4"}

    def kept(self, plan):
        return {row["number"]: (row["first"], row["last"], row["type"], row["uuid"], row["name"]) for row in plan["kept"]}

    def entries(self, table):
        return {e.number: (e.first, e.last, e.type, e.uuid, e.name) for e in table.entries}

    def ends(self):
        with open(self.path, "rb") as handle:
            head = handle.read(MIB)
            handle.seek(-MIB, os.SEEK_END)
            return head, handle.read()

    def restore(self, ends):
        with open(self.path, "r+b") as handle:
            handle.write(ends[0])
            handle.seek(-MIB, os.SEEK_END)
            handle.write(ends[1])

    def test_the_new_table_is_the_plan_and_kept_partitions_are_untouched(self):
        table, plan = self.plan(self.CHOICES)
        before = {row["number"]: self.content(row) for row in plan["kept"]}
        old = {n: p for n, p in self.sfdisk().items()}
        written = manual.write_table(self.path, table, plan)
        now = self.sfdisk()
        subprocess.run(["sgdisk", "--verify", self.path], check=True, capture_output=True)
        self.assertEqual(set(now), {r["number"] for r in plan["kept"]} | {m["number"] for m in plan["made"]})
        for row in plan["kept"]:
            self.assertEqual(now[row["number"]], old[row["number"]])
            self.assertEqual(self.content(row), before[row["number"]])
        for part in plan["made"]:
            seen = now[part["number"]]
            self.assertEqual((seen["start"], seen["size"], seen["type"], seen["uuid"], seen["name"]),
                             (part["first"], part["last"] - part["first"] + 1, part["type"].upper(), part["uuid"].upper(), part["name"]))
        self.assertTrue(written.first_copy and written.second_copy)

    def test_a_write_cut_after_any_sector_keeps_every_kept_partition(self):
        table, plan = self.plan(self.CHOICES)
        ends, kept = self.ends(), self.kept(plan)
        contents = {row["number"]: self.content(row) for row in plan["kept"]}
        old, new = table.array, manual.new_array(table, plan)
        total = sum(len(content) // 512 for step in manual.table_writes(table, new) for _o, content in step)
        real, seen = os.pwrite, set()
        for sectors in range(total + 1):
            left = [sectors * 512]

            def cut(fd, data, offset):
                if left[0] <= 0:
                    raise OSError("the power went")
                done = real(fd, bytes(data[:left[0]]), offset)
                left[0] -= done
                return done

            with mock.patch.object(manual.os, "pwrite", cut):
                try:
                    manual.write_table(self.path, table, plan)
                except OSError:
                    pass
            after = manual.read_table(self.path, 512)
            self.assertIn(after.array, (old, new), f"cut after {sectors} sectors")
            seen.add(after.array)
            now = self.entries(after)
            self.assertEqual({n: now.get(n) for n in kept}, kept, f"cut after {sectors} sectors")
            listed = subprocess.run(["sgdisk", "-p", self.path], capture_output=True, text=True, check=False).stdout
            for number in kept:
                self.assertRegex(listed, rf"(?m)^\s+{number}\s+{kept[number][0]}\s+{kept[number][1]}\s", f"sgdisk after {sectors} sectors")
            self.restore(ends)
        self.assertEqual(seen, {old, new})
        self.assertEqual({row["number"]: self.content(row) for row in plan["kept"]}, contents)

    def test_a_drive_that_reorders_its_writes_still_has_one_complete_copy(self):
        """Within a step the drive may store the sectors in any order; between steps they are flushed."""
        table, plan = self.plan(self.CHOICES)
        ends, new = self.ends(), manual.new_array(table, plan)
        steps = manual.table_writes(table, new)
        rng = random.Random(7)
        for _round in range(60):
            until = rng.randrange(len(steps))
            with open(self.path, "r+b") as handle:
                for index, step in enumerate(steps[:until + 1]):
                    sectors = [(offset + i, content[i:i + 512]) for offset, content in step for i in range(0, len(content), 512)]
                    for offset, content in sectors if index < until else rng.sample(sectors, rng.randrange(len(sectors))):
                        handle.seek(offset)
                        handle.write(content)
            self.assertIn(manual.read_table(self.path, 512).array, (table.array, new))
            self.restore(ends)

    def test_each_copy_is_on_the_drive_before_the_next_begins(self):
        table, plan = self.plan(self.CHOICES)
        order, real = [], os.pwrite
        end = self.size // 2
        with mock.patch.object(manual.os, "pwrite", lambda fd, data, offset: (order.append("second" if offset > end else "first"), real(fd, data, offset))[1]):
            manual.write_table(self.path, table, plan, sync=lambda fd: order.append("flush"))
        self.assertEqual(order, ["second", "second", "flush", "first", "first", "flush"])

    def test_after_an_interruption_the_drive_can_be_planned_and_written_again(self):
        table, plan = self.plan(self.CHOICES)
        kept = self.kept(plan)
        with open(self.path, "r+b") as handle:   # the second copy is new, the first is half written
            steps = manual.table_writes(table, manual.new_array(table, plan))
            for offset, content in [*steps[0], (steps[1][0][0], steps[1][0][1][:1536])]:
                handle.seek(offset)
                handle.write(content)
        again = manual.read_table(self.path, 512)
        self.assertFalse(again.first_copy)
        rows = manual.rows(again, {}, ROOT_LABEL)
        used = {row["id"]: "use" for row in rows if row["kind"] == "partition" and row["number"] > 7}
        plan = manual.make_plan(again, rows, used, NEEDED, esp=ESP_FREE)
        self.assertEqual(plan["problems"], [])
        self.assertEqual(len(manual.table_writes(again, manual.new_array(again, plan))), 3, "the first copy is rebuilt before the second one changes")
        after = manual.write_table(self.path, again, plan)
        self.assertTrue(after.first_copy and after.second_copy)
        self.assertEqual({n: self.entries(after)[n] for n in kept}, kept)

    def test_a_drive_that_changed_is_not_written(self):
        table, plan = self.plan(self.CHOICES)
        self.sgdisk("-d3")
        ends = self.ends()
        with self.assertRaises(manual.PartitionError) as caught:
            manual.write_table(self.path, table, plan)
        self.assertEqual(caught.exception.code, "TARGET_CHANGED")
        self.assertEqual(self.ends(), ends)

    def test_a_drive_somebody_holds_is_not_written(self):
        table, plan = self.plan(self.CHOICES)
        ends, real, modes = self.ends(), os.open, []

        def held(path, flags, *more):
            if flags & (os.O_RDWR | os.O_WRONLY):
                modes.append(flags)
                if flags & os.O_EXCL:
                    raise OSError(errno.EBUSY, "busy")
            return real(path, flags, *more)

        for write in (lambda: manual.write_table(self.path, table, plan), lambda: manual.clear_signatures(self.path, MIB, 144 * MIB)):
            with mock.patch.object(manual.os, "open", held), self.assertRaises(manual.PartitionError) as busy:
                write()
            self.assertEqual(busy.exception.code, "DISK_BUSY")
        self.assertEqual(len(modes), 2, "every open for writing asks for the drive alone")
        self.assertEqual(self.ends(), ends)

    def test_a_table_copied_from_a_smaller_drive(self):
        with open(self.path, "r+b") as handle:
            handle.truncate(200 * GIB)
        table = manual.read_table(self.path, 512)
        rows = manual.rows(table, {}, ROOT_LABEL)
        self.assertGreater(rows[-1]["sizeBytes"], 140 * GIB, "the space the old table did not know")
        manual.write_table(self.path, table, manual.make_plan(table, rows, {rows[-1]["id"]: "use"}, NEEDED, esp=ESP_FREE))
        self.assertIn("No problems found", subprocess.run(["sgdisk", "--verify", self.path], check=True, capture_output=True, text=True).stdout)


class SignaturesTest(Image):
    def test_old_signatures_go_and_the_bytes_outside_stay(self):
        """An old file system must not show up again in a partition that starts where it did."""
        table, plan = self.plan({"p4": "use", "p7": "format-exfat"})
        size = 50 * GIB
        with open(self.path, "r+b") as handle:
            subprocess.run(["mkfs.ext4", "-q", "-F", "-E", f"offset={144 * MIB}", self.path, f"{GIB // 1024}k"], check=True, capture_output=True)
            for place in (144 * MIB + 64 * MIB + 0x10040, 144 * MIB + size - 4096):
                handle.seek(place)
                handle.write(b"_BHRfS_M")
        kept = {row["number"]: self.content(row) for row in plan["kept"]}
        manual.write_table(self.path, table, plan)
        for part in plan["made"]:
            manual.clear_signatures(self.path, part["sizeBytes"], part["first"] * 512)
            probe = subprocess.run(["blkid", "-p", "-O", str(part["first"] * 512), "-S", str(part["sizeBytes"]), "-o", "value", "-s", "TYPE", self.path],
                                   capture_output=True, text=True, check=False)
            self.assertEqual(probe.stdout.strip(), "", part["role"])
        self.assertEqual({row["number"]: self.content(row) for row in plan["kept"]}, kept)

    def test_the_ranges_never_leave_the_partition(self):
        for size in (1, 4096, MIB, 16 * MIB, 17 * MIB, 40 * MIB, 65 * MIB, GIB, 300 * GIB):
            position = 0
            for begin, length in manual.signature_ranges(size):
                self.assertGreaterEqual(begin, position)
                self.assertGreater(length, 0)
                position = begin + length
            self.assertEqual(position, size)

    def test_a_clearing_stopped_halfway_leaves_the_neighbours(self):
        table, plan = self.plan({"p4": "use"})
        manual.write_table(self.path, table, plan)
        kept = {row["number"]: self.content(row) for row in plan["kept"]}
        real, calls = os.pwrite, [0]

        def stop(fd, data, offset):
            calls[0] += 1
            if calls[0] % 5 == 0:
                raise OSError("stopped")
            return real(fd, data, offset)

        for part in plan["made"]:
            with mock.patch.object(manual.os, "pwrite", stop):
                try:
                    manual.clear_signatures(self.path, part["sizeBytes"], part["first"] * 512)
                except OSError:
                    pass
        self.assertEqual({row["number"]: self.content(row) for row in plan["kept"]}, kept)


if __name__ == "__main__":
    unittest.main()
