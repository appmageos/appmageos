"""0.2 homed accounts receive a persistent UUID at boot, once."""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import account_identity_upgrade as upgrade  # noqa: E402
from appmage_dbus_server import owner_identity  # noqa: E402

UID = 1000


class AccountIdentityUpgradeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        self.private, self.public = self.home / "local.private", self.home / "local.public"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(self.private)], check=True)
        subprocess.run(["openssl", "pkey", "-in", str(self.private), "-pubout", "-out", str(self.public)], check=True)
        self.records = self.root / "state"
        jobs = self.records / "storage/jobs"
        jobs.mkdir(parents=True)
        (jobs / "old.json").write_text(json.dumps({"ownerUid": UID, "title": "history"}))
        self.identity = self.home / "alice.identity"
        record = {"userName": "alice", "uid": UID, "disposition": "regular", "storage": "directory",
                  "realName": "Ålice Ünicode", "lastChangeUSec": 5, "privileged": {"hashedPassword": ["x"]},
                  "binding": {"m": {"uid": UID}}, "status": {"m": {"state": "inactive"}}}
        payload = upgrade.canonical(record)
        record["signature"] = [{"data": upgrade.sign(payload, self.private), "key": self.public.read_text()}]
        self.identity.write_text(json.dumps(record, indent=8, ensure_ascii=False))
        self.tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, clock=lambda: 10.0)

    def load(self):
        return json.loads(self.identity.read_text())

    def test_account_without_uuid_gains_one_signed_and_its_records_are_bound(self):
        self.assertEqual({"alice": "upgraded"}, self.tool.run())
        record = self.load()
        identity = owner_identity.normalize(record["uuid"])
        self.assertIsNotNone(identity)
        self.assertEqual(10_000_000, record["lastChangeUSec"])
        self.assertTrue(upgrade.verify(upgrade.canonical(record), record["signature"][0]["data"], self.public))
        self.assertEqual({"m": {"uid": UID}}, record["binding"])
        self.assertEqual(0o600, self.identity.stat().st_mode & 0o777)
        self.assertTrue((self.home / "alice.identity.pre-uuid").exists())
        job = json.loads((self.records / "storage/jobs/old.json").read_text())
        self.assertEqual(identity, job["ownerUuid"])

    def test_an_account_of_an_earlier_release_leaves_the_groups_nobody_is_in_once(self):
        self.tool.run()
        record = self.load()
        record["memberOf"] = ["audio", "input", "render", "users", "video", "wheel", "family"]
        record["signature"] = [{"data": upgrade.sign(upgrade.canonical(record), self.private), "key": self.public.read_text()}]
        self.identity.write_text(json.dumps(record))
        self.assertEqual({"alice": "regrouped"}, self.tool.run())
        after = self.load()
        self.assertEqual(["render", "users", "wheel", "family"], after["memberOf"])
        self.assertGreater(after["lastChangeUSec"], record["lastChangeUSec"], "homed takes the newer record into the home")
        self.assertTrue(upgrade.verify(upgrade.canonical(after), after["signature"][0]["data"], self.public))
        self.assertEqual(record["uuid"], after["uuid"])
        self.assertEqual({"alice": "unchanged"}, self.tool.run())

    def test_the_groups_of_0_3_0_are_signed_the_way_homed_reads_them(self):
        # As 0.3.0 made its accounts. Signed in this order without the retired groups, homed refused the record and the
        # account came back with a new UID.
        self.tool.run()
        record = self.load()
        record["memberOf"] = ["input", "render", "users", "audio", "video", "kvm", "wheel", "incus-admin"]
        record["signature"] = [{"data": upgrade.sign(upgrade.canonical(record), self.private), "key": self.public.read_text()}]
        self.identity.write_text(json.dumps(record))
        self.assertEqual({"alice": "regrouped"}, self.tool.run())
        after = self.load()
        self.assertEqual(["kvm", "wheel", "render", "users", "incus-admin"], after["memberOf"])
        self.assertEqual({"m": {"uid": UID}}, after["binding"])

    def test_second_run_changes_nothing(self):
        self.tool.run()
        before = self.identity.read_bytes()
        self.assertEqual({"alice": "unchanged"}, self.tool.run())
        self.assertEqual(before, self.identity.read_bytes())

    def test_unreproducible_signature_leaves_the_record_untouched(self):
        record = self.load()
        record["signature"][0]["data"] = record["signature"][0]["data"][::-1]
        self.identity.write_text(json.dumps(record))
        before = self.identity.read_bytes()
        self.assertEqual({"alice": "unverifiable"}, self.tool.run())
        self.assertEqual(before, self.identity.read_bytes())

    def test_interrupted_run_reuses_the_recorded_uuid(self):
        upgrade._save_marker(self.root / "markers", UID,
                             {"uid": UID, "userName": "alice", "uuid": "c" * 32, "state": "pending"})
        self.tool.run()
        self.assertEqual("c" * 32, owner_identity.normalize(self.load()["uuid"]))

    def test_interrupted_after_identity_write_finishes_binding_records(self):
        self.tool.run()
        job = self.records / "storage/jobs/old.json"
        job.write_text(json.dumps({"ownerUid": UID}))
        marker = json.loads((self.root / "markers" / f"{UID}.json").read_text())
        upgrade._save_marker(self.root / "markers", UID, {**marker, "state": "pending"})
        self.assertEqual({"alice": "completed"}, self.tool.run())
        self.assertEqual(marker["uuid"], json.loads(job.read_text())["ownerUuid"])

    def test_system_and_foreign_records_are_skipped(self):
        record = self.load()
        record["uid"] = 961
        self.identity.write_text(json.dumps(record))
        self.assertEqual({"alice": "skipped"}, self.tool.run())


    def test_account_that_already_had_a_uuid_gets_its_unbound_records(self):
        # Accounts made by 0.3 Settings had a UUID before records carried one.
        self.tool.run()
        job = self.records / "storage/jobs/old.json"
        job.write_text(json.dumps({"ownerUid": UID, "createdAt": 1}))
        self.assertEqual({"alice": "bound"}, self.tool.run())
        self.assertEqual(owner_identity.normalize(self.load()["uuid"]), json.loads(job.read_text())["ownerUuid"])

    def test_records_from_before_the_uids_last_retirement_stay_unbound(self):
        import os
        vault = self.records / "storage/.retired/x/storage/jobs"
        vault.mkdir(parents=True)
        (vault / "gone.json").write_text(json.dumps({"ownerUid": UID}))
        os.utime(self.records / "storage/.retired/x", (1000, 1000))
        jobs = self.records / "storage/jobs"
        (jobs / "old.json").write_text(json.dumps({"ownerUid": UID, "createdAt": 999_000}))
        (jobs / "new.json").write_text(json.dumps({"ownerUid": UID, "createdAt": 1_001_000}))
        (jobs / "undated.json").write_text(json.dumps({"ownerUid": UID}))
        self.tool.run()
        self.assertNotIn("ownerUuid", json.loads((jobs / "old.json").read_text()))
        self.assertNotIn("ownerUuid", json.loads((jobs / "undated.json").read_text()))
        self.assertIn("ownerUuid", json.loads((jobs / "new.json").read_text()))

    def test_backup_with_old_password_hash_is_removed_once_homed_serves_the_upgrade(self):
        self.tool.run()
        backup = self.home / "alice.identity.pre-uuid"
        self.assertTrue(backup.exists())
        self.tool.after_homed(lambda name: None)
        self.assertTrue(backup.exists(), "kept until homed reports the new record")
        current = self.load()["uuid"]
        self.assertEqual({"alice": {"bound": 0, "backupRemoved": True}}, self.tool.after_homed(lambda name: current))
        self.assertFalse(backup.exists())

    def test_old_backup_plans_for_this_home_are_bound_once_with_the_upgrade(self):
        # backup-03: a plan made before bindings version 2 by another owner for
        # alice's home is bound to alice's new UUID, so a reuse of UID 1000 stops it.
        import types
        import uuid
        from unittest.mock import patch
        from appmage_storage_server.backup import BackupStore
        from appmage_storage_server.schemas import backup_policy_request
        admin = types.SimpleNamespace(identity=uuid.uuid4())
        accounts = {1001: admin, UID: types.SimpleNamespace(identity=uuid.uuid4())}
        with patch("appmage_storage_server.backup.registered_account", side_effect=accounts.get), \
                patch.object(owner_identity, "RESOLVER", lambda uid: None):  # unit tests have no homed
            store = BackupStore(self.records / "storage")
            plan = store.create(backup_policy_request({"label": "Alice", "accountId": "123e4567-e89b-12d3-a456-426614174000",
                                                       "sources": [{"classId": "user-home", "assignedUid": UID}]}), 1001)
            plan.pop("bindingsVersion")
            plan.pop("accountBindings", None)
            store._write(plan)
            self.assertEqual({"alice": "upgraded"}, self.tool.run())
            identity = owner_identity.normalize(self.load()["uuid"])
            stored = json.loads((self.records / "storage/backup-policies" / f"{plan['backupId']}.json").read_text())
            self.assertEqual({str(UID): identity}, stored["accountBindings"])

    def test_backup_plans_bind_when_an_interrupted_upgrade_completes_but_never_for_existing_uuids(self):
        calls = []
        tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, clock=lambda: 10.0,
                                              bind_backups=lambda uid, identity, root: calls.append((uid, identity, root)) or 0)
        tool.run()
        identity = owner_identity.normalize(self.load()["uuid"])
        self.assertEqual([(UID, identity, self.records / "storage")], calls)
        tool.run()
        self.assertEqual(1, len(calls), "an account that already has a UUID may be a reused UID")
        marker = json.loads((self.root / "markers" / f"{UID}.json").read_text())
        upgrade._save_marker(self.root / "markers", UID, {**marker, "state": "pending"})
        self.assertEqual({"alice": "completed"}, tool.run())
        self.assertEqual(2, len(calls))

    def test_a_failed_backup_binding_leaves_the_upgrade_to_finish_next_boot(self):
        def broken(uid, identity, root):
            raise OSError("store unavailable")
        tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, clock=lambda: 10.0,
                                              bind_backups=broken)
        self.assertEqual({"alice": "failed"}, tool.run())
        self.assertEqual("pending", json.loads((self.root / "markers" / f"{UID}.json").read_text())["state"])
        self.assertEqual({"alice": "completed"}, self.tool.run())

    def test_account_created_without_a_uid_is_upgraded_through_its_binding(self):
        # 0.2 Settings let homed pick the UID: the record has it only in binding.<machine>.
        record = json.loads(self.identity.read_text())
        record.pop("uid")
        record.pop("signature")
        payload = upgrade.canonical(record)
        record["signature"] = [{"data": upgrade.sign(payload, self.private), "key": self.public.read_text()}]
        self.identity.write_text(json.dumps(record))
        machine = self.root / "machine-id"
        machine.write_text("m\n")
        tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, clock=lambda: 10.0,
                                              machine_id_file=machine)
        self.assertEqual({"alice": "upgraded"}, tool.run())
        identity = owner_identity.normalize(self.load()["uuid"])
        self.assertNotIn("uid", self.load())
        self.assertEqual(identity, json.loads((self.records / "storage/jobs/old.json").read_text())["ownerUuid"])

    def test_root1_start_gives_every_regular_account_subordinate_ids(self):
        # Rootless Boxes need a subuid range; homectl-made accounts have none.
        asked = []
        tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, clock=lambda: 10.0,
                                              ensure_subids=asked.append)
        tool.after_homed(lambda name: None)  # before the upgrade: no UUID yet
        self.assertEqual(["alice"], asked)
        tool.run()
        tool.after_homed(lambda name: None)
        self.assertEqual(["alice", "alice"], asked)
        record = self.load()
        record["disposition"] = "system"
        self.identity.write_text(json.dumps(record))
        tool.after_homed(lambda name: None)
        self.assertEqual(2, len(asked), "system accounts get no range")

    def test_a_subid_failure_does_not_stop_the_identity_checks(self):
        def broken(name):
            raise ValueError("Overlapping subuid mapping")
        self.tool.run()
        tool = upgrade.AccountIdentityUpgrade(self.home, self.root / "markers", self.records, ensure_subids=broken)
        current = self.load()["uuid"]
        self.assertEqual({"alice": {"bound": 0, "backupRemoved": True}}, tool.after_homed(lambda name: current))

if __name__ == "__main__":
    unittest.main()
