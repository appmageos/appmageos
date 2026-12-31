from __future__ import annotations

import errno
import json
import pathlib
import os
import sys
import tempfile
import types
import unittest
import uuid
from unittest import mock
from gi.repository import GLib

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed

from appmage_storage_server.scheduler import (
    DEFAULT_REMOTE_INTERVAL_MS, SETTLE_MS, StorageScheduler, backup_next_due,
    get_remote_interval_ms,
)
from appmage_storage_server.sync import SyncPolicyStore
from appmage_dbus_server.jobs import JobStore
from appmage_storage_server.backup import BackupStore
from appmage_storage_server.drives import DriveStore
from appmage_storage_server.home_sync import HomeSyncStore
from appmage_storage_server.store import AccountStore
from appmage_storage_server.schemas import backup_policy_request


ACCOUNT = "123e4567-e89b-12d3-a456-426614174000"


def policy(store):
    record = store.create({"label":"P","accountId":ACCOUNT,"sourceKind":"shared-data",
        "assignedUid":None,"relativePath":"projects","remotePrefix":"remote","mode":"two-way",
        "deleteLimit":100,"enabled":True},1000)
    return store.update(record["policyId"],sentinelEstablished=True,state="idle",reason="initialized")


class SchedulerTests(unittest.TestCase):
    def scheduler(self, store, current=10_000):
        value=StorageScheduler.__new__(StorageScheduler)
        value._backup_retry={};value._policy_retry={}
        value.store=store;value.clock=lambda:current;value.wake=mock.Mock()
        return value

    def test_local_burst_coalesces_into_one_persisted_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            store=SyncPolicyStore(directory);record=policy(store);scheduler=self.scheduler(store)
            scheduler.mark_dirty(record["policyId"],"local-change")
            first=store.get(record["policyId"])
            scheduler.mark_dirty(record["policyId"],"local-change")
            second=store.get(record["policyId"])
            self.assertTrue(second["dirty"]);self.assertEqual(10_000+SETTLE_MS,second["dueAt"])
            self.assertEqual(first["triggerGeneration"]+1,second["triggerGeneration"])

    def test_next_remote_reconciliation_is_persisted_not_polled(self):
        with tempfile.TemporaryDirectory() as directory:
            store=SyncPolicyStore(directory);record=policy(store);scheduler=self.scheduler(store)
            self.assertEqual(10_000+DEFAULT_REMOTE_INTERVAL_MS,scheduler._next_due())
            self.assertEqual(10_000+DEFAULT_REMOTE_INTERVAL_MS,store.get(record["policyId"])["nextRemoteCheckAt"])

    def test_remote_interval_respects_policy_and_invalid_values_use_default(self):
        for payload, expected in (
            ({"remoteIntervalMs": 60_000}, 60_000),
            ({"syncIntervalMs": 90_000}, 90_000),
            ({"remoteIntervalMs": 60_000, "syncIntervalMs": 90_000}, 60_000),
            ({"remoteIntervalMs": -1}, DEFAULT_REMOTE_INTERVAL_MS),
            ({"remoteIntervalMs": "invalid"}, DEFAULT_REMOTE_INTERVAL_MS),
            ({}, DEFAULT_REMOTE_INTERVAL_MS),
            (None, DEFAULT_REMOTE_INTERVAL_MS),
        ):
            with self.subTest(payload=payload):
                self.assertEqual(expected, get_remote_interval_ms(payload))

    def test_existing_remote_deadline_is_retained_across_wakes(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SyncPolicyStore(directory)
            record = policy(store)
            store.update(record["policyId"], nextRemoteCheckAt=42_000)
            scheduler = self.scheduler(store)
            self.assertEqual(42_000, scheduler._next_due())
            scheduler.clock = lambda: 11_000
            self.assertEqual(42_000, scheduler._next_due())

    def test_suspended_policy_drops_local_events_until_admin_recovery(self):
        with tempfile.TemporaryDirectory() as directory:
            store=SyncPolicyStore(directory);record=policy(store)
            store.update(record["policyId"],state="suspended",reason="worker-failed")
            scheduler=self.scheduler(store);scheduler.mark_dirty(record["policyId"])
            self.assertFalse(store.get(record["policyId"])["dirty"]);scheduler.wake.assert_not_called()

    def test_backup_deadline_is_persisted_and_boot_decoupled(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);syncs=SyncPolicyStore(root);backups=BackupStore(root)
            backup=backups.create(backup_policy_request({"label":"Daily","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}],"schedule":"daily","allowMetered":True}),1000)
            backups.update(backup["backupId"],repositoryState="ready")
            scheduler=self.scheduler(syncs);scheduler.service=types.SimpleNamespace(storage_backup=types.SimpleNamespace(store=backups))
            due=scheduler._next_due();self.assertEqual(backup_next_due(backup["schedule"],backup["createdAt"]),due)
            self.assertEqual(due,backups.get(backup["backupId"])["nextRunAt"])

    def test_backup_waits_on_a_metered_network_and_not_on_an_unknown_one(self):
        leaf = lambda state: {"state": state, "evidence": {}}
        scheduler = object.__new__(StorageScheduler)
        def reason(metering, **backup):
            operational = {"network.internet": leaf("available"), "network.metering": leaf(metering),
                "power.backgroundWork": leaf("available"), "disk.varSpace": leaf("available")}
            scheduler.service = types.SimpleNamespace(storage_accounts=types.SimpleNamespace(store=None),
                platform=types.SimpleNamespace(refresh=lambda emit: {"operational": operational}))
            with mock.patch("appmage_storage_server.scheduler.account_for", return_value={"health": "usable"}):
                return scheduler._backup_reason(backup)
        self.assertEqual("metered-network", reason("degraded"))
        self.assertIsNone(reason("degraded", allowMetered=True))
        self.assertIsNone(reason("available"))
        self.assertIsNone(reason("unknown"), "nobody can say whether it is metered: the backup must not stay away for ever")

    def test_box_backup_retains_deadline_and_dependency_during_identity_loss(self):
        from uuid import uuid4
        user = types.SimpleNamespace(identity=uuid4())
        with tempfile.TemporaryDirectory() as root, mock.patch(
                "appmage_storage_server.backup.registered_account", return_value=user) as lookup:
            store = BackupStore(root)
            def create(source):
                policy = store.create(backup_policy_request({"label":"Daily", "accountId":ACCOUNT,
                    "sources":[source], "schedule":"daily"}),1000)
                return store.update(policy["backupId"], repositoryState="ready", nextRunAt=10000)
            box = create({"classId":"box-home", "assignedUid":1000, "boxId":str(uuid4())})
            lookup.return_value = None
            self.assertEqual(store.list(), [])
            self.assertTrue(store.has_reference(ACCOUNT))
            other = create({"classId":"machine-config"})
            scheduler = self.scheduler(SyncPolicyStore(root))
            operations = types.SimpleNamespace(store=BackupStore(root), _start=mock.Mock())
            scheduler.service = types.SimpleNamespace(storage_backup=operations)
            scheduler._backup_reason = lambda _: None
            lookup.reset_mock()
            self.assertEqual(scheduler._next_due(), 10000)
            lookup.assert_not_called()
            scheduler._run_due()
            operations._start.assert_called_once()
            self.assertEqual(operations._start.call_args.args[0]["backupId"], other["backupId"])
            self.assertEqual(scheduler._next_due(), 10000 + DEFAULT_REMOTE_INTERVAL_MS)
            scheduler.clock = lambda: 10000 + DEFAULT_REMOTE_INTERVAL_MS
            lookup.return_value = types.SimpleNamespace(identity=uuid4())
            scheduler._run_due()
            operations._start.assert_called_once()
            lookup.return_value = user
            scheduler.clock = lambda: 10000 + 2 * DEFAULT_REMOTE_INTERVAL_MS
            scheduler._run_due()
            self.assertEqual(operations._start.call_count, 2)
            self.assertEqual(operations._start.call_args.args[0]["backupId"], box["backupId"])
            self.assertGreater(store.get(box["backupId"])["nextRunAt"], scheduler.clock())

    def test_unavailable_backup_directory_keeps_one_shot_timer_alive(self):
        with tempfile.TemporaryDirectory() as root:
            scheduler = self.scheduler(SyncPolicyStore(root))
            operations = types.SimpleNamespace(store=BackupStore(root), _start=mock.Mock())
            scheduler.service = types.SimpleNamespace(storage_backup=operations)
            with mock.patch.object(operations.store, "schedules", side_effect=OSError):
                self.assertEqual(scheduler._next_due(), scheduler.clock() + DEFAULT_REMOTE_INTERVAL_MS)
                scheduler._run_due()
                operations._start.assert_not_called()
                scheduler.wake.assert_called_once()
            self.assertIsNone(scheduler._next_due())

    def test_granular_backup_schedules_are_bounded_and_calculated(self):
        hourly=backup_policy_request({"label":"Frequent","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}],"schedule":{"mode":"interval","every":6,"unit":"hours"}})
        weekly=backup_policy_request({"label":"Weekdays","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}],"schedule":{"mode":"weekly","time":"23:15","weekdays":[1,3,5]}})
        self.assertEqual(6*60*60_000,backup_next_due(hourly["schedule"],10_000)-10_000)
        self.assertIsInstance(backup_next_due(weekly["schedule"],10_000),int)
        with self.assertRaises(ValueError):backup_policy_request({"label":"Bad","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}],"schedule":{"mode":"interval","every":0,"unit":"hours"}})

    WRONG = {"null": None, "a list": [], "a number": 7, "deep": "[" * 100_000, "another's": {"its name": ACCOUNT},
             "no time": {"createdAt": "yesterday"}, "no account": {"accountId": 5}}

    def test_what_is_no_record_is_set_aside_in_every_store_and_the_rest_is_listed(self):
        for kind, (field, folder, base) in {AccountStore: ("accountId", "accounts", {}), SyncPolicyStore: ("policyId", "sync-policies", {}),
                DriveStore: ("driveId", "drives", {"schemaVersion": 2, "label": "D", "assignmentMode": "users", "assignedUids": [1000]}), HomeSyncStore: ("homeSyncId", "home-sync", {}),
                BackupStore: ("backupId", "backup-policies", {})}.items():
            for name, wrong in self.WRONG.items():
                if kind is AccountStore and name == "no account":
                    continue  # that field is its name
                with self.subTest(kind.__name__, wrong=name), tempfile.TemporaryDirectory() as directory, self.assertLogs("appmage-dbus-server.records", "ERROR"):
                    store, place = kind(directory), pathlib.Path(directory) / folder
                    store._dir()
                    good, bad = str(uuid.uuid4()), place / f"{uuid.uuid4()}.json"
                    whole = {**base, "accountId": ACCOUNT, "sourceKind": "shared-data", "ownerUid": 1000, "createdAt": 5}
                    (place / f"{good}.json").write_text(json.dumps({**whole, field: good}))
                    wrong = {field: ACCOUNT} if name == "another's" else wrong
                    text = wrong if name == "deep" else json.dumps({**whole, field: bad.stem, **wrong} if isinstance(wrong, dict) and wrong else wrong)
                    bad.write_text(text)
                    self.assertEqual([good], [record[field] for record in store.list()])
                    aside, = place.glob("*.corrupt.*")
                    self.assertEqual(text, aside.read_text(), "it is kept")
                    told = [(job["state"], job["metadata"]) for job in JobStore(pathlib.Path(directory) / "jobs").list(1000)]
                    self.assertEqual([("failed", {"what": folder})] if '"ownerUid"' in text else [], told, "its owner hears of it")

    def test_a_record_that_cannot_be_read_just_now_stays(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SyncPolicyStore(directory); record = policy(store)
            with mock.patch.object(pathlib.Path, "read_bytes", side_effect=OSError(errno.EIO, "Input/output error")), \
                    mock.patch.object(pathlib.Path, "read_text", side_effect=OSError(errno.EIO, "Input/output error")):
                self.assertEqual([], store.list())
            self.assertEqual([record["policyId"]], [item["policyId"] for item in store.list()])

    def test_a_field_of_the_wrong_type_stops_neither_root1_nor_the_other_policies(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SyncPolicyStore(directory); good = policy(store); bad = policy(store)
            store.update(good["policyId"], nextRemoteCheckAt=9_000)
            store.update(bad["policyId"], nextRemoteCheckAt=["soon"], dirty=True, dueAt="now")
            service = mock.Mock(); service.storage_backup.store.schedules.return_value = []
            service.storage_sync._start.return_value = {"jobId": "new"}
            with mock.patch.object(GLib, "timeout_add") as timer, mock.patch.object(StorageScheduler, "_rebuild_watch"):
                scheduler = StorageScheduler(service, store, clock=lambda: 10_000)
                with mock.patch("appmage_storage_server.scheduler.dependency_reason", return_value=None):
                    scheduler._run_due()
            self.assertEqual([good["policyId"]], [call.args[0]["policyId"] for call in service.storage_sync._start.call_args_list])
            self.assertEqual(DEFAULT_REMOTE_INTERVAL_MS, timer.call_args.args[0], "and no timer that fires at once, again and again")

    def test_a_policy_that_cannot_be_written_is_tried_again_later(self):
        with tempfile.TemporaryDirectory() as directory:
            store = SyncPolicyStore(directory); record = policy(store)
            store.update(record["policyId"], nextRemoteCheckAt=9_000)
            scheduler = self.scheduler(store); scheduler.service = mock.Mock()
            scheduler.service.storage_backup.store.schedules.return_value = []
            with mock.patch.object(store, "update", side_effect=OSError(errno.ENOSPC, "No space left")):
                scheduler._run_due()
            self.assertEqual(10_000 + DEFAULT_REMOTE_INTERVAL_MS, scheduler._next_due())

    def test_a_job_that_is_no_record_does_not_end_the_watch(self):
        with tempfile.TemporaryDirectory() as directory:
            jobs = JobStore(directory); scheduler = self.scheduler(None); scheduler.service = mock.Mock()
            scheduler.service.jobs.store = jobs; scheduler._watch_buffer = b""; scheduler._paths = {}
            good = jobs.create(kind="test.one", owner_uid=1000, title="t", message="m")
            bad = jobs.path_for(str(uuid.uuid4())); bad.write_text("[]")
            reader, writer = os.pipe(); os.set_blocking(reader, False)
            os.write(writer, f"{bad}\n{jobs.path_for(good['jobId'])}\n".encode())
            with os.fdopen(reader, "rb", buffering=0) as stream, \
                    mock.patch.object(scheduler, "_handle_event_path", scheduler._job_changed):
                self.assertTrue(scheduler._on_event(stream, GLib.IO_IN))
            os.close(writer)
            scheduler.service.JobChanged.assert_called_once_with(good["jobId"])

    def test_inotify_wake_drains_every_buffered_job_transition(self):
        scheduler=StorageScheduler.__new__(StorageScheduler)
        scheduler._watch_buffer=b"";scheduler._watch=1;scheduler._paths={}
        scheduler._job_changed=mock.Mock();scheduler._rebuild_watch=mock.Mock()
        read_fd,write_fd=os.pipe()
        try:
            os.set_blocking(read_fd,False)
            os.write(write_fd,b"/var/lib/appmage/storage/jobs/one.json\n/var/lib/appmage/storage/jobs/two.json\n")
            with os.fdopen(read_fd,"rb",buffering=0,closefd=False) as stream:
                self.assertTrue(scheduler._on_event(stream,GLib.IO_IN))
            self.assertEqual(2,scheduler._job_changed.call_count)
        finally:
            os.close(read_fd);os.close(write_fd)


if __name__ == "__main__": unittest.main()
