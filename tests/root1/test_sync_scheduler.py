from __future__ import annotations

import pathlib
import os
import sys
import tempfile
import types
import unittest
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
from appmage_storage_server.backup import BackupStore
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
        value._backup_retry={}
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
