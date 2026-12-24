"""Every restore, a home's included, is staged and scanned in root-only
/var/lib/appmage/storage/restores (inside the encrypted var on a protected install). No home has
a staging area of its own any more, so nothing asks the person to sign in first and no plan is
refused for holding a home next to other data.
On the old code a job record carrying stagingUid was staged inside that home (and refused while
the home was locked), and a plan holding an encrypted home with anything else was refused."""
import io, json, os, pathlib, sys, tempfile, types, unittest, uuid
from contextlib import ExitStack
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # no homed in unit tests
from appmage_dbus_server.jobs import JobStore
from appmage_storage_server import db_export, restore_staging
from appmage_storage_server.backup import BackupOperations, BackupStore
from appmage_storage_server.schemas import backup_policy_request

ACCOUNT = "00000000-0000-4000-8000-000000000001"
SNAPSHOT = "ab" * 32
VAR = pathlib.Path("/var/lib/appmage/storage/restores")


def _policy(store, uid, extra=()):
    record = store.create(backup_policy_request({"label": "H", "accountId": ACCOUNT,
        "sources": [{"classId": "user-home", "assignedUid": uid}, *extra]}), uid)
    store.update(record["backupId"], repositoryState="ready", state="idle",
                 snapshots=[{"snapshotId": SNAPSHOT, "time": "", "paths": []}])
    return store.get(record["backupId"])


class StagingPathTests(unittest.TestCase):
    def test_every_restore_is_staged_in_var_even_a_record_naming_a_home(self):
        job = str(uuid.uuid4())
        for metadata in ({}, {"stagingUid": 1000}):
            with patch("pwd.getpwuid", side_effect=AssertionError("no home is looked up")), \
                 patch("os.path.ismount", side_effect=AssertionError("no home mount is checked")):
                self.assertEqual(restore_staging.staging_paths({"jobId": job, "metadata": metadata}),
                                 (VAR / job, VAR / ".quarantine"))

    def test_the_in_home_path_is_gone(self):
        for name in ("HomeLocked", "encrypted_home_account", "require_unlocked", "home_restores", "HOME_RESTORES"):
            self.assertFalse(hasattr(restore_staging, name), name)
        for name in ("stage", "stage_as_user", "release_staged", "clean_staging_as_user", "unstage"):
            self.assertFalse(hasattr(db_export, name), name)
        with patch.object(db_export.sys, "stderr", io.StringIO()):
            self.assertEqual(db_export._main(["db_export.py", "stage", "/home/x", str(uuid.uuid4())]), 2)


