"""A scanned restore is put back into the person's home ("Put restored files back").
Default: a new "Restored <date>" folder, nothing overwritten. "Replace originals" puts files at
their paths and keeps every replaced version in that folder. Written as the account, with the
staging rules: plain files and folders only, never through a link. On the old code there was no
release at all: a clean scan ended with the files still in staging."""
import io, json, os, pathlib, sys, tarfile, tempfile, types, unittest, uuid
from contextlib import ExitStack, contextmanager
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # no homed in unit tests
from appmage_dbus_server.jobs import JobStore
from appmage_storage_server import db_export, restore_staging

FOLDER = "Restored 2026-12-16"


def _tar(entries):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, kind, data in entries:
            info = tarfile.TarInfo(name)
            if kind == "dir":
                info.type = tarfile.DIRTYPE; info.mode = 0o755; archive.addfile(info)
            elif kind == "link":
                info.type = tarfile.SYMTYPE; info.linkname = "/etc/shadow"; archive.addfile(info)
            elif kind == "dev":
                info.type = tarfile.CHRTYPE; archive.addfile(info)
            else:
                info.size = len(data); info.mode = 0o644; info.mtime = 1_700_000_000
                archive.addfile(info, io.BytesIO(data))
    buffer.seek(0)
    return buffer


class ReleaseAsAccountTests(unittest.TestCase):
    def test_default_puts_everything_in_a_new_restored_folder_and_overwrites_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            (home / "Documents").mkdir(); (home / "Documents/notes.txt").write_bytes(b"today")
            (home / FOLDER).mkdir()  # an earlier release the same day is never reused
            result = db_export.release(home, "folder", FOLDER, _tar([
                ("Documents", "dir", b""), ("Documents/notes.txt", "file", b"yesterday"), ("new.txt", "file", b"n")]))
            self.assertEqual((result["folder"], result["written"], result["replaced"]), (f"{FOLDER} (2)", 2, 0))
            self.assertEqual((home / "Documents/notes.txt").read_bytes(), b"today")
            self.assertEqual((home / f"{FOLDER} (2)/Documents/notes.txt").read_bytes(), b"yesterday")
            self.assertEqual((home / f"{FOLDER} (2)/new.txt").stat().st_mtime, 1_700_000_000)
            self.assertFalse((home / "new.txt").exists())
            self.assertEqual(list((home / FOLDER).iterdir()), [])

    def test_replace_puts_files_back_and_keeps_replaced_versions_in_the_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            (home / "Documents").mkdir(); (home / "Documents/notes.txt").write_bytes(b"today")
            result = db_export.release(home, "replace", FOLDER, _tar([
                ("Documents/notes.txt", "file", b"yesterday"), ("Pictures/a.png", "file", b"png")]))
            self.assertEqual((result["written"], result["replaced"], result["folder"]), (2, 1, FOLDER))
            self.assertEqual((home / "Documents/notes.txt").read_bytes(), b"yesterday")
            self.assertEqual((home / "Pictures/a.png").read_bytes(), b"png")
            self.assertEqual((home / FOLDER / "Documents/notes.txt").read_bytes(), b"today")

    def test_replace_without_replacing_anything_leaves_no_empty_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            result = db_export.release(home, "replace", FOLDER, _tar([("a.txt", "file", b"a")]))
            self.assertIsNone(result["folder"])
            self.assertFalse((home / FOLDER).exists())

    def test_links_devices_and_escapes_are_skipped_and_a_linked_parent_is_never_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp); home = base / "home"; home.mkdir()
            outside = base / "outside"; outside.mkdir()
            (home / "Linked").symlink_to(outside)
            result = db_export.release(home, "replace", FOLDER, _tar([
                ("link", "link", b""), ("dev", "dev", b""), ("../escape.txt", "file", b"x"),
                ("/abs.txt", "file", b"x"), ("Linked/inside.txt", "file", b"secret")]))
            self.assertEqual(list(outside.iterdir()), [], "nothing written through the link")
            self.assertFalse((base / "escape.txt").exists())
            self.assertFalse((home / "link").exists() or (home / "dev").exists())
            self.assertEqual(result["skipped"], 4)
            self.assertEqual((home / FOLDER / "Linked/inside.txt").read_bytes(), b"secret")
            self.assertEqual(result["keptAside"], 1)

    def test_replace_keeps_app_data_out_from_under_running_apps(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            live = home / ".local/share/appmage/mail"; live.mkdir(parents=True)
            (live / "mail.db").write_bytes(b"live"); (live / "mail.db-wal").write_bytes(b"wal")
            db_export.release(home, "replace", FOLDER, _tar([(".local/share/appmage/mail/mail.db", "file", b"old")]))
            self.assertEqual((live / "mail.db").read_bytes(), b"live")
            self.assertTrue((live / "mail.db-wal").exists())
            self.assertEqual((home / FOLDER / ".local/share/appmage/mail/mail.db").read_bytes(), b"old")

    def test_the_folder_name_is_fixed(self):
        with tempfile.TemporaryDirectory() as tmp:
            for bad in ("../x", "Restored ../../etc", "Documents"):
                with self.assertRaises(ValueError):
                    db_export.release(tmp, "folder", bad, _tar([]))
            with self.assertRaises(ValueError):
                db_export.release(tmp, "merge", FOLDER, _tar([]))

    def test_the_staging_reader_never_reads_through_a_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp); source = base / "staged"; (source / "dir").mkdir(parents=True)
            (source / "dir/a.txt").write_bytes(b"a")
            (base / "secret").write_bytes(b"secret")
            (source / "leak").symlink_to(base / "secret"); (source / "leakdir").symlink_to(base)
            output = io.BytesIO(); db_export._tar_tree(source, output); output.seek(0)
            with tarfile.open(fileobj=output) as archive:
                self.assertEqual(sorted(archive.getnames()), ["dir", "dir/a.txt"])

