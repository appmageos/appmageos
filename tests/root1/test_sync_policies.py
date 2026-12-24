from __future__ import annotations
import pathlib,sys,tempfile,types,unittest
from unittest import mock
ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from real_dbus import answer
from appmage_storage_server.schemas import sync_policy_request
from appmage_storage_server.sync import SyncOperations,SyncPolicyStore,active_home,home_is_active,resolve_source
from appmage_storage_server.worker_handlers import _sync_error

ACCOUNT="123e4567-e89b-12d3-a456-426614174000"

class SyncPolicyTests(unittest.TestCase):
    def test_worker_error_classification_never_returns_source_text(self):
        reason=_sync_error("ERROR secret-filename: check file check failed")
        self.assertEqual("access-check-failed",reason);self.assertNotIn("secret-filename",reason)
        self.assertEqual("integrity-check-failed",_sync_error("path1 and path2 are out of sync; Must run --resync"))
    def test_homed_state_comes_from_authoritative_dbus_result(self):
        manager = mock.Mock()
        account = types.SimpleNamespace(pw_name="alice", pw_uid=1000, pw_gid=1700, pw_dir="/home/alice")
        with mock.patch("appmage_storage_server.sync.home_manager", return_value=manager), \
             mock.patch("appmage_storage_server.sync.pwd.getpwuid", return_value=account), \
             mock.patch("appmage_storage_server.sync.dbus.UInt32", side_effect=int, create=True):
            for name, state, gid, home, expected in [
                ("alice", "active", 1700, "/home/alice", True),
                ("alice", "resizing-while-active", 1700, "/home/alice", False),
                ("alice", "resizing-while-active", 1701, "/home/alice", False),
                ("alice", "resizing", 1700, "/home/alice", False),
                ("alice", "deactivating", 1700, "/home/alice", False),
                ("alice", "inactive", 1700, "/home/alice", False),
                ("alice", "locked", 1700, "/home/alice", False),
                ("alice", "active", 1000, "/home/alice", False),
                ("bob", "active", 1700, "/home/alice", False),
                ("alice", "active", 1700, "/home/bob", False),
            ]:
                manager.GetHomeByUID.return_value = answer(
                    "org.freedesktop.home1.Manager", "GetHomeByUID", name, state, gid, "Alice", home, "/bin/bash", "/home/object")
                self.assertEqual(home_is_active(1000), expected)
                content = active_home(1000, allow_online_resize=True)
                self.assertEqual(content is not None, expected or (state == "resizing-while-active" and gid == 1700))
            manager.GetHomeByUID.assert_called_with(1000, timeout=5)
            manager.GetHomeByUID.side_effect = OSError("homed unavailable")
            self.assertFalse(home_is_active(1000))

    def test_schema_rejects_paths_traversal_and_unbrokered_roots(self):
        base={"label":"Projects","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"projects","mode":"two-way"}
        self.assertEqual("projects",sync_policy_request(base)["relativePath"])
        for change in ({"relativePath":"../etc"},{"sourceKind":"filesystem"},{"path":"/etc"}):
            with self.assertRaises(ValueError):sync_policy_request({**base,**change})
    def test_user_home_root_is_allowed_but_shared_root_is_not(self):
        home=sync_policy_request({"label":"Home","accountId":ACCOUNT,"sourceKind":"user-home","assignedUid":1000,"relativePath":"","mode":"two-way"})
        self.assertEqual("",home["relativePath"])
        with self.assertRaises(ValueError):sync_policy_request({"label":"Shared","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"","mode":"two-way"})
    def test_ignore_rules_are_relative_bounded_exclusions(self):
        base={"label":"Projects","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"projects","mode":"two-way"}
        self.assertEqual([".cache/**","*.tmp"],sync_policy_request({**base,"ignoreRules":[".cache/**","*.tmp"]})["ignoreRules"])
        for rule in ("../secret","/etc/**","bad\nrule","+bad","!x","- ../../etc"):
            with self.assertRaises(ValueError):sync_policy_request({**base,"ignoreRules":[rule]})
        # rclone filter signs are allowed for sync (the quick-home allowlist)
        self.assertEqual(["+ /Documents/**","- **"],sync_policy_request({**base,"ignoreRules":["+ /Documents/**","- **"]})["ignoreRules"])
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_storage_server/worker_handlers.py").read_text()
        self.assertIn('"--filter-from",str(filter_path)',source)
    def test_runtime_updates_do_not_change_pinned_configuration_revision(self):
        with tempfile.TemporaryDirectory() as directory:
            store=SyncPolicyStore(directory);record=store.create(sync_policy_request({"label":"P","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"p","mode":"upload-replica"}),1000)
            updated=store.update(record["policyId"],state="queued",reason="job-dispatched")
            self.assertEqual(record["revision"],updated["revision"]);self.assertGreater(updated["generation"],record["generation"])
    def test_source_symlink_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);(root/"real").mkdir();(root/"link").symlink_to(root/"real",target_is_directory=True)
            policy={"sourceKind":"shared-data","relativePath":"link"}
            real_path=pathlib.Path
            with mock.patch("appmage_storage_server.sync.pathlib.Path",side_effect=lambda value:real_path(directory) if value=="/var/lib/appmage/shared" else real_path(value)):
                with self.assertRaises(ValueError):resolve_source(policy)
    def test_worker_never_auto_resyncs_normal_runs(self):
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_storage_server/worker_handlers.py").read_text()
        self.assertIn('if initialize:',source);self.assertIn('"--resync"',source);self.assertIn('not record["sentinelEstablished"]', (ROOT/"mkosi.extra/usr/lib/appmage/appmage_storage_server/sync.py").read_text())
        normal=source.split('if policy["mode"]=="two-way":',2)[-1].split("if not _run",1)[0]
        self.assertNotIn('"--resync"',normal);self.assertNotIn('"--force"',normal)
        self.assertIn('"--max-lock","2m"',normal);self.assertIn('"--conflict-resolve","newer"',normal)
        self.assertIn('state="needs-initialization" if initialize else "suspended"',source)
        self.assertEqual(2,source.count('"--compare","size,checksum"'))
    def test_batch_creation_rolls_back_if_a_store_write_fails(self):
        service=types.SimpleNamespace(require=lambda *a,**k:None,sender_uid=lambda _s:1000,storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(get=lambda _:{"health":"usable","ownerUid":1000})),log=types.SimpleNamespace(event=lambda *a,**k:None))
        with tempfile.TemporaryDirectory() as directory:
            store=SyncPolicyStore(directory);operations=SyncOperations(service,store);original=store.create;calls=0
            def create(data,owner):
                nonlocal calls;calls+=1
                if calls==2:raise OSError("disk full")
                return original(data,owner)
            store.create=create
            payload=[{"label":"One","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"one","mode":"upload-replica"},{"label":"Two","accountId":ACCOUNT,"sourceKind":"shared-data","relativePath":"two","mode":"upload-replica"}]
            with self.assertRaises(OSError):operations.create_batch(__import__("json").dumps(payload),":1.2")
            self.assertEqual([],store.list())

if __name__=="__main__":unittest.main()
