"""The owner of a backup plan makes, opens, restores, prunes and deletes alone only what is the owner's own. When the plan also
holds data of the computer or of another person, Root1 itself asks for an administrator. On the old code only the
Settings page asked, so another caller went through."""
import json, pathlib, sys, tempfile, types, unittest, uuid
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "mkosi.extra/usr/lib/appmage"), str(ROOT / "tests/root1")]
from dbus_isolation import fake_dbus_module
sys.modules.setdefault("dbus", fake_dbus_module())
import dbus
from appmage_dbus_server import owner_identity
from appmage_dbus_server.authorization import STORAGE_ADMIN
from appmage_security_server.security import SecurityOperations
from appmage_storage_server import backup
from appmage_storage_server.schemas import backup_policy_request

ACCOUNT = "00000000-0000-4000-8000-000000000001"
SNAPSHOT = "ab" * 32
OWNER, OTHER = 1000, 1001
HOME = {"classId": "user-home", "assignedUid": OWNER}
BOX = {"classId": "box-home", "assignedUid": OWNER, "boxId": "00000000-0000-4000-8000-0000000000b0"}
OWN = {"own home": [HOME], "a folder of the own home": [{**HOME, "relativePath": "Documents"}], "own home and Box": [HOME, BOX]}
MIXED = {"another home": [HOME, {"classId": "user-home", "assignedUid": OTHER}],
         "only another home": [{"classId": "user-home", "assignedUid": OTHER}],
         "shared data": [HOME, {"classId": "shared-data", "relativePath": "team"}],
         "computer settings": [HOME, {"classId": "machine-config"}],
         "system state": [{"classId": "appmage-state"}]}