class ReleaseRequestTests(unittest.TestCase):
    def _operations(self, tmp, restore):
        from appmage_storage_server.backup import BackupOperations, BackupStore
        from appmage_storage_server.schemas import backup_policy_request
        store = BackupStore(tmp)
        policy = store.create(backup_policy_request({"label": "H", "accountId": "00000000-0000-4000-8000-000000000001",
            "sources": [{"classId": "user-home", "assignedUid": 1000}]}), 1000)
        restore["metadata"]["backupId"] = policy["backupId"]
        started = []
        service = types.SimpleNamespace(sender_uid=lambda _: 1000, jobs=types.SimpleNamespace(
            store=types.SimpleNamespace(get=lambda _i: restore, list=lambda: []),
            start=lambda **kw: started.append(kw) or {"jobId": "x"}, public=lambda j: j))
        return BackupOperations(service, store, types.SimpleNamespace(root=pathlib.Path(tmp))), started

    def test_release_is_refused_until_the_scan_is_clean_and_only_once(self):
        import dbus
        with tempfile.TemporaryDirectory() as tmp, \
             patch("appmage_storage_server.backup.authorize", return_value=types.SimpleNamespace(is_allowed=lambda: True, decision=None)), \
             patch("appmage_storage_server.backup.enforce_authorization", return_value=True):
            for state, extra in (("pending-scan", {}), ("quarantined", {}), ("clean", {"releasedAt": 1})):
                restore = {"jobId": "r", "ownerUid": 1000, "kind": "storage.backup.restore-stage", "state": "succeeded",
                           "metadata": {"securityState": state, **extra}}
                operations, started = self._operations(tmp, restore)
                with self.assertRaises(dbus.exceptions.DBusException):
                    operations.release("r", "folder", ":1.2")
                self.assertEqual(started, [])
            restore = {"jobId": "r", "ownerUid": 1000, "kind": "storage.backup.restore-stage", "state": "succeeded",
                       "metadata": {"securityState": "clean"}}
            operations, started = self._operations(tmp, restore)
            operations.release("r", "replace", ":1.2")
            self.assertEqual(started[0]["kind"], "storage.backup.restore-release")
            self.assertEqual(started[0]["metadata"]["mode"], "replace")
            self.assertRegex(started[0]["metadata"]["folder"], r"^Restored \d{4}-\d{2}-\d{2}$")


