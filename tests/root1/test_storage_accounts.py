from __future__ import annotations
import json, os, pathlib, sys, tempfile, types, unittest
from unittest import mock

ROOT=pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_storage_server.schemas import account_request, normalize_prefix, s3_request
from appmage_storage_server.store import AccountStore
from appmage_storage_server.accounts import AccountOperations
from appmage_storage_server.providers import classify_provider_error, validate_s3
from appmage_storage_server.secrets import SecretStore


VALID={"label":"B2","provider":"backblaze-b2","endpoint":"https://s3.us-east-005.backblazeb2.com","region":"us-east-005","bucket":"appmage-test","prefix":"root/data","accessKeyId":"key-id","secretAccessKey":"very-secret-key"}


class MemorySecrets:
    def __init__(self): self.values={}
    def put(self,key,value): self.values[key]=value
    def delete(self,key): self.values.pop(key,None)


class StorageAccountTests(unittest.TestCase):
    def test_provider_errors_are_classified_without_exposing_text(self):
        error=types.SimpleNamespace(stderr="operation error S3: PutObject, HTTP status 403 AccessDenied secret-marker")
        self.assertEqual("access-denied-putobject",classify_provider_error(error))
        self.assertNotIn("secret-marker",classify_provider_error(error))

    def test_bucket_scoped_s3_config_never_attempts_bucket_creation(self):
        from appmage_storage_server.providers import rclone_config
        data=s3_request(VALID);secret={"accessKeyId":data.pop("accessKeyId"),"secretAccessKey":data.pop("secretAccessKey")}
        self.assertIn("no_check_bucket = true",rclone_config(data,secret))

    def test_materialize_read_path_does_not_mutate_secret_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);secrets=root/"secrets";secrets.mkdir(mode=0o700)
            account_id="00000000-0000-0000-0000-000000000007";encrypted=secrets/f"{account_id}.cred";encrypted.write_text("encrypted");encrypted.chmod(0o600)
            store=SecretStore(root,root/"runtime",os.getuid())
            with mock.patch.object(store,"_path",wraps=store._path) as path, mock.patch("appmage_storage_server.secrets.subprocess.run"):
                store.materialize(account_id).unlink()
            path.assert_called_with(account_id,create=False)

    def test_oauth_accounts_require_strict_provider_and_app_registration(self):
        token={"access_token":"access","token_type":"Bearer","refresh_token":"refresh","expiry":"2030-01-01T00:00:00Z"}
        google=account_request({"label":"Drive","provider":"google-drive","token":token,"clientId":"desktop-id","clientSecret":"desktop-secret"})
        self.assertEqual("google-drive",google["provider"])
        microsoft=account_request({"label":"OneDrive","provider":"microsoft-drive","token":token,"clientId":"public-id","driveId":"drive-id","driveType":"personal"})
        self.assertEqual("personal",microsoft["driveType"])
        with self.assertRaises(ValueError): account_request({"label":"Drive","provider":"google-drive","token":token,"clientId":"desktop-id"})
        with self.assertRaises(ValueError): account_request({"label":"OneDrive","provider":"microsoft-drive","token":token,"clientId":"public-id","driveId":"x","driveType":"arbitrary"})

    def test_schema_rejects_traversal_http_and_unknown_fields(self):
        with self.assertRaises(ValueError): normalize_prefix("safe/../escape")
        with self.assertRaises(ValueError): s3_request({**VALID,"endpoint":"http://s3.example.com"})
        with self.assertRaises(ValueError): s3_request({**VALID,"command":"sh"})

    def test_add_never_persists_or_returns_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            store=AccountStore(directory); secrets=MemorySecrets(); jobs=[]
            service=types.SimpleNamespace(
                require=lambda *a,**k: None, sender_uid=lambda s:1000,
                platform=types.SimpleNamespace(refresh=lambda emit=False:{"operational":{"storage.objectAccounts":{"state":"available"}}}),
                jobs=types.SimpleNamespace(start=lambda **kw:(jobs.append(kw) or {"jobId":"job-1"}),public=lambda x:x),
                log=types.SimpleNamespace(event=lambda *a,**k:None))
            result=json.loads(AccountOperations(service,store,secrets).add(json.dumps(VALID),":1.2"))
            serialized=json.dumps(result)
            self.assertNotIn(VALID["secretAccessKey"],serialized)
            self.assertNotIn("accessKeyId",serialized)
            self.assertNotIn("secretAccessKey",store._dir().joinpath(result["account"]["accountId"]+".json").read_text())
            self.assertEqual("storage.account.validate",jobs[0]["kind"])

    def test_platform_unavailability_blocks_before_secret_storage(self):
        service=types.SimpleNamespace(require=lambda *a,**k:None,sender_uid=lambda s:1000,
            platform=types.SimpleNamespace(refresh=lambda emit=False:{"operational":{"storage.objectAccounts":{"state":"unknown"}}}))
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(Exception): AccountOperations(service,AccountStore(directory),MemorySecrets()).add(json.dumps(VALID),":1.2")

    def test_provider_never_places_credentials_in_argv(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); store=AccountStore(root)
            data=s3_request(VALID); access=data.pop("accessKeyId"); secret=data.pop("secretAccessKey")
            account=store.create({**data,"ownerUid":1000})
            secret_file=root/"plain.json"; secret_file.write_text(json.dumps({"accessKeyId":access,"secretAccessKey":secret}))
            secrets=types.SimpleNamespace(materialize=lambda _id:secret_file)
            calls=[]
            def run(args,**kwargs):
                calls.append(args); return types.SimpleNamespace(returncode=0,stdout="{}",stderr="")
            with mock.patch("appmage_storage_server.providers.subprocess.run",side_effect=run):
                self.assertTrue(validate_s3(account["accountId"],lambda **k:None,store,secrets))
            argv=json.dumps(calls)
            self.assertNotIn(access,argv); self.assertNotIn(secret,argv)
            self.assertFalse(secret_file.exists())

    def test_staged_import_is_permission_checked_and_consumed_once(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); imports=root/"import"; imports.mkdir()
            import_id="00000000-0000-0000-0000-000000000003"; staged=imports/f"{import_id}.json"
            staged.write_text(json.dumps(VALID)); staged.chmod(0o600)
            store=AccountStore(root/"state"); secrets=MemorySecrets()
            service=types.SimpleNamespace(require=lambda *a,**k:None,sender_uid=lambda s:1000,
                platform=types.SimpleNamespace(refresh=lambda emit=False:{"operational":{"storage.objectAccounts":{"state":"available"}}}),
                jobs=types.SimpleNamespace(start=lambda **kw:{"jobId":"job-1"},public=lambda x:x),log=types.SimpleNamespace(event=lambda *a,**k:None))
            result=AccountOperations(service,store,secrets,imports,os.getuid()).import_staged(import_id,":1.2")
            self.assertIn("account",json.loads(result)); self.assertFalse(staged.exists())
            staged.write_text(json.dumps(VALID)); staged.chmod(0o644)
            with self.assertRaises(Exception): AccountOperations(service,store,secrets,imports,os.getuid()).import_staged(import_id,":1.2")
            self.assertFalse(staged.exists())


