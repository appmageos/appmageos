import json
import os
import pathlib
import sys
import tempfile
import time
import unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
import types as _types

class _FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message); self.name = name

sys.modules.setdefault("dbus", _types.SimpleNamespace(
    DBusException=_FakeDBusException,
    exceptions=_types.SimpleNamespace(DBusException=_FakeDBusException),
))

from appmage_dbus_server import download_manager as dm  # noqa: E402
from appmage_dbus_server.jobs import JobStore  # noqa: E402


class FakeService:
    def __init__(self):
        self.commands = []

    def require(self, *a, **k):
        pass

    def sender_uid(self, sender):
        return 1000

    def run_command(self, args, timeout=15):
        self.commands.append(args)
        return ""


class DownloadManagerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self.store = JobStore(root=base / "jobs")
        self._dc = mock.patch.dict(dm.DESTINATION_CLASSES, {
            "system-cache": (base / "system", True),
            "internal-update-target": (base / "staging", False),
        })
        self._dc.start()
        self.svc = FakeService()
        self.mgr = dm.DownloadManagerOperations(self.svc, store=self.store)

    def tearDown(self):
        self._dc.stop()
        self.tmp.cleanup()

    def test_providers_are_introspectable(self):
        out = json.loads(self.mgr.providers(None))
        self.assertIn("http", out["providers"])
        self.assertTrue(out["providers"]["desync-blob"]["supportsSeed"])
        self.assertNotIn("internal-update-target", out["destinationClasses"])

    def test_internal_update_target_is_not_reachable_over_dbus(self):
        spec = json.dumps({
            "sources": ["https://example/x"], "artifact": "x",
            "destinationClass": "internal-update-target",
        })
        with self.assertRaises(Exception):
            self.mgr.create(spec, None)

    def test_a_caller_gets_plain_transfers_only(self):
        spec = {"sources": ["https://ok/x"], "artifact": "x", "destinationClass": "system-cache",
                "caibxUrl": "https://ok/i", "chunkStoreUrl": "https://ok/s", "seedIndexUrl": "https://ok/e", "caibxSha256": "0"}
        with self.assertRaises(Exception):
            self.mgr.create(json.dumps({**spec, "provider": "desync-blob"}), None)
        self.assertEqual(self.svc.commands, [])
        md = self.store.get(json.loads(self.mgr.create(json.dumps(spec), None))["jobId"])["metadata"]
        self.assertEqual([md[k] for k in ("caibxUrl", "chunkStoreUrl", "seedIndexUrl", "caibxSha256")], [None] * 4)

    def test_every_address_of_the_update_engine_is_a_web_address(self):
        spec = {"provider": "desync-blob", "sources": ["https://ok/x"], "artifact": "x", "destinationClass": "internal-update-target",
                "caibxUrl": "https://ok/i", "chunkStoreUrl": "https://ok/s"}
        for key in ("caibxUrl", "chunkStoreUrl", "seedIndexUrl"):
            for bad in ("--version", "file:///tmp/x", "https://ok/a b"):
                with self.assertRaises(ValueError, msg=f"{key} {bad}"):
                    self.mgr._create({**spec, key: bad}, owner_uid=0, allow_internal=True)

    def test_internal_caller_may_target_a_device_path(self):
        out = json.loads(self.mgr._create({
            "provider": "desync-blob",
            "sources": ["https://example/root.caibx"],
            "artifact": "system-update/t/root.caibx",
            "destinationClass": "internal-update-target",
            "targetDevicePath": "/dev/sda4",
            "caibxUrl": "https://example/root.caibx",
            "chunkStoreUrl": "https://example/store/v1/",
        }, owner_uid=0, allow_internal=True))
        rec = self.store.get(out["jobId"])
        self.assertEqual(rec["metadata"]["destinationPath"], "/dev/sda4")
        self.assertEqual(rec["kind"], "download.desync-blob")
        self.assertTrue(any(a[:2] == ["systemctl", "start"] for a in self.svc.commands))

    def test_caller_metadata_never_overrides_the_destination(self):
        # Caller metadata used to be merged last: a D-Bus caller could name any path (or a
        # seed device / chunk cache) and the root worker would write there.
        out = json.loads(self.mgr._create({
            "provider": "http", "sources": ["https://ok/x"], "artifact": "x",
            "destinationClass": "system-cache",
            "metadata": {"destinationPath": "/etc/shadow", "seedDevice": "/dev/sda1",
                         "chunkCacheDir": "/etc", "note": "kept",
                         "maxBytes": None, "accountFolder": "/etc"},
        }, owner_uid=1000))
        md = self.store.get(out["jobId"])["metadata"]
        self.assertEqual(md["destinationPath"], str(dm.DESTINATION_CLASSES["system-cache"][0] / "u1000/x"))
        self.assertIsNone(md["seedDevice"])
        self.assertIsNone(md["chunkCacheDir"])
        self.assertEqual(md["note"], "kept")
        self.assertEqual(md["maxBytes"], dm.MAX_BYTES_DEFAULT)
        self.assertNotEqual(md["accountFolder"], "/etc")

    SPEC = {"sources": ["https://ok/x"], "artifact": "a/x", "destinationClass": "system-cache"}

    def _create_as(self, uid, **extra):
        self.svc.sender_uid = lambda sender: uid
        return json.loads(self.mgr.create(json.dumps({**self.SPEC, **extra}), None))["jobId"]

    def test_accounts_never_share_a_file_and_the_owner_is_told_where_it_is(self):
        folders = []
        for uid in (1000, 1001):
            job = self._create_as(uid)
            path = pathlib.Path(json.loads(self.mgr.get(job, None))["job"]["path"])
            self.assertEqual(path, dm.DESTINATION_CLASSES["system-cache"][0] / f"u{uid}/a/x")
            folders.append(path.parents[1])
            self.assertEqual(folders[-1].stat().st_mode & 0o007, 0, "nobody else enters")
        self.assertNotEqual(*folders)

    def test_a_transfer_has_a_size_limit(self):
        limit = lambda job: self.store.get(job)["metadata"]["maxBytes"]
        self.assertEqual(limit(self._create_as(1000)), dm.MAX_BYTES_DEFAULT)
        self.assertEqual(limit(self._create_as(1000, expectedBytes=5000)), 5000)
        for size in (dm.MAX_BYTES_DEFAULT + 1, -1):
            with self.assertRaises(ValueError):
                self._create_as(1000, expectedBytes=size)

    def test_an_account_runs_a_limited_number_of_transfers(self):
        jobs = [self._create_as(1000) for _ in range(dm.MAX_RUNNING)]
        running = list(jobs)
        self.svc.run_command = lambda args, timeout=15: "\n".join(
            f"appmage-download-worker@{j}.service loaded active running" for j in running) if "list-units" in args else ""
        with self.assertRaises(Exception) as refused:
            self._create_as(1000)
        self.assertIn("Too many downloads", str(refused.exception))
        self._create_as(1001)  # another account is not held up
        running.pop()          # a record whose worker is gone does not count
        self._create_as(1000)

    def test_a_finished_download_goes_a_day_after_anybody_used_it(self):
        base = pathlib.Path(self.tmp.name) / "system"
        now = time.time()

        def file(name):
            path = base / "u1000" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
            return path

        def later(hours):  # a file's ctime can't be set: the clock is put forward instead
            return now + hours * 3600

        old, paused, part = file("llm/old.bin"), file("llm/paused.bin"), file("llm/paused.bin.part")
        outside = pathlib.Path(self.tmp.name) / "outside"
        outside.mkdir()
        (outside / "kept").write_text("x")
        (base / "u1000/link").symlink_to(outside)
        record = self.store.create(kind="download.http", owner_uid=1000, title="t", message="m", metadata={"destinationPath": str(paused)})
        self.store.update(record["jobId"], state="paused")

        self.assertEqual(self.mgr.tidy(later(23)), 0)
        self.assertEqual(self.mgr.tidy(later(25)), 1)
        self.assertFalse(old.exists())
        self.assertTrue(paused.exists() and part.exists(), "a transfer that may go on keeps its files")
        self.assertTrue((outside / "kept").exists(), "no link is followed")
        self.store.update(record["jobId"], state="cancelled")
        self.assertEqual(self.mgr.tidy(later(25)), 2)
        self.assertTrue((base / "u1000").is_dir())
        self.assertFalse((base / "u1000/llm").exists())

    def test_a_transfer_that_waits_for_the_network_keeps_its_part(self):
        folder = pathlib.Path(self.tmp.name) / "system/u1000/llm"
        folder.mkdir(parents=True)
        part, validator = folder / "m.bin.part", folder / "m.bin.part.validator"
        part.write_bytes(b"x")
        validator.write_text('"v1"')
        now, day = time.time(), 24 * 3600
        record = self.store.create(kind="download.http", owner_uid=1000, title="t", message="m", metadata={"destinationPath": str(folder / "m.bin")})
        self.store.update(record["jobId"], state="failed", phase="waiting-for-network", reason="network-unavailable")
        self.assertEqual(self.mgr.tidy(now + 25 * 3600), 0)
        self.assertEqual(self.mgr.tidy(now + 29 * day), 0)
        self.assertTrue(part.exists() and validator.exists())
        self.assertEqual(self.mgr.tidy(now + 31 * day), 2)

    def test_a_part_and_its_validator_go_together(self):
        folder = pathlib.Path(self.tmp.name) / "system/u1000/llm"
        folder.mkdir(parents=True)
        part, validator = folder / "m.bin.part", folder / "m.bin.part.validator"
        validator.write_text('"v1"')
        part.write_bytes(b"x")
        later = time.time() + 20 * 3600
        os.utime(part, (later, later))  # written long after the validator
        self.assertEqual(self.mgr.tidy(time.time() + 25 * 3600), 0)
        self.assertTrue(validator.exists())
        self.assertEqual(self.mgr.tidy(later + 25 * 3600), 2)

    def test_a_transfer_added_during_the_clean_up_keeps_its_part(self):
        folder = pathlib.Path(self.tmp.name) / "system/u1000/llm"
        folder.mkdir(parents=True)
        part = folder / "m.bin.part"
        part.write_bytes(b"x")
        look, seen = self.mgr._unused, []

        def unused(paths, now):
            if not seen:
                seen.append(self.store.create(kind="download.http", owner_uid=1000, title="t", message="m",
                                              metadata={"destinationPath": str(folder / "m.bin")}))
            return look(paths, now)

        with mock.patch.object(self.mgr, "_unused", unused):
            self.assertEqual(self.mgr.tidy(time.time() + 25 * 3600), 0)
        self.assertTrue(part.exists())

    def test_the_update_engines_own_files_are_not_tidied(self):
        staged = pathlib.Path(self.tmp.name) / "staging/slot.img"
        staged.parent.mkdir()
        staged.write_bytes(b"x")
        self.mgr.tidy(time.time() + 90 * 24 * 3600)
        self.assertTrue(staged.exists())

    def test_only_an_internal_caller_sets_a_chunk_cache(self):
        spec = {"provider": "desync-blob", "sources": ["https://ok/root.caibx"], "artifact": "p/root.img",
                "destinationClass": "internal-update-target", "chunkCacheDir": "/var/lib/appmage/system-update/preview/t/chunks",
                "caibxUrl": "https://ok/root.caibx", "chunkStoreUrl": "https://ok/store/v1/"}
        out = json.loads(self.mgr._create(spec, owner_uid=0, allow_internal=True))
        self.assertEqual(self.store.get(out["jobId"])["metadata"]["chunkCacheDir"], spec["chunkCacheDir"])
        out = json.loads(self.mgr._create({**spec, "provider": "http", "destinationClass": "system-cache"}, owner_uid=1000))
        self.assertIsNone(self.store.get(out["jobId"])["metadata"]["chunkCacheDir"])

    def transfer(self, state):
        job = self.store.create(kind="download.http", owner_uid=1000, title="t", message="m")["jobId"]
        self.store.update(job, state=state, pausable=True)
        return job

    def test_a_resume_while_the_worker_still_pauses_is_not_lost(self):
        """The worker had been told to pause and was still there: the start did nothing, and then it wrote "paused"."""
        job = self.transfer("pausing")
        self.mgr.resume(job, ":1.2")
        self.assertEqual(["systemctl", "restart", "--no-block", f"appmage-download-worker@{job}.service"], self.svc.commands[-1])
        self.assertEqual("queued", self.store.stopped(job, "paused", message="Paused.")["state"], "the worker that pauses")
        self.assertEqual("queued", self.store.unit_ended(job)["state"], "and its unit")
        self.assertEqual("running", self.store.begin(job, "Transfer started.")["state"], "the worker that starts then")

    def test_the_worker_leaves_a_resumed_transfer_queued(self):
        loader = SourceFileLoader("download_worker_resumed", str(ROOT / "mkosi.extra/usr/lib/appmage/appmage-download-worker"))
        worker = module_from_spec(spec_from_loader(loader.name, loader)); loader.exec_module(worker)
        worker.paused.set()
        for resumed, end in ((True, "queued"), (False, "paused")):
            job = self.transfer("running")

            def handler(_metadata, _update, job=job, resumed=resumed):
                self.store.update(job, state="pausing")
                if resumed:
                    self.mgr.resume(job, ":1.2")
                return "stopped"
            self.assertEqual(0, worker.run_job(self.store, job, handler, self.store.get(job), None))
            self.assertEqual(end, self.store.get(job)["state"])

    def test_an_error_of_the_worker_that_pauses_leaves_a_resumed_transfer_queued(self):
        loader = SourceFileLoader("download_worker_failing", str(ROOT / "mkosi.extra/usr/lib/appmage/appmage-download-worker"))
        worker = module_from_spec(spec_from_loader(loader.name, loader)); loader.exec_module(worker)
        for error in (worker.TransferError(worker.NETWORK_UNAVAILABLE, "x"), worker.TransferError("x", "x"), OSError("x"), ValueError("x")):
            for resumed, end in ((True, "queued"), (False, "failed")):
                job = self.transfer("running")

                def handler(_metadata, _update, job=job, resumed=resumed, error=error):
                    self.store.update(job, state="pausing")
                    if resumed:
                        self.mgr.resume(job, ":1.2")
                    raise error
                status = worker.run_job(self.store, job, handler, self.store.get(job), None)
                self.assertEqual((resumed, end), (status == 0, self.store.get(job)["state"]))

    def test_only_a_paused_transfer_resumes(self):
        for state in ("running", "queued", "cancelling", "cancelled", "succeeded", "failed"):
            job, asked = self.transfer(state), len(self.svc.commands)
            self.assertEqual(state, json.loads(self.mgr.resume(job, ":1.2"))["job"]["state"])
            self.assertEqual((state, asked), (self.store.get(job)["state"], len(self.svc.commands)))

    def test_rejects_non_http_source(self):
        with self.assertRaises(Exception):
            self.mgr._create({
                "provider": "http", "sources": ["ftp://nope/x"], "artifact": "x",
                "destinationClass": "system-cache",
            }, owner_uid=1000)

    def test_rejects_path_traversal_in_artifact(self):
        with self.assertRaises(Exception):
            self.mgr._create({
                "provider": "http", "sources": ["https://ok/x"], "artifact": "../../etc/passwd",
                "destinationClass": "system-cache",
            }, owner_uid=1000)


if __name__ == "__main__":
    unittest.main()
