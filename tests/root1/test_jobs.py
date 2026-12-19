from __future__ import annotations

import importlib
import json
import pathlib
import sys
import tempfile
import types
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
MODULES = ROOT / "mkosi.extra/usr/lib/appmage"


class FakeDBusException(Exception):
    def __init__(self, message, name=None):
        super().__init__(message)
        self.name = name


sys.modules.setdefault(
    "dbus", types.SimpleNamespace(
        DBusException=FakeDBusException,
        exceptions=types.SimpleNamespace(DBusException=FakeDBusException),
    )
)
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


if __name__ == "__main__":
    unittest.main()