class PlanTests(unittest.TestCase):
    def _operations(self, tmp, store, started):
        service = types.SimpleNamespace(sender_uid=lambda _: 1000, jobs=types.SimpleNamespace(
            store=types.SimpleNamespace(list=lambda: []), start=lambda **kw: started.append(kw) or {"jobId": ACCOUNT}, public=lambda j: j))
        return BackupOperations(service, store, types.SimpleNamespace(root=pathlib.Path(tmp)))

    def test_a_home_with_other_data_restores_in_one_piece_without_sign_in(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch("appmage_storage_server.backup.authorize", return_value=types.SimpleNamespace(is_allowed=lambda: True, decision=None)), \
             patch("appmage_storage_server.backup.enforce_authorization", return_value=True):
            store = BackupStore(tmp); started = []
            policy = _policy(store, 1000, ({"classId": "machine-config"},))
            self._operations(tmp, store, started).restore(policy["backupId"], SNAPSHOT, ":1.2")
            self.assertEqual([job["kind"] for job in started], ["storage.backup.restore-stage"])
            self.assertNotIn("stagingUid", started[0]["metadata"])


class StageWorkerTests(unittest.TestCase):
    def test_a_home_is_restored_into_var_staging_and_awaits_the_scan(self):
        from appmage_storage_server import worker_handlers as worker
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            restores = pathlib.Path(tmp) / "restores"; restores.mkdir()
            store = BackupStore(tmp); policy = _policy(store, 1000)
            calls, updates = [], []

            def restic(args, *a, **k):
                calls.append(args)
                target = pathlib.Path(args[args.index("--target") + 1])
                (target / "home/tester").mkdir(parents=True); (target / "home/tester/n.txt").write_bytes(b"n")
                return ""
            stack.enter_context(patch.object(worker, "RESTORES", restores))
            stack.enter_context(patch("appmage_storage_server.backup.BackupStore", lambda: store))
            stack.enter_context(patch("appmage_storage_server.backup.backup_secret_store", lambda: types.SimpleNamespace(get=lambda _i: {})))
            stack.enter_context(patch("appmage_storage_server.store.AccountStore", lambda: types.SimpleNamespace(get=lambda _i: {"health": "usable", "accountId": ACCOUNT, "ownerUid": 1000})))
            stack.enter_context(patch("appmage_storage_server.secrets.SecretStore", lambda: types.SimpleNamespace(get=lambda _i: {})))
            stack.enter_context(patch.object(worker, "_backup_context", lambda *a: (pathlib.Path(tempfile.mkdtemp(dir=tmp)), {}, ["restic"])))
            stack.enter_context(patch.object(worker, "_restic", restic))
            job = str(uuid.uuid4())
            record = {"jobId": job, "ownerUid": 1000, "metadata": {"backupId": policy["backupId"], "backupRevision": policy["revision"], "snapshotId": SNAPSHOT}}
            self.assertTrue(worker.backup_job(record, lambda **kw: updates.append(kw), lambda: False, "restore"))
            self.assertEqual(calls, [["restic", "restore", SNAPSHOT, "--verify", "--target", str(restores / job)]])
            self.assertEqual((restores / job / "home/tester/n.txt").read_bytes(), b"n")
            self.assertEqual((restores / job).stat().st_mode & 0o777, 0o700)
            metadata = [u["metadata"] for u in updates if "metadata" in u][-1]
            self.assertEqual(metadata["securityState"], "pending-scan")
            self.assertNotIn("stagingUid", metadata)


class ScanTests(unittest.TestCase):
    def test_a_detection_is_held_in_var_quarantine(self):
        from appmage_security_server import worker_handlers as worker
        from appmage_security_server.security import SecurityEventStore
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            restores = base / "restores"; restores.mkdir(mode=0o700)
            jobs = JobStore(base / "jobs"); events = SecurityEventStore(base / "security")
            prompts = worker.InteractionStore(base / "interactions")
            job = jobs.create(kind="storage.backup.restore-stage", owner_uid=1000, title="Restore", message="Done",
                              metadata={"securityState": "pending-scan", "boxHomes": []})
            jobs.update(job["jobId"], state="succeeded")
            staged = restores / job["jobId"]; staged.mkdir()
            (staged / "sample").write_bytes(b"fixture")
            record = {"jobId": str(uuid.uuid4()), "ownerUid": 1000, "metadata": {"restoreId": job["jobId"]}}
            with patch.multiple(worker, RESTORES=restores, JobStore=lambda: jobs, SecurityEventStore=lambda: events,
                                InteractionStore=lambda: prompts), \
                 patch.object(pathlib.Path, "is_socket", return_value=True), \
                 patch.object(worker.subprocess, "run", return_value=worker.subprocess.CompletedProcess([], 1)):
                self.assertEqual(worker.scan_restore(record, lambda **kw: None, lambda: False), "needs-attention")
            event = events.get(jobs.get(job["jobId"])["metadata"]["securityEventId"])
            self.assertTrue((restores / ".quarantine" / event["quarantineId"] / "sample").exists())
            self.assertNotIn("stagingUid", event)
            self.assertFalse(staged.exists())


if __name__ == "__main__":
    unittest.main()