class OtherPeopleTests(unittest.TestCase):
    def setUp(self):
        self.identities = {OWNER: uuid.UUID(int=1).hex, OTHER: uuid.UUID(int=2).hex}
        for change in (patch.object(owner_identity, "RESOLVER", lambda uid: self.identities.get(int(uid))),
                       patch.object(backup, "registered_account", lambda uid: types.SimpleNamespace(identity=uuid.UUID(self.identities[int(uid)])))):
            self.enterContext(change)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.administrator, self.asked, self.started, self.records, self.sealed = False, [], [], {}, {}
        self.uid = OWNER
        self.operations = backup.BackupOperations(self.service(), backup.BackupStore(self.root), self.secrets(), self.secrets())

    def secrets(self):
        return types.SimpleNamespace(root=self.root, put=lambda key, value: self.sealed.__setitem__(key, value),
                                     get=self.sealed.get, delete=lambda key: self.sealed.pop(key, None))

    def service(self):
        def require(_sender, rule):
            self.asked.append(rule)
            if not self.administrator:
                raise dbus.exceptions.DBusException("Only an administrator of this computer can do this.",
                                                    name="org.appmage.Root1.Error.NotAuthorized")
        def start(**job):
            self.started.append(job["kind"])
            return {"jobId": ACCOUNT, **job}
        return types.SimpleNamespace(
            sender_uid=lambda _sender: self.uid, require=require, run_command=lambda *_a, **_k: "",
            log=types.SimpleNamespace(event=lambda *_a, **_k: None),
            storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(
                get=lambda _id: {"accountId": ACCOUNT, "health": "usable", "ownerUid": OWNER, "ownerUuid": self.identities[OWNER]})),
            jobs=types.SimpleNamespace(start=start, public=lambda job: job,
                                       store=types.SimpleNamespace(list=lambda: [], get=self.records.__getitem__)))

    def plan(self, sources):
        record = self.operations.store.create(backup_policy_request({"label": "Plan", "accountId": ACCOUNT, "sources": sources}), OWNER)
        return self.operations.store.update(record["backupId"], repositoryState="ready", state="idle",
                                            snapshots=[{"snapshotId": SNAPSHOT, "time": "", "paths": []}])

    def requests(self, plan):
        """What removes or brings back data of the plan, by name. Deleting comes last."""
        restore = str(uuid.uuid4())
        self.records[restore] = owner_identity.stamp({
            "jobId": restore, "ownerUid": OWNER, "kind": "storage.backup.restore-stage", "state": "succeeded",
            "metadata": {"backupId": plan["backupId"], "backupRevision": plan["revision"], "securityState": "clean"}})
        key = plan["backupId"]
        return {"stage": lambda: self.operations.restore(key, SNAPSHOT, ":1.2"),
                "put back": lambda: self.operations.release(restore, "replace", ":1.2"),
                "retention": lambda: self.operations.maintain(key, ":1.2"),
                "delete": lambda: self.operations.remove(key, ":1.2")}

    def refused(self, request):
        with self.assertRaises(dbus.exceptions.DBusException) as refusal:
            request()
        self.assertEqual("org.appmage.Root1.Error.NotAuthorized", refusal.exception.get_dbus_name())

    def test_the_own_home_and_own_boxes_need_no_administrator(self):
        for name, sources in OWN.items():
            for step, request in self.requests(self.plan(sources)).items():
                with self.subTest(plan=name, step=step):
                    request()
        self.assertEqual([], self.asked)

    def test_anything_else_in_the_plan_needs_an_administrator_at_every_step(self):
        for name, sources in MIXED.items():
            plan = self.plan(sources)
            for step, request in self.requests(plan).items():
                with self.subTest(plan=name, step=step):
                    self.administrator, self.asked[:], self.started[:] = False, [], []
                    self.refused(request)
                    self.assertEqual(([STORAGE_ADMIN], []), (self.asked, self.started))
                    self.assertTrue(self.operations.store._read(plan["backupId"]))
                    self.administrator = True
                    request()

    def test_making_a_plan_and_adding_its_recovery_passphrase_follow_the_same_rule(self):
        """Root reads the files of such a plan, and whoever has the passphrase can open the backup elsewhere."""
        phrase = json.dumps({"recoveryPassphrase": "correct horse battery"})
        for name, sources in {**OWN, **MIXED}.items():
            payload = json.dumps({"label": "Plan", "accountId": ACCOUNT, "sources": sources})
            key = self.plan(sources)["backupId"]
            for step, request in {"make": lambda: self.operations.create(payload, ":1.2"),
                                  "passphrase": lambda: self.operations.add_recovery_key(key, phrase, ":1.2")}.items():
                with self.subTest(plan=name, step=step), patch.object(backup.pwd, "getpwuid"):
                    self.administrator, self.asked[:], self.started[:] = False, [], []
                    self.sealed.clear()
                    if name in OWN:
                        request()
                        self.assertEqual([], self.asked)
                        continue
                    self.refused(request)
                    self.assertEqual(([STORAGE_ADMIN], [], {}), (self.asked, self.started, self.sealed))
                    self.administrator = True
                    request()

    def test_the_scan_of_a_mixed_plan_needs_an_administrator(self):
        for name, sources in MIXED.items():
            with self.subTest(plan=name):
                plan = self.plan(sources)
                self.requests(plan)
                restore = next(reversed(self.records.values()))
                restore["metadata"]["securityState"] = "pending-scan"
                self.started.clear()
                self.refused(lambda: self.scan(restore))
                self.assertEqual([], self.started)
                self.administrator = True
                self.scan(restore)
                self.assertEqual(["security.scan-restore"], self.started)
                self.administrator = False

    def scan(self, restore):
        with patch.object(backup, "BackupStore", return_value=self.operations.store), \
                patch("appmage_dbus_server.account_storage.RUN", self.root / "run"):
            return SecurityOperations(self.operations.service).scan_restore(restore["jobId"], ":1.2")

    def test_the_owner_scans_a_restore_of_only_own_data_alone_and_a_reused_number_does_not(self):
        for name, sources in OWN.items():
            with self.subTest(plan=name):
                self.requests(self.plan(sources))
                restore = next(reversed(self.records.values()))
                restore["metadata"]["securityState"] = "pending-scan"
                self.started.clear()
                before, self.identities[OWNER] = self.identities[OWNER], uuid.UUID(int=9).hex
                with self.assertRaises(dbus.exceptions.DBusException):
                    self.scan(restore)
                self.assertEqual([], self.started)
                self.identities[OWNER] = before
                self.scan(restore)
                self.assertEqual((["security.scan-restore"], []), (self.started, self.asked))

    def test_a_plan_with_data_of_the_computer_is_shown_to_its_owner_and_administrators_only(self):
        plans = {name: self.plan(sources)["backupId"] for name, sources in MIXED.items()}
        computers = {plans["computer settings"], plans["system state"]}

        def seen(uid, administrator=False):
            self.uid = uid
            with patch.object(backup.authorization, "is_administrator", return_value=administrator):
                listed = {item["backupId"] for item in json.loads(self.operations.list(":1.2"))}
                for key in plans.values():
                    if key not in listed:
                        for use in (self.operations.get, self.operations.browse_open, self.operations.browse_close):
                            with self.assertRaises(dbus.exceptions.DBusException):
                                use(key, ":1.2")
                    elif not administrator:
                        self.operations.browse_open(key, ":1.2")
                        self.operations.browse_close(key, ":1.2")
            return listed
        self.assertEqual(set(plans.values()), seen(OWNER))
        self.assertEqual({plans["another home"], plans["only another home"]}, seen(OTHER))
        self.assertEqual(computers, seen(1002, administrator=True))
        self.assertEqual(set(), seen(1002))
        self.identities[OWNER] = uuid.UUID(int=9).hex
        self.assertEqual(set(), seen(OWNER) & computers)

    def test_a_reused_user_number_gets_nothing_not_even_as_an_administrator(self):
        self.administrator = True
        for name, sources in {**OWN, "shared data": MIXED["shared data"]}.items():
            requests = self.requests(self.plan(sources))
            before, self.identities[OWNER] = self.identities[OWNER], uuid.UUID(int=9).hex
            for step, request in requests.items():
                with self.subTest(plan=name, step=step), self.assertRaises((dbus.exceptions.DBusException, ValueError)):
                    request()
            self.identities[OWNER] = before
        self.assertEqual([], self.started)


if __name__ == "__main__":
    unittest.main()
