"""A reused numeric UID never sees the previous account's root-owned records.

Records are bound to the homed account UUID resolved by root. Each test
creates records as one account, then changes the account behind the same UID
and checks that list, get and authorization no longer return them.
"""
import json
import pathlib
import sys
import tempfile
import types
import unittest


class FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name


sys.modules.setdefault("dbus", types.SimpleNamespace(
    DBusException=FakeDBusException,
    exceptions=types.SimpleNamespace(DBusException=FakeDBusException)))
ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity  # noqa: E402
from appmage_dbus_server.auth import Resource, Subject, authorize  # noqa: E402
from appmage_dbus_server.interactions import InteractionOperations, InteractionStore  # noqa: E402
from appmage_dbus_server.jobs import JobOperations, JobStore  # noqa: E402
from appmage_security_server.security import SecurityEventStore  # noqa: E402

FIRST, SECOND = "a" * 32, "b" * 32
UID = 60100


class ReusedUidTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.accounts = {UID: FIRST}
        previous = owner_identity.RESOLVER
        owner_identity.RESOLVER = lambda uid: self.accounts.get(uid)
        self.addCleanup(setattr, owner_identity, "RESOLVER", previous)
        self.service = types.SimpleNamespace(sender_uid=lambda sender: int(sender))

    def reuse_uid(self):
        self.accounts[UID] = SECOND

    def test_job_history_is_hidden_from_the_next_account_with_the_same_uid(self):
        store = JobStore(self.root / "jobs")
        record = store.create(kind="download.http", owner_uid=UID, title="tax-return.pdf", message="Done")
        self.assertEqual(FIRST, record["ownerUuid"])
        ops = JobOperations(self.service, store)
        self.assertEqual(1, len(json.loads(ops.list(str(UID)))))
        self.reuse_uid()
        self.assertEqual([], json.loads(ops.list(str(UID))))
        with self.assertRaises(sys.modules["dbus"].exceptions.DBusException):
            ops.get(record["jobId"], str(UID))
        # Root still sees everything.
        self.assertEqual(1, len(json.loads(ops.list("0"))))

    def test_pending_decisions_cannot_be_seen_or_answered_by_the_next_account(self):
        store = InteractionStore(self.root / "interactions")
        request = store.create(origin="security", owner_uid=UID, severity="critical",
                               message_token="appmage.security.detection",
                               actions=["delete", "keep-blocked"])
        self.reuse_uid()
        ops = InteractionOperations(types.SimpleNamespace(
            sender_uid=lambda sender: int(sender), authorize=lambda *a, **k: None), store)
        self.assertEqual([], json.loads(ops.list(str(UID))))
        with self.assertRaises(sys.modules["dbus"].exceptions.DBusException):
            ops.get(request["requestId"], str(UID))
        with self.assertRaises(sys.modules["dbus"].exceptions.DBusException):
            ops.respond(request["requestId"], 1, "delete", str(UID))
        self.assertEqual("pending", store.get(request["requestId"])["state"])

    def test_security_events_are_hidden_from_the_next_account(self):
        store = SecurityEventStore(self.root / "security")
        store.create(ownerUid=UID, origin="backup-restore", verdict="malicious")
        self.assertEqual(1, len(store.list(UID)))
        self.reuse_uid()
        self.assertEqual([], store.list(UID))

    def test_storage_records_authorize_only_the_bound_account(self):
        record = owner_identity.stamp({"ownerUid": UID})
        resource = Resource(kind="storage.account", id="x", owner_uid=UID,
                            owner_uuid=record.get("ownerUuid"))
        self.assertTrue(authorize(Subject(UID), "read", resource).is_allowed())
        self.reuse_uid()
        for action in ("read", "update", "delete", "run"):
            self.assertFalse(authorize(Subject(UID), action, resource).is_allowed(), action)
        # Self-assignment must not reopen the old owner's record.
        resource.assigned_uids = [UID]
        self.assertFalse(authorize(Subject(UID), "read", resource).is_allowed())
        self.assertTrue(authorize(Subject(0), "read", resource).is_allowed())

    def test_new_resources_are_not_compared(self):
        resource = Resource(kind="storage.account", id="new", owner_uid=UID)
        self.assertTrue(authorize(Subject(UID), "create", resource).is_allowed())

    def test_legacy_record_belongs_only_to_an_account_without_a_uuid(self):
        legacy = {"ownerUid": UID}
        self.accounts[UID] = None
        self.assertTrue(owner_identity.owns(legacy, UID))
        self.accounts[UID] = FIRST
        self.assertFalse(owner_identity.owns(legacy, UID))

    def test_unavailable_identity_fails_closed(self):
        def unavailable(uid):
            raise owner_identity.IdentityUnavailable("homed down")
        owner_identity.RESOLVER = unavailable
        with self.assertRaises(owner_identity.IdentityUnavailable):
            owner_identity.owns({"ownerUid": UID, "ownerUuid": FIRST}, UID)

    def test_upgrade_binds_existing_records_once_and_never_rebinds_others(self):
        jobs = self.root / "storage/jobs"
        jobs.mkdir(parents=True)
        (jobs / "mine.json").write_text(json.dumps({"ownerUid": UID}))
        (jobs / "bound.json").write_text(json.dumps({"ownerUid": UID, "ownerUuid": SECOND}))
        (jobs / "other.json").write_text(json.dumps({"ownerUid": UID + 1}))
        self.assertEqual(1, owner_identity.stamp_legacy(UID, FIRST, root=self.root))
        self.assertEqual(0, owner_identity.stamp_legacy(UID, FIRST, root=self.root))
        self.assertEqual(FIRST, json.loads((jobs / "mine.json").read_text())["ownerUuid"])
        self.assertEqual(SECOND, json.loads((jobs / "bound.json").read_text())["ownerUuid"])
        self.assertNotIn("ownerUuid", json.loads((jobs / "other.json").read_text()))
        self.assertEqual(0o600, (jobs / "mine.json").stat().st_mode & 0o777)

    def test_system_uids_have_no_identity(self):
        self.accounts.update({0: FIRST, 961: FIRST})
        self.assertIsNone(owner_identity.resolve(0))
        self.assertIsNone(owner_identity.resolve(961))


