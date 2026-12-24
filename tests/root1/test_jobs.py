from __future__ import annotations

import importlib
import errno
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[2]
MODULES = ROOT / "mkosi.extra/usr/lib/appmage"


sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import fake_dbus_module  # noqa: E402
sys.modules.setdefault("dbus", fake_dbus_module())
sys.path.insert(0, str(MODULES))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
jobs = importlib.import_module("appmage_dbus_server.jobs")


class JobStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = jobs.JobStore(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_create_update_and_list_are_durable_and_private(self):
        record = self.store.create(
            kind="storage.account.validate", owner_uid=1000,
            title="Validate storage", message="Queued", metadata={"accountId": "acct-1"}
        )
        self.assertEqual(0o600, pathlib.Path(self.store.path_for(record["jobId"])).stat().st_mode & 0o777)
        updated = self.store.update(record["jobId"], state="running", progress=20)
        self.assertEqual(2, updated["generation"])
        self.assertEqual([updated], self.store.list(owner_uid=1000))
        self.assertEqual([], self.store.list(owner_uid=1001))

    def test_ids_and_updates_are_narrow(self):
        with self.assertRaises(jobs.dbus.exceptions.DBusException):
            self.store.get("../../etc/passwd")
        record = self.store.create(kind="test.job", owner_uid=1000, title="T", message="M")
        with self.assertRaises(ValueError):
            self.store.update(record["jobId"], progress=101)
        with self.assertRaises(ValueError):
            self.store.update(record["jobId"], command=["sh"])

    def test_terminal_state_sets_end_time(self):
        record = self.store.create(kind="test.job", owner_uid=1000, title="T", message="M")
        terminal = self.store.update(record["jobId"], state="succeeded", progress=100)
        self.assertIsNotNone(terminal["endedAt"])

    def test_cross_user_job_is_indistinguishable_from_missing(self):
        record = self.store.create(kind="test.job", owner_uid=1000, title="T", message="M")
        service = types.SimpleNamespace(sender_uid=lambda _sender: 1001)
        operations = jobs.JobOperations(service, self.store)
        with self.assertRaises(jobs.dbus.exceptions.DBusException):
            operations.get(record["jobId"], ":1.2")

    def record(self, state, kind="storage.sync.run"):
        job = self.store.create(kind=kind, owner_uid=1000, title="T", message="M")["jobId"]
        return self.store.update(job, state=state)

    def service(self, active, waiting=0):
        """systemd: whether the job's unit runs. Sending a signal to no unit fails."""
        def run_command(command, timeout):
            asked.append(command)
            if command[1] == "show":
                return f"ActiveState={active}\nJob={waiting}\n"
            if active == "inactive":
                raise jobs.dbus.exceptions.DBusException("no such unit")
        asked = []
        return types.SimpleNamespace(run_command=run_command, asked=asked, sender_uid=lambda _sender: 1000,
                                     require=lambda *_: None)

    def test_a_unit_that_ended_ends_its_record(self):
        ends = {"cancelling": "cancelled", "pausing": "paused", "running": "failed", "queued": "queued", "paused": "paused",
                "succeeded": "succeeded", "failed": "failed", "blocked": "blocked", "needs-attention": "needs-attention"}
        for state, end in ends.items():
            job = self.record(state)["jobId"]
            self.assertEqual(end, self.store.unit_ended(job)["state"], state)
        self.assertEqual("failed", self.store.unit_ended(self.record("queued")["jobId"], failed=True)["state"])
        self.assertEqual("interrupted", self.store.unit_ended(self.record("running")["jobId"])["reason"])

    def test_cancel_ends_a_job_that_has_no_unit(self):
        for active, end in (("active", "cancelling"), ("inactive", "cancelled")):
            operations = jobs.JobOperations(self.service(active), self.store)
            job = self.record("running")["jobId"]
            self.assertEqual(end, json.loads(operations.cancel(job, ":1.2"))["state"])

    def test_cancel_reaches_the_unit_of_the_jobs_kind(self):
        for kind, unit in (("download.http", "appmage-download-worker@"), ("disk.format", "appmage-disk-job@"), ("storage.x", "appmage-job@")):
            service = self.service("active")
            jobs.JobOperations(service, self.store).cancel(self.record("running", kind)["jobId"], ":1.2")
            self.assertTrue(service.asked[0][-1].startswith(unit), service.asked)

    def at_start(self, *unit):
        """Root1 starts: what it does with the jobs of before."""
        operations = jobs.JobOperations(self.service(*unit), self.store)
        operations.settle(operations.left_over())

    def test_at_the_start_only_jobs_without_a_unit_are_ended(self):
        for state in ("running", "queued"):
            job = self.record(state)["jobId"]
            self.at_start("active")
            self.assertEqual(state, self.store.get(job)["state"])
            self.at_start("inactive", 417)
            self.assertEqual(state, self.store.get(job)["state"], "its start still waits")
            self.at_start("inactive")
            ended = self.store.get(job)
            self.assertEqual(("failed", "interrupted"), (ended["state"], ended["reason"]), state)
            self.assertIsNotNone(ended["endedAt"])

    def test_the_clock_does_not_decide_what_is_left_over(self):
        """A computer without a clock of its own starts in the past: its jobs then seem to be made later."""
        job = self.record("queued")["jobId"]
        with mock.patch.object(jobs.time, "time", return_value=1000.0):
            self.at_start("inactive")
        self.assertEqual("failed", self.store.get(job)["state"])

    def test_a_job_made_or_resumed_since_the_start_is_left_alone(self):
        operations = jobs.JobOperations(self.service("inactive"), self.store)
        resumed = self.record("queued")["jobId"]
        left_over = operations.left_over()
        new = self.record("queued")["jobId"]
        self.store.update(resumed, state="queued", phase="resuming")
        operations.settle(left_over)
        self.assertEqual(["queued", "queued"], [self.store.get(job)["state"] for job in (new, resumed)])

    def test_a_damaged_record_is_set_aside_and_the_other_jobs_go_on(self):
        whole = self.record("queued")
        self.store.path_for(whole["jobId"]).unlink()
        without = {key: value for key, value in whole.items() if key != "createdAt"}
        damaged = {"empty": b"", "zeros": bytes(300), "half": json.dumps(whole).encode()[:150], "no text": b"\xff\xfe{", "null": b"null",
                   "a list": b"[]", "a number": b"7", "a field missing": without, "a wrong type": {**whole, "generation": "1"},
                   "a wrong state": {**whole, "state": ["queued"]}, "no kind": {**whole, "kind": None}}
        for name, content in damaged.items():
            path = self.store.path_for(self.record("queued")["jobId"])
            if isinstance(content, dict):
                content = json.dumps({**content, "jobId": path.stem}).encode()
            path.write_bytes(content)
            self.left_with_a_good_one(name, path, lambda aside, content=content: self.assertEqual(content, aside.read_bytes()))

    def test_a_record_that_could_not_be_read_once_stays(self):
        """A passing error of the disk says nothing about the record."""
        jobs_of_before = {self.record(state)["jobId"]: state for state in ("running", "queued", "needs-attention")}
        for unread, state in jobs_of_before.items():
            good = self.record("queued")["jobId"]
            operations = jobs.JobOperations(self.service("inactive"), self.store)
            read, failed = pathlib.Path.read_text, []

            def fails_once(path, *args, **options):
                if path.stem == unread and not failed:
                    failed.append(path)
                    raise OSError(errno.EIO, "Input/output error")
                return read(path, *args, **options)
            before = self.store.path_for(unread).read_bytes()
            with self.subTest(state), mock.patch.object(pathlib.Path, "read_text", fails_once), self.assertLogs(jobs.LOG, "ERROR") as said:
                left_over = operations.left_over()
            with self.subTest(state):
                self.assertEqual(1, len(failed))
                self.assertIn(unread, said.output[0])
                self.assertEqual(before, self.store.path_for(unread).read_bytes())
                self.assertEqual([], list(self.store.root.glob("*.damaged")))
                operations.settle(left_over)
                self.assertEqual("failed", self.store.get(good)["state"])
                self.at_start("inactive")
                self.assertIn(unread, {record["jobId"] for record in self.store.list()})

    def test_a_record_that_cannot_be_read_at_all_stays_and_stops_nobody(self):
        unread, good = self.record("needs-attention")["jobId"], self.record("queued")["jobId"]
        get = self.store.get

        def fails(job_id):
            if job_id == unread:
                raise OSError(errno.EMFILE, "Too many open files")
            return get(job_id)
        operations = jobs.JobOperations(self.service("inactive"), self.store)
        with mock.patch.object(self.store, "get", fails), self.assertLogs(jobs.LOG, "ERROR") as said:
            operations.settle(operations.left_over())
        self.assertEqual("failed", self.store.get(good)["state"])
        self.assertEqual(1, len(said.output))
        self.assertEqual("needs-attention", self.store.get(unread)["state"], "listed again at the next start")

    def test_what_is_no_plain_file_is_set_aside_too(self):
        path = self.store.path_for(self.record("queued")["jobId"])
        path.unlink()
        path.mkdir()
        self.left_with_a_good_one("a folder", path, lambda aside: self.assertTrue(aside.is_dir()))
        link = self.store.path_for(str(jobs.uuid.uuid4()))
        link.symlink_to(link)
        self.left_with_a_good_one("a loop", link, lambda aside: self.assertTrue(aside.is_symlink()))

    def left_with_a_good_one(self, name, path, kept):
        good, running = self.record("queued")["jobId"], self.record("running")["jobId"]
        operations = jobs.JobOperations(self.service("inactive"), self.store)
        with self.subTest(name), self.assertLogs(jobs.LOG, "ERROR") as said:
            left_over = operations.left_over()
        with self.subTest(name):
            self.assertEqual({good, running}, {record["jobId"] for record in left_over})
            self.assertEqual(1, len(said.output))
            self.assertIn(path.stem, said.output[0])
            self.assertFalse(os.path.lexists(path))
            kept(path.with_name(f"{path.name}.damaged"))
            operations.settle(left_over)
            self.assertEqual(["failed", "failed"], [self.store.get(job)["state"] for job in (good, running)])

    def test_one_job_that_fails_to_get_its_end_does_not_stop_the_others(self):
        operations = jobs.JobOperations(self.service("inactive"), self.store)
        records = [self.record("queued") for _ in range(2)]
        self.store.path_for(records[0]["jobId"]).unlink()
        with self.assertLogs(jobs.LOG, "ERROR"):
            operations.settle(records)
        self.assertEqual("failed", self.store.get(records[1]["jobId"])["state"])

    def test_root1_starts_when_the_jobs_cannot_be_read(self):
        operations = jobs.JobOperations(self.service("inactive"), self.store)
        with mock.patch.object(self.store, "ensure", side_effect=OSError("read-only")), self.assertLogs(jobs.LOG, "ERROR"):
            self.assertEqual([], operations.left_over())

    def test_root1_looks_for_them_before_it_starts_anything(self):
        start = (MODULES / "appmage-dbus-server.py").read_text().split("def __init__(self, bus):")[1].split("\n    def ")[0]
        self.assertLess(start.index("self.jobs.left_over()"), start.index("self.reconcile_drives()"))
        self.assertIn("self.jobs.settle(left_over)", start)

    def test_a_job_that_waits_for_a_decision_or_a_scanner_is_no_left_over(self):
        for state in ("blocked", "paused", "needs-attention", "succeeded"):
            job = self.record(state)["jobId"]
            self.at_start("inactive")
            self.assertEqual(state, self.store.get(job)["state"])

    def test_a_job_that_has_ended_keeps_its_end(self):
        job = self.record("succeeded")["jobId"]
        self.assertEqual("succeeded", self.store.update(job, state="cancelling")["state"])
        self.assertEqual({"a": 1}, self.store.update(job, metadata={"a": 1})["metadata"])
        # The record was read before the end was written, as when the two meet.
        service = self.service("active")
        operations = jobs.JobOperations(service, self.store)
        record = {**self.store.get(job), "state": "running"}
        with mock.patch.object(self.store, "get", side_effect=[record, self.store.get(job)]):
            self.assertEqual("succeeded", json.loads(operations.cancel(job, ":1.2"))["state"])
        self.assertEqual([], service.asked)

    def test_two_programs_change_one_record_one_after_the_other(self):
        job = self.record("running")["jobId"]
        code = ("import sys, types; sys.modules['dbus'] = types.SimpleNamespace(DBusException=Exception, "
                "exceptions=types.SimpleNamespace(DBusException=Exception)); from appmage_dbus_server import jobs\n"
                f"store = jobs.JobStore({self.temp.name!r})\n"
                f"for _ in range(100): store.update({job!r}, progress=1)")
        before = self.store.get(job)["generation"]
        programs = [subprocess.Popen([sys.executable, "-c", code], env={"PYTHONPATH": str(MODULES)}) for _ in range(3)]
        for program in programs:
            self.assertEqual(0, program.wait(timeout=60))
        self.assertEqual(before + 300, self.store.get(job)["generation"], "no change is lost")

    def test_every_job_unit_settles_its_record_when_it_ends(self):
        units = ROOT / "mkosi.extra/usr/lib/systemd/system"
        for kind in ("download.http", "disk.format", "storage.x"):
            unit = jobs.job_unit({"kind": kind, "jobId": ""})
            self.assertIn("\nExecStopPost=/usr/lib/appmage/appmage-job-ended %i\n", (units / unit).read_text(), unit)

    def test_the_program_of_execstoppost_ends_the_record(self):
        job = self.record("cancelling")["jobId"]
        code = ("import runpy, sys, types; sys.modules['dbus'] = types.SimpleNamespace(DBusException=Exception, "
                "exceptions=types.SimpleNamespace(DBusException=Exception)); from appmage_dbus_server import jobs; "
                f"jobs.JobStore.__init__.__defaults__ = ({self.temp.name!r},); sys.argv = ['x', {job!r}]; "
                f"runpy.run_path({str(MODULES / 'appmage-job-ended')!r}, run_name='__main__')")
        subprocess.run([sys.executable, "-c", code], check=True, env={"PYTHONPATH": str(MODULES)}, timeout=30)
        self.assertEqual("cancelled", self.store.get(job)["state"])

    def test_a_worker_that_was_told_to_stop_before_it_started_does_nothing(self):
        for name in ("appmage-job-worker", "appmage-download-worker"):
            loader = SourceFileLoader(name.replace("-", "_") + "_stopped", str(MODULES / name))
            worker = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(worker)
            handler = mock.Mock(return_value=True)
            for asked, end in (("cancelling", "cancelled"), ("pausing", "paused"), ("paused", "paused")):
                job = self.record(asked, "test.job")["jobId"]
                with mock.patch.object(worker, "JobStore", lambda: self.store), mock.patch.object(worker, "HANDLERS", {"test.job": handler}), \
                        mock.patch.object(worker.signal, "signal"), mock.patch.object(sys, "argv", [name, job]):
                    self.assertEqual(0, worker.main())
                self.assertEqual(end, self.store.get(job)["state"])
            handler.assert_not_called()

    def test_a_cancel_that_lands_while_the_worker_starts_is_not_written_over(self):
        """Cancelled at once, 1 of 14 downloads went on: the worker had read "queued" and then wrote "running"."""
        for name in ("appmage-job-worker", "appmage-download-worker"):
            loader = SourceFileLoader(name.replace("-", "_") + "_racing", str(MODULES / name))
            worker = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(worker)
            handler, job = mock.Mock(return_value=True), self.record("queued", "test.job")["jobId"]
            root1, asked = jobs.JobStore(self.store.root), []

            class Racing(jobs.JobStore):
                """Root1 writes "cancelling" as soon as the worker has read the record, if the lock lets it."""
                def get(self, job_id):
                    record = super().get(job_id)
                    if not asked:
                        asked.append(threading.Thread(target=root1.update, args=(job_id,), kwargs={"state": "cancelling"}))
                        asked[0].start()
                        asked[0].join(0.3)
                    return record

            def signalled(_metadata, *_rest):
                # The cancel came after the start, so the worker hears the signal.
                asked[0].join(5)
                (worker._sig if hasattr(worker, "_sig") else worker.handle_signal)(worker.signal.SIGINT, None)
                return "stopped" if hasattr(worker, "_sig") else False
            handler.side_effect = signalled
            states, write = [], jobs.JobStore._write

            def written(store, record):
                states.append(record["state"])
                write(store, record)
            with mock.patch.object(worker, "JobStore", lambda: Racing(self.store.root)), mock.patch.object(worker, "HANDLERS", {"test.job": handler}), \
                    mock.patch.object(worker.signal, "signal"), mock.patch.object(sys, "argv", [name, job]), \
                    mock.patch.object(jobs.JobStore, "_write", written):
                self.assertEqual(0, worker.main())
            self.assertEqual(["running", "cancelling", "cancelled"], states)


if __name__ == "__main__":
    unittest.main()