class ReleaseWorkerTests(unittest.TestCase):
    def _run(self, tmp, metadata):
        from appmage_storage_server import worker_handlers as worker
        base = pathlib.Path(tmp); jobs = JobStore(base / "jobs")
        restore = jobs.create(kind="storage.backup.restore-stage", owner_uid=1000, title="Restore", message="Done",
                              metadata={"backupId": "b", "securityState": "clean", "stagedEntries": 2, **metadata})
        jobs.update(restore["jobId"], state="succeeded")
        home = base / "home/tester"; home.mkdir(parents=True)
        account = types.SimpleNamespace(pw_name="tester", pw_uid=1000, pw_gid=1000, pw_dir=str(home))
        var_root = base / "var" / restore["jobId"]
        (var_root / str(home).lstrip("/")).mkdir(parents=True); (var_root / str(home).lstrip("/") / "a.txt").write_bytes(b"a")
        (var_root / "etc").mkdir(); (var_root / "etc/machine.conf").write_bytes(b"system")
        calls = []

        @contextmanager
        def pinned(_restore):
            yield {"sources": [{"classId": "user-home", "assignedUid": 1000}, {"classId": "machine-config"}]}
        with ExitStack() as stack:
            stack.enter_context(patch("appmage_dbus_server.jobs.JobStore", lambda: jobs))
            stack.enter_context(patch("appmage_storage_server.backup.pinned_restore", pinned))
            stack.enter_context(patch.object(worker.pwd, "getpwuid", lambda uid: account))
            stack.enter_context(patch.object(restore_staging, "staging_paths", lambda r: (var_root, var_root.parent / ".quarantine")))
            stack.enter_context(patch.object(worker.db_export, "release_as_user",
                lambda acc, job, source, mode, folder, cancelled: calls.append((acc.pw_uid, job, source, mode, folder)) or {"folder": folder, "written": 1}))
            record = {"jobId": str(uuid.uuid4()), "ownerUid": 1000,
                      "metadata": {"restoreId": restore["jobId"], "mode": "folder", "folder": FOLDER}}
            self.assertTrue(worker.release_backup_restore(record, lambda **kw: None, lambda: False))
        return jobs.get(restore["jobId"]), calls, var_root, home

    def test_var_staging_is_streamed_to_the_account_and_only_the_home_part_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            restore, calls, var_root, home = self._run(tmp, {})
            self.assertEqual(calls, [(1000, restore["jobId"], var_root / str(home).lstrip("/"), "folder", FOLDER)])
            self.assertFalse((var_root / str(home).lstrip("/")).exists())
            self.assertTrue((var_root / "etc/machine.conf").exists(), "system data is not released by this step")
            self.assertEqual(restore["metadata"]["releaseMode"], "folder")
            self.assertEqual(restore["metadata"]["releasedTo"][0]["folder"], FOLDER)
            self.assertEqual(restore["metadata"]["securityState"], "clean", "Box recovery still reads the clean state")

    def test_release_command_runs_as_the_account(self):
        account = types.SimpleNamespace(pw_name="tester", pw_uid=1000, pw_gid=1000, pw_dir="/home/tester")
        seen = {}

        class Writer:
            returncode = 0
            stdin = io.BytesIO(); stdout = io.BytesIO(b'{"written": 0, "folder": null}')
            def poll(self): return 0
        def popen(argv, **kw):
            seen["argv"] = argv
            return Writer()
        with tempfile.TemporaryDirectory() as tmp:
            db_export.release_as_user(account, "j", tmp, "folder", FOLDER, lambda: False, popen=popen)
        self.assertIn("--uid=1000", seen["argv"])
        self.assertEqual(seen["argv"][-4:], ["release", "/home/tester", "folder", FOLDER])


if __name__ == "__main__":
    unittest.main()