class TwoAccountsTests(unittest.TestCase):
    """A person's storage records are theirs alone, also when a request names them by reference
    (privilege-elevation-and-root-execution.md, "D-Bus server structure and rules")."""
    A, B = 1000, 1001

    def setUp(self):
        directory=tempfile.TemporaryDirectory(); self.addCleanup(directory.cleanup)
        self.root=pathlib.Path(directory.name); self.uid=self.A; self.transitions=[]
        self.secrets=MemorySecrets()
        self.service=types.SimpleNamespace(
            sender_uid=lambda _sender:self.uid, require=mock.Mock(side_effect=AssertionError("no administrator is asked")),
            platform=types.SimpleNamespace(refresh=lambda emit=False:{"operational":{"storage.objectAccounts":{"state":"available"}}}),
            jobs=types.SimpleNamespace(start=lambda **kw:{"jobId":"job-1"},public=lambda x:x),
            storage_drives=types.SimpleNamespace(_transition=lambda action,drive:self.transitions.append((action,drive["driveId"]))),
            log=types.SimpleNamespace(event=lambda *a,**k:None))
        self.accounts=AccountOperations(self.service,AccountStore(self.root),self.secrets,root=self.root)
        self.service.storage_accounts=self.accounts

    def add(self,uid,**more):
        self.uid=uid
        return json.loads(self.accounts.add(json.dumps({**VALID,**more}),":1.2"))["account"]["accountId"]

    def state(self,uid,account_id,action):
        self.uid=uid
        return json.loads(self.accounts.sync_state(json.dumps({"accountId":account_id,"action":action}),":1.2"))

    def refused(self,call,name):
        with self.assertRaises(Exception) as caught: call()
        self.assertIn(name,getattr(caught.exception,"get_dbus_name",lambda:repr(caught.exception))())

    def records(self):
        return {str(path.relative_to(self.root)):path.read_bytes() for path in self.root.rglob("*.json")}

    def references(self,account_id,owner,**drive):
        from appmage_storage_server.drives import DriveStore
        from appmage_storage_server.sync import SyncPolicyStore
        from appmage_storage_server.schemas import drive_request, sync_policy_request
        made=DriveStore(self.root).create(drive_request({"label":"D","accountId":account_id,"assignedUid":owner,**drive}),owner)
        policy=SyncPolicyStore(self.root).create(sync_policy_request({"label":"P","accountId":account_id,"sourceKind":"shared-data",
            "relativePath":"x","remotePrefix":"x","mode":"upload-replica"}),owner)
        return made,policy

    def test_someone_elses_account_state_is_refused_and_nothing_changes(self):
        mine=self.add(self.A); self.references(mine,self.A); before=self.records()
        for action in ("paused","resumed","removed"):
            self.refused(lambda:self.state(self.B,mine,action),"NotAuthorized")
        self.assertEqual((before,[]),(self.records(),self.transitions))

    def test_an_online_account_without_a_record_here_touches_only_the_callers_own(self):
        self.references("acc_online",self.A); before=self.records()
        self.assertEqual({"drives":0,"sync":0,"backups":0},self.state(self.B,"acc_online","paused")["affected"])
        self.assertEqual((before,[]),(self.records(),self.transitions))
        self.assertEqual({"drives":1,"sync":1,"backups":0},self.state(self.A,"acc_online","paused")["affected"])

    def test_ones_own_account_still_pauses_resumes_and_removes_what_uses_it(self):
        from appmage_storage_server.drives import DriveStore
        from appmage_storage_server.sync import SyncPolicyStore
        mine=self.add(self.A); drive,policy=self.references(mine,self.A)
        store,policies=DriveStore(self.root),SyncPolicyStore(self.root)
        for action,service,state,step in (("paused","inactive","suspended","stop"),("resumed","active","idle","start"),
                                          ("removed","inactive","suspended","stop")):
            self.state(self.A,mine,action)
            self.assertEqual((service,state),(store.get(drive["driveId"])["serviceState"],policies.get(policy["policyId"])["state"]))
            self.assertEqual((step,drive["driveId"]),self.transitions[-1])

    def test_an_identifier_in_use_is_never_taken_over(self):
        self.assertEqual("work",self.add(self.A,accountId="work")); before=self.records(); sealed=dict(self.secrets.values)
        self.refused(lambda:self.add(self.B,accountId="work",secretAccessKey="another-secret"),"InvalidArgument")
        self.assertEqual((before,sealed),(self.records(),self.secrets.values))
        self.add(self.A,accountId="work",secretAccessKey="renewed-secret")
        self.assertEqual("renewed-secret",self.secrets.values["work"]["secretAccessKey"])
        minted=self.add(self.A); self.assertRegex(minted,r"^[0-9a-f-]{36}$")

    def test_a_record_runs_only_with_an_account_of_its_own_owner(self):
        from appmage_storage_server.scheduler import dependency_reason
        from appmage_storage_server.store import account_for
        theirs=self.add(self.B); _drive,policy=self.references(theirs,self.A)
        self.refused(lambda:account_for(self.accounts.store,policy),"someone else")
        self.accounts.store.update(theirs,health="usable")
        self.assertEqual("account-other-owner",dependency_reason(policy,self.service))
        self.assertEqual(theirs,account_for(self.accounts.store,{**policy,"ownerUid":self.B})["accountId"])
        self.refused(lambda:account_for(self.accounts.store,{**policy,"ownerUid":self.B,"ownerUuid":"u"}),"someone else")

    def test_a_record_that_names_anothers_account_says_so_in_every_list(self):
        from appmage_storage_server.backup import BackupOperations, BackupStore
        from appmage_storage_server.drives import DriveOperations, DriveStore
        from appmage_storage_server.schemas import backup_policy_request
        from appmage_storage_server.sync import SyncOperations, SyncPolicyStore
        for owner,reason in ((self.B,True),(self.A,False)):
            account=self.add(owner); self.references(account,self.A)
            BackupStore(self.root).create(backup_policy_request({"label":"B","accountId":account,"sources":[{"classId":"user-home","assignedUid":self.A}]}),self.A)
            self.uid=self.A
            for operations,key in ((DriveOperations(self.service,DriveStore(self.root)),"driveId"),
                                   (SyncOperations(self.service,SyncPolicyStore(self.root)),"policyId"),
                                   (BackupOperations(self.service,BackupStore(self.root),self.secrets,self.secrets),"backupId")):
                [record]=[item for item in json.loads(operations.list(":1.2")) if item["accountId"]==account]
                self.assertEqual(reason,record["reason"]=="account-other-owner",key)
                self.assertEqual(record["reason"],json.loads(operations.get(record[key],":1.2"))["reason"])

    def test_a_step_for_a_person_never_runs_as_root_instead(self):
        from appmage_storage_server import worker_handlers
        with mock.patch("pwd.getpwuid",side_effect=KeyError("no such account")), \
                mock.patch.object(worker_handlers.subprocess,"Popen",side_effect=AssertionError("it ran")):
            with self.assertRaises(KeyError):worker_handlers._run(["true"],lambda:False,as_uid=1000,place=worker_handlers.Place())

    def test_a_sync_of_one_person_never_runs_with_anothers_credentials(self):
        from appmage_storage_server import secrets, store, sync, worker_handlers
        theirs=self.add(self.B); self.accounts.store.update(theirs,health="usable"); _drive,policy=self.references(theirs,self.A)
        job={"metadata":{"policyId":policy["policyId"],"policyRevision":policy["revision"]}}
        with mock.patch.object(store,"AccountStore",return_value=self.accounts.store), \
                mock.patch.object(sync,"SyncPolicyStore",return_value=sync.SyncPolicyStore(self.root)), \
                mock.patch.object(sync,"resolve_source",return_value=self.root), \
                mock.patch.object(secrets,"SecretStore",side_effect=AssertionError("credentials were opened")), \
                mock.patch.object(worker_handlers,"_run",side_effect=AssertionError("it ran")):
            self.refused(lambda:worker_handlers.sync_policy(job,lambda **_:None,lambda:False),"someone else")

    def test_a_new_drive_or_sync_names_only_the_callers_own_account(self):
        from appmage_storage_server.accounts import use_account
        from appmage_dbus_server.auth import Subject
        mine=self.add(self.A)
        self.assertEqual(mine,use_account(self.accounts.store,mine,Subject(self.A))["accountId"])
        with self.assertRaises(ValueError): use_account(self.accounts.store,mine,Subject(self.B))


if __name__=="__main__": unittest.main()
