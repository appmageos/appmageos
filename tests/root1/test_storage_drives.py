from __future__ import annotations
import json, pathlib, sys, tempfile, types, unittest
from unittest import mock

ROOT=pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_storage_server.drives import DriveOperations, DriveStore
from appmage_storage_server.schemas import drive_request

ACCOUNT="123e4567-e89b-12d3-a456-426614174000"


class DriveTests(unittest.TestCase):
    def test_schema_never_accepts_caller_paths_or_commands(self):
        valid={"label":"Cloud","accountId":ACCOUNT,"assignedUid":1000}
        self.assertEqual("full",drive_request(valid)["cacheMode"])
        with self.assertRaises(ValueError): drive_request({**valid,"mountPath":"/etc"})
        with self.assertRaises(ValueError): drive_request({**valid,"command":"mount"})

    def test_store_derives_mount_path_and_persists_desired_state(self):
        with tempfile.TemporaryDirectory() as directory:
            record=DriveStore(directory).create(drive_request({"label":"Cloud","accountId":ACCOUNT,"assignedUid":953}),1000)
            self.assertEqual(f"/run/appmage/cloud-drives/953/{record['driveId']}",record["mountPath"])
            self.assertNotIn("command",json.dumps(record))
            with mock.patch("appmage_storage_server.drives.os.chmod") as chmod:
                DriveStore(directory).get(record["driveId"])
            chmod.assert_not_called()

    def test_account_must_be_usable_before_systemd_transition(self):
        with tempfile.TemporaryDirectory() as directory:
            service=types.SimpleNamespace(require=lambda *a,**k:None,sender_uid=lambda s:1000,
                storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(get=lambda _id:{"health":"offline","ownerUid":1000})),
                log=types.SimpleNamespace(event=lambda *a,**k:None))
            operations=DriveOperations(service,DriveStore(directory))
            with mock.patch("appmage_storage_server.drives.pwd.getpwuid"), mock.patch("appmage_storage_server.drives.subprocess.run") as run:
                with self.assertRaises(Exception): operations.create(json.dumps({"label":"Cloud","accountId":ACCOUNT,"assignedUid":953}),":1.2")
                run.assert_not_called()

    def test_persistent_mount_is_service_state_not_a_job(self):
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_storage_server/drives.py").read_text()
        unit=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-storage-drive@.service").read_text()
        self.assertIn("appmage-storage-drive@",source)
        self.assertNotIn("jobs.start",source)
        self.assertIn("Restart=on-failure",unit)

    def test_refresh_flushes_only_the_selected_mount_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            store=DriveStore(directory);record=store.create(drive_request({"label":"Cloud","accountId":ACCOUNT,"assignedUid":1000}),1000)
            store.update(record["driveId"],serviceState="active")
            service=types.SimpleNamespace(sender_uid=lambda _sender:1000)
            operations=DriveOperations(service,store)
            with mock.patch.object(operations,"_systemctl") as systemctl:
                result=json.loads(operations.refresh(record["driveId"],":1.2"))
            self.assertTrue(result["success"])
            systemctl.assert_called_once_with("kill --kill-who=main --signal=HUP",record["driveId"],1000)

    def test_one_drive_record_supports_selected_or_all_users(self):
        selected=drive_request({"label":"Team","accountId":ACCOUNT,"assignmentMode":"selected","assignedUids":[1000,1001]})
        self.assertEqual([1000,1001],selected["assignedUids"])
        shared=drive_request({"label":"Team","accountId":ACCOUNT,"assignmentMode":"all-users","assignedUids":[]})
        self.assertEqual("all-users",shared["assignmentMode"])
        legacy=drive_request({"label":"Legacy","accountId":ACCOUNT,"assignedUid":1000})
        self.assertEqual([1000],legacy["assignedUids"])

    def test_mount_refresh_policy_is_provider_aware(self):
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-storage-drive").read_text()
        self.assertIn('subprocess.run(["/usr/bin/fusermount3","-uz",str(mount)]',source)
        self.assertIn('supports_changes=account["provider"] in {"google-drive","microsoft-drive"}',source)
        self.assertIn('"30s" if supports_changes else "0"',source)
        self.assertIn('"2m" if supports_changes else "1m"',source)
        self.assertIn("signal.SIGTERM,signal.SIGINT,signal.SIGHUP",source)
        self.assertIn("/{drive['driveId']}/{assigned_uid}/cache",source)


if __name__=="__main__": unittest.main()
