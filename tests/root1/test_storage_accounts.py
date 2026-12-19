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
                authorize=lambda *a,**k: None, sender_uid=lambda s:1000,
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
        service=types.SimpleNamespace(authorize=lambda *a,**k:None,sender_uid=lambda s:1000,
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
            service=types.SimpleNamespace(authorize=lambda *a,**k:None,sender_uid=lambda s:1000,
                platform=types.SimpleNamespace(refresh=lambda emit=False:{"operational":{"storage.objectAccounts":{"state":"available"}}}),
                jobs=types.SimpleNamespace(start=lambda **kw:{"jobId":"job-1"},public=lambda x:x),log=types.SimpleNamespace(event=lambda *a,**k:None))
            result=AccountOperations(service,store,secrets,imports,os.getuid()).import_staged(import_id,":1.2")
            self.assertIn("account",json.loads(result)); self.assertFalse(staged.exists())
            staged.write_text(json.dumps(VALID)); staged.chmod(0o644)
            with self.assertRaises(Exception): AccountOperations(service,store,secrets,imports,os.getuid()).import_staged(import_id,":1.2")
            self.assertFalse(staged.exists())


if __name__=="__main__": unittest.main()
