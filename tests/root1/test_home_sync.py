from __future__ import annotations
import pathlib,sys,tempfile,types,unittest
from unittest import mock
ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_storage_server.schemas import home_sync_request
from appmage_storage_server.home_sync import HomeSyncOperations,HomeSyncStore
from appmage_storage_server.sync import SyncPolicyStore
ACCOUNT="123e4567-e89b-12d3-a456-426614174000"

class HomeSyncTests(unittest.TestCase):
    def test_classes_are_fixed_and_entire_home_is_never_a_source(self):
        valid={"accountId":ACCOUNT,"assignedUid":1000,"classes":["documents","pictures"]}
        self.assertEqual(["documents","pictures"],home_sync_request(valid)["classes"])
        with self.assertRaises(ValueError):home_sync_request({**valid,"classes":["entire-home"]})
        with self.assertRaises(ValueError):home_sync_request({**valid,"path":"/home/alice"})
    def test_profile_generates_managed_general_sync_policies(self):
        with tempfile.TemporaryDirectory() as directory:
            service=types.SimpleNamespace(require=lambda *a,**k:None,sender_uid=lambda s:1000,
                storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(get=lambda i:{"health":"usable","ownerUid":1000})),
                log=types.SimpleNamespace(event=lambda *a,**k:None))
            homes=HomeSyncStore(directory);policies=SyncPolicyStore(directory)
            with mock.patch("appmage_storage_server.home_sync.pwd.getpwuid"):
                import json;record=json.loads(HomeSyncOperations(service,homes,policies).create(json.dumps({"accountId":ACCOUNT,"assignedUid":1000,"classes":["documents"]}),":1"))
            policy=policies.get(record["managedPolicyIds"][0]);self.assertEqual("user-home",policy["sourceKind"]);self.assertEqual("Documents",policy["relativePath"]);self.assertEqual("two-way",policy["mode"])
    def test_inactive_homed_volume_blocks_before_jobs(self):
        record={"homeSyncId":"00000000-0000-0000-0000-000000000009","assignedUid":1000,"ownerUid":1000,"managedPolicyIds":[]}
        service=types.SimpleNamespace(sender_uid=lambda s:1000,require=lambda *a,**k:None)
        operations=HomeSyncOperations(service,types.SimpleNamespace(get=lambda i:record))
        with mock.patch.object(operations,"_active",return_value=False):
            with self.assertRaises(Exception):operations.initialize(record["homeSyncId"],":1")

if __name__=="__main__":unittest.main()
