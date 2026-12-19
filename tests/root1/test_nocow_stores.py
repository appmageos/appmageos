"""Database folders become No_COW at login, with existing databases rewritten byte for byte.

Run with APPMAGE_TEST_BTRFS=<writable Btrfs directory> to use the real inode flags. Without it the
flags are simulated: the flag cannot be set on a file that holds data (inheritance from the folder
is not simulated).
"""
from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

LIB = pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
import appmage_nocow_stores as stores  # noqa: E402

_loader = importlib.machinery.SourceFileLoader("appmage_home_layout_db", str(LIB / "appmage-home-layout"))
layout = importlib.util.module_from_spec(importlib.util.spec_from_loader("appmage_home_layout_db", _loader))
_loader.exec_module(layout)
BTRFS = os.environ.get("APPMAGE_TEST_BTRFS")


class Stores(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(dir=BTRFS))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.bases = {"data": str(self.root / "data"), "config": str(self.root / "config")}
        if not BTRFS:
            self.nocow = set()
            for name, fake in (("get_flags", self.fake_get), ("set_nocow", self.fake_set)):
                patcher = mock.patch.object(stores, name, fake)
                patcher.start()
                self.addCleanup(patcher.stop)

    def fake_get(self, fd):
        return stores.FS_NOCOW_FL if os.fstat(fd).st_ino in self.nocow else 0

    def fake_set(self, fd, on=True):
        info = os.fstat(fd)
        if os.path.isdir(f"/proc/self/fd/{fd}") or info.st_size == 0:
            (self.nocow.add if on else self.nocow.discard)(info.st_ino)
        return (info.st_ino in self.nocow) == on

    def flag(self, path):
        return stores._is_nocow(str(path))

    def open_wal(self, path, rows=50):
        path.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(path)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE t(a)")
        con.executemany("INSERT INTO t VALUES(?)", [(i,) for i in range(rows)])
        con.commit()
        return con

    def crashed_wal(self, path, rows=50):
        """A database whose content is still in its -wal, as after a power cut."""
        live = path.with_name("live-" + path.name)
        con = self.open_wal(live, rows)
        for suffix in ("", "-wal"):
            shutil.copy(str(live) + suffix, str(path) + suffix)
        con.close()
        live.unlink()
        self.assertGreater(os.path.getsize(f"{path}-wal"), 0)

    def ensure(self, rewrite=True, **kwargs):
        return dict(stores.ensure_stores(self.bases, rewrite, **kwargs))

    def test_a_new_home_gets_marked_folders_and_copy_on_write_media(self):
        report = self.ensure()
        self.assertEqual(set(report.values()), {"ready"})
        data = self.root / "data/appmage"
        self.assertTrue(self.flag(data / "browser"))
        self.assertTrue(self.flag(self.root / "config/desktop-config/ai-agent"))
        self.assertTrue(self.flag(self.root / "config/appmage/keyring"))
        self.assertTrue(self.flag(data / "chat"))
        for media in ("chat/blobs", "chat/media", "mail/blobs", "calendar/ics"):
            self.assertFalse(self.flag(data / media), media)
        self.assertFalse(self.flag(data))
        self.assertEqual(self.ensure(), {})

    def test_existing_databases_are_rewritten_with_their_wal(self):
        site = self.root / "data/appmage/browser/storage/abc/LocalStorage"
        db = site / "localstorage.sqlite3"
        self.crashed_wal(db)
        os.chmod(db, 0o640)
        other = site / "notes.txt"
        other.write_text("x")
        before = {p: p.read_bytes() for p in (db, pathlib.Path(f"{db}-wal"))}
        self.assertFalse(self.flag(db))
        self.assertEqual(self.ensure()["appmage/browser"], "done")
        for path, content in before.items():
            self.assertTrue(self.flag(path), path)
            self.assertEqual(path.read_bytes(), content)
        self.assertEqual(db.stat().st_mode & 0o777, 0o640)
        self.assertTrue(self.flag(site))
        self.assertFalse(self.flag(other))
        con = sqlite3.connect(db)
        self.assertEqual(con.execute("SELECT count(*) FROM t").fetchone(), (50,))
        self.assertEqual(con.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        con.close()

    def test_a_mix_of_replaced_and_old_files_is_still_the_same_database(self):
        db = self.root / "data/appmage/mail/mail.db"
        self.crashed_wal(db)
        real, calls = os.rename, []

        def power_cut(src, dst):
            if calls:
                raise OSError(5, "power cut")
            calls.append(dst)
            real(src, dst)
        with mock.patch.object(stores.os, "rename", power_cut):
            self.assertEqual(self.ensure()["appmage/mail"], "error 5")
        self.assertFalse(self.flag(db.parent))
        copy = self.root / "check"
        shutil.copytree(db.parent, copy)
        con = sqlite3.connect(copy / "mail.db")
        self.assertEqual(con.execute("SELECT count(*) FROM t").fetchone(), (50,))
        con.close()
        self.assertEqual(self.ensure()["appmage/mail"], "done")
        self.assertEqual([p for p in os.listdir(db.parent) if p.startswith(stores.TEMP_PREFIX)], [])

    def test_nothing_is_replaced_while_a_session_runs(self):
        db = self.root / "data/appmage/mail/mail.db"
        self.open_wal(db).close()
        inode = db.stat().st_ino
        self.assertEqual(self.ensure(rewrite=False)["appmage/mail"], "later")
        self.assertEqual(db.stat().st_ino, inode)
        self.assertFalse(self.flag(db.parent))

    def test_over_budget_continues_at_the_next_login(self):
        folder = self.root / "data/appmage/voip"
        folder.mkdir(parents=True)
        for name in ("a.db", "b.db"):
            (folder / name).write_bytes(b"x" * 1000)
        self.assertEqual(self.ensure(budget=stores.Budget(max_bytes=1500))["appmage/voip"], "later")
        self.assertEqual(self.ensure()["appmage/voip"], "done")

    def test_a_large_database_stays_but_its_folder_is_marked(self):
        db = self.root / "data/appmage/mail/mail.db"
        self.open_wal(db).close()
        with mock.patch.object(stores, "MAX_FILE", 100):
            self.assertEqual(self.ensure()["appmage/mail"], "done")
        self.assertFalse(self.flag(db))
        self.assertTrue(self.flag(db.parent))

    def test_links_are_not_followed(self):
        outside = self.root / "outside.db"
        outside.write_bytes(b"mine")
        folder = self.root / "data/appmage/voip"
        folder.mkdir(parents=True)
        (folder / "calls.db").symlink_to(outside)
        self.assertEqual(self.ensure()["appmage/voip"], "done")
        self.assertTrue((folder / "calls.db").is_symlink())
        self.assertFalse(self.flag(outside))

    def test_cache_databases_in_marked_folders_are_rewritten(self):
        db = self.root / "cache/shell/icondatabase/WebpageIcons.db"
        http = self.root / "cache/shell/WebKitCache/x.db"
        for path in (db, http):
            path.parent.mkdir(parents=True)
            path.write_bytes(b"x")
        stores._mark_dir(str(self.root / "cache/shell"))
        self.assertEqual(stores.ensure_cache(str(self.root / "cache"), True), [])
        self.assertTrue(self.flag(db))
        self.assertFalse(self.flag(http))


class SessionIsDown(unittest.TestCase):
    def states(self, *states):
        states = iter(states)
        return lambda *args, **kwargs: types.SimpleNamespace(stdout=next(states) + "\n")

    def test_only_when_both_units_are_stopped(self):
        self.assertTrue(layout.session_is_down(1000, self.states("inactive", "failed")))
        self.assertFalse(layout.session_is_down(1000, self.states("active")))
        self.assertFalse(layout.session_is_down(1000, self.states("inactive", "deactivating")))

    def test_unsure_is_running(self):
        def broken(*args, **kwargs):
            raise subprocess.TimeoutExpired("systemctl", 10)
        self.assertFalse(layout.session_is_down(1000, broken))


if __name__ == "__main__":
    unittest.main()