class RetirementAcrossSubvolumesTests(unittest.TestCase):
    """storage and security are btrfs subvolumes on a real system: a rename
    from the state directory into storage/.retired fails with EXDEV (found on
    a test VM: every removal of an account with home-data status failed)."""

    def test_entries_retire_and_restore_within_their_own_file_system(self):
        import errno
        import os
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            for relative in ("storage/jobs", "security/events", "home-data", "home-data-migrated/1001-docs"):
                (root / relative).mkdir(parents=True)
            (root / "storage/jobs/j.json").write_text(json.dumps({"ownerUid": 1001}))
            (root / "security/events/e.json").write_text(json.dumps({"ownerUid": 1001}))
            (root / "home-data/1001.json").write_text("{}")
            devices = {"storage": 2, "security": 3}

            def device(path):
                parts = pathlib.Path(path).relative_to(root).parts
                return devices.get(parts[0], 1) if parts else 1

            real_replace = os.replace

            def replace(source, target):
                if device(source) != device(target):
                    raise OSError(errno.EXDEV, "Invalid cross-device link")
                return real_replace(source, target)

            with patch.object(owner_identity, "_device", device, create=True), patch.object(owner_identity.os, "replace", replace):
                moved = owner_identity.retire_records(1001, "v", root=root)
                self.assertEqual(4, len(moved))
                self.assertTrue((root / "storage/.retired/v/storage/jobs/j.json").exists())
                self.assertTrue((root / "security/.retired/v/security/events/e.json").exists())
                self.assertTrue((root / ".retired/v/home-data/1001.json").exists())
                self.assertTrue((root / ".retired/v/home-data-migrated/1001-docs").is_dir())
                self.assertIsNotNone(owner_identity.last_retirement(1001, root))
                owner_identity.restore_records(moved, "v", root=root)
            for relative in ("storage/jobs/j.json", "security/events/e.json", "home-data/1001.json", "home-data-migrated/1001-docs"):
                self.assertTrue((root / relative).exists(), relative)


if __name__ == "__main__":
    unittest.main()
