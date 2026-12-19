#!/usr/bin/env python3
"""Run: python3 scripts/test/db-scan.test.py. Needs no Btrfs: the flag reader is passed in."""
import importlib.util
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("db_scan", ROOT / "scripts/perf/db-scan-guest.py")
db_scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(db_scan)


class DatabaseScan(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.flags = {}
        self.addCleanup(self.tmp.cleanup)

    def flag(self, fd):
        return self.flags.get(os.readlink(f"/proc/self/fd/{fd}"), False)

    def file(self, name, data=b"x"):
        path = Path(self.root, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return str(path)

    def scan(self, mounts=None, boot=0):
        return db_scan.scan(self.root, mounts or {"/": "btrfs"}, boot, self.flag)

    def test_finds_a_database_by_content_whatever_its_name(self):
        path = os.path.join(self.root, "Cookies")
        with sqlite3.connect(path) as db:
            db.execute("create table a (b)")
        db.close()
        self.file("notes.txt")
        self.assertEqual([d["path"] for d in self.scan()["databases"]], [path])

    def test_finds_empty_databases_and_companion_files_by_name(self):
        names = {self.file(n, b"") for n in ("a.db", "b.sqlite3", "b.sqlite3-wal", "b.sqlite3-shm", "c.sqlite-journal")}
        self.assertEqual({d["path"] for d in self.scan()["databases"]}, names)

    def test_reports_the_files_own_flag_not_the_folders(self):
        path = self.file("store/a.db")
        self.flags[os.path.join(self.root, "store")] = True
        row = self.scan()["databases"][0]
        self.assertEqual((row["path"], row["nocow"], row["folderNocow"]), (path, False, True))

    def test_copy_on_write_databases_come_first(self):
        self.flags[self.file("a.db")] = True
        late = self.file("z.db")
        self.assertEqual(self.scan()["databases"][0]["path"], late)

    def test_lists_other_copy_on_write_files_only_when_written_since_boot(self):
        old, new = self.file("old.log"), self.file("new.log", b"x" * 10)
        self.flags[self.file("nocow.log")] = True
        os.utime(old, (1, 1))
        result = self.scan(boot=100)
        self.assertEqual([f["path"] for f in result["cowWrittenLargest"]], [new])
        self.assertEqual(result["cowWrittenBytes"], 10)

    def test_skips_memory_but_not_a_disk_mounted_below_it(self):
        self.file("mem/in-memory.db")
        kept = self.file("mem/deep/disk/real.db")
        mounts = {"/": "btrfs", f"{self.root}/mem": "tmpfs", f"{self.root}/mem/deep/disk": "btrfs"}
        result = self.scan(mounts)
        self.assertEqual([d["path"] for d in result["databases"]], [kept])
        self.assertEqual(result["inMemory"], [f"{self.root}/mem"])

    def test_counts_a_file_once_and_ignores_links(self):
        path = self.file("a.db")
        os.link(path, os.path.join(self.root, "b.db"))
        os.symlink(path, os.path.join(self.root, "c.db"))
        self.assertEqual(len(self.scan()["databases"]), 1)

    def test_names_encrypted_homes_that_are_closed(self):
        self.file("ann.home"), self.file("bob.home")
        self.assertEqual(db_scan.closed_homes({"/home/bob": "btrfs"}, self.root), ["ann"])

    def test_the_last_mount_on_a_point_counts(self):
        table = db_scan.mount_table("a /var btrfs rw 0 0\nb /var/cache btrfs rw 0 0\nc /var/cache tmpfs rw 0 0\n")
        self.assertEqual(db_scan.file_system("/var/cache/x/y", table), "tmpfs")


if __name__ == "__main__":
    unittest.main()
