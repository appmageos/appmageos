from __future__ import annotations
import json,os,pathlib,sys,tempfile,types,unittest

ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_storage_server.backup import BackupOperations,BackupStore,resolve_backup_sources
from appmage_storage_server.schemas import backup_policy_request
from appmage_storage_server.worker_handlers import HANDLERS,_backup_context,_backup_error

ACCOUNT="123e4567-e89b-12d3-a456-426614174000"

class BackupTests(unittest.TestCase):
    def test_box_policy_rejects_reassigned_owners_and_sources(self):
        from unittest.mock import patch
        import uuid
        accounts={uid: types.SimpleNamespace(identity=uuid.uuid4()) for uid in (1000,1001)}
        with tempfile.TemporaryDirectory() as directory, patch(
                "appmage_storage_server.backup.registered_account", side_effect=accounts.get):
            store=BackupStore(directory)
            record=store.create(backup_policy_request({"label":"Box","accountId":ACCOUNT,"sources":[
                {"classId":"box-home","assignedUid":1000,"boxId":ACCOUNT},
                {"classId":"android-user-data","assignedUid":1001}]}),1000)
            self.assertNotIn("accountBindings", BackupOperations.public(record))
            for uid in accounts:
                original=accounts[uid].identity
                accounts[uid].identity=uuid.uuid4()
                with self.assertRaisesRegex(ValueError,"identity changed"):
                    store.get(record["backupId"])
                self.assertEqual(store.list(),[])
                accounts[uid].identity=original
                self.assertEqual(store.get(record["backupId"]),record)

    def test_user_home_never_uses_the_inactive_nss_root(self):
        from unittest.mock import patch
        policy={"sources":[{"classId":"user-home","assignedUid":1000}]}
        for user in (None,types.SimpleNamespace(pw_name="alice",pw_dir="/")):
            with patch("appmage_storage_server.backup.active_home",return_value=user), self.assertRaisesRegex(ValueError,"home-inactive"):
                resolve_backup_sources(policy)

    def test_schema_accepts_only_classified_sources(self):
        valid={"label":"Daily","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}],"schedule":"daily","retention":"standard"}
        self.assertEqual("user-home",backup_policy_request(valid)["sources"][0]["classId"])
        for source in ({"classId":"filesystem","relativePath":"etc"},{"classId":"shared-data","relativePath":"../etc"},{"classId":"machine-config","relativePath":"etc"}):
            with self.assertRaises(ValueError):backup_policy_request({**valid,"sources":[source]})
        folder=backup_policy_request({**valid,"sources":[{"classId":"user-home","assignedUid":1000,"relativePath":"Projects/client"}],"ignoreRules":["*.tmp"]})
        self.assertEqual("Projects/client",folder["sources"][0]["relativePath"])
        self.assertEqual(["*.tmp"],folder["ignoreRules"])

    def test_worker_revalidates_saved_box_sources(self):
        from unittest.mock import patch
        def resolve(uid=1000,kind="android-user-data"):
            return resolve_backup_sources({"sources":[{"classId":kind,"assignedUid":uid}]})
        with tempfile.TemporaryDirectory() as directory, patch(
            "appmage_storage_server.backup.USER_DATA_ROOT",pathlib.Path(directory)
        ):
            root=pathlib.Path(directory)
            data=root/"1000/data/waydroid"
            data.mkdir(parents=True)
            self.assertEqual([data.resolve()],resolve())
            for kind in ("windows-user-data","unrecognized"):
                with self.assertRaisesRegex(ValueError,"unsupported backup source class"):
                    resolve(kind=kind)
            for uid in (None,True,0,-1,"1000","../../1000"):
                with self.assertRaisesRegex(ValueError,"assigned user"):
                    resolve(uid)
            (root/"1001").symlink_to(root/"1000")
            with self.assertRaisesRegex(ValueError,"symlink"):
                resolve(1001)
            data.rmdir()
            data.symlink_to(root)
            with self.assertRaisesRegex(ValueError,"symlink"):
                resolve()

    def test_box_home_requires_a_valid_id_and_matching_owner(self):
        from appmage_storage_server.schemas import backup_sources
        from appmage_storage_server import worker_handlers as worker
        source={"classId":"box-home","assignedUid":1000,"boxId":ACCOUNT}
        for change in ({"assignedUid":None},{"boxId":"../etc"},{"classId":"user-home"},{"relativePath":"custom"}):
            with self.assertRaises(ValueError):
                backup_sources([{**source,**change}])
        with self.assertRaisesRegex(ValueError,"duplicate"):
            backup_sources([source,source])
        with self.assertRaisesRegex(ValueError,"owner mismatch"):
            worker._box_exports(None,[source],1001,lambda:False,None)
        with self.assertRaisesRegex(ValueError,"unavailable"):
            resolve_backup_sources({"sources":[source],"ownerUid":1000})

    @unittest.skipUnless(__import__("shutil").which("systemd-tmpfiles"), "requires systemd-tmpfiles")
    def test_tmpfiles_reaps_abandoned_exports_only(self):
        from contextlib import ExitStack
        from unittest.mock import patch
        from appmage_storage_server import worker_handlers as worker
        import subprocess
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,"RESTORES",pathlib.Path(tmp)), ExitStack() as stack:
            directory,_=worker.export_directory(stack, worker.RESTORES)
            active=directory/"live.tar"
            active.touch()
            abandoned=directory.parent/"abandoned"
            abandoned.mkdir()
            (abandoned/"old.tar").touch()
            staged=worker.RESTORES/ACCOUNT
            staged.mkdir()
            (staged/"pending.tar").touch()
            config=(ROOT/"mkosi.extra/usr/lib/tmpfiles.d/appmage-storage.conf").read_text()
            line,=[line for line in config.splitlines() if "/restores/.box-exports " in line]
            kind,_,mode,_,_,age=line.split()
            subprocess.run(["systemd-tmpfiles","--clean","-"],input=f"{kind} {directory.parent} {mode} - - {age}\n",text=True,check=True)
            self.assertTrue(active.is_file())
            self.assertFalse((abandoned/"old.tar").exists())
            self.assertTrue((staged/"pending.tar").is_file())

    def test_incomplete_export_does_not_publish_an_archive(self):
        import socket,threading
        from contextlib import ExitStack
        from unittest.mock import patch
        from appmage_storage_server import worker_handlers as worker
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,"RUN",pathlib.Path(tmp)), \
             patch.object(worker,"RESTORES",pathlib.Path(tmp)), socket.socket(socket.AF_UNIX) as provider:
            folder=worker.RUN/"appmage/sessions"/str(os.getuid())/"box-backup"
            folder.mkdir(parents=True)
            provider.bind(str(folder/"home.sock"))
            provider.listen()
            provider.settimeout(3)
            def send():
                with provider.accept()[0] as client:
                    client.recv(37)
                    client.sendall(b"home-v1 ubuntu\n"+b"x"*2048)
            thread=threading.Thread(target=send)
            thread.start()
            source={"classId":"box-home","assignedUid":os.getuid(),"boxId":ACCOUNT}
            with self.assertRaisesRegex(RuntimeError,"Incomplete Box home export"), ExitStack() as stack:
                worker._box_exports(stack,[source],os.getuid(),lambda:False,lambda **kw:None)
            thread.join(4)
            self.assertFalse(thread.is_alive())
            self.assertEqual([],list((worker.RESTORES/".box-exports").iterdir()))

    def test_restore_checks_job_owner_index_and_id_before_mkdir(self):
        from appmage_storage_server import worker_handlers as worker
        from unittest.mock import patch
        policy={"ownerUid":1000,"snapshots":[{"snapshotId":"ab"*32}]}
        job={"ownerUid":1000,"jobId":ACCOUNT,"metadata":{"snapshotId":"ab"*32}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,"RESTORES",pathlib.Path(tmp)):
            for change in ({"ownerUid":1001},{"jobId":"../invalid"},{"metadata":{"snapshotId":"bb"*32}}):
                with self.assertRaises(RuntimeError):
                    worker._restore_destination({**job,**change},policy)
            self.assertEqual([],list(pathlib.Path(tmp).iterdir()))

    @unittest.skipUnless(__import__("shutil").which("restic"), "restic needed for encrypted round trip")
    def test_android_data_round_trip_to_protected_staging(self):
        from unittest.mock import patch
        from appmage_storage_server import worker_handlers as worker
        import uuid
        owner=types.SimpleNamespace(identity=uuid.uuid4())
        with patch("appmage_storage_server.backup.registered_account",return_value=owner), tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            users=root/"users"
            for uid in (1000,1001):
                data=users/str(uid)/"data/waydroid/data"
                data.mkdir(parents=True)
                (data/"example").write_text(str(uid))
            live=users/"1000/data/waydroid/data/example"
            store=BackupStore(root)
            sources=[{"classId":"android-user-data","assignedUid":1000}]
            box_id=os.getenv("APPMAGE_TEST_HOME_EXPORT_ID")
            if box_id:
                sources.append({"classId":"box-home","boxId":box_id,"assignedUid":os.getuid()})
            policy=store.create(backup_policy_request({"label":"Android","accountId":ACCOUNT,
                "sources":sources}),os.getuid() if box_id else 1000)
            identifier=policy["backupId"]
            job={"jobId":ACCOUNT,"ownerUid":policy["ownerUid"],"metadata":{"backupId":identifier,"backupRevision":policy["revision"]}}
            account={"accountId":ACCOUNT,"health":"usable","ownerUid":1000}
            password=root/"password"
            password.write_bytes(os.urandom(32).hex().encode())
            def context(*args):
                return (pathlib.Path(tempfile.mkdtemp(dir=root)), {"PATH":os.environ["PATH"],"HOME":tmp},
                        ["restic","--no-cache","--password-file",str(password),"--repo",str(root/"repo")])
            updates=[]
            def run(action):
                return worker.backup_job(job,lambda **fields:updates.append(fields),lambda:False,action)
            with patch("appmage_storage_server.backup.USER_DATA_ROOT",users), \
                 patch("appmage_storage_server.backup.BackupStore",return_value=store), \
                 patch("appmage_storage_server.backup.backup_secret_store"), \
                 patch("appmage_storage_server.store.AccountStore") as accounts, \
                 patch("appmage_storage_server.secrets.SecretStore"), \
                 patch("appmage_dbus_server.account_storage.RUN",root/"run"), \
                 patch.object(worker,"RUN",root/"run"), \
                 patch.object(worker,"RESTORES",root/"restores"), \
                 patch.object(worker,"base_folder",str), \
                 patch.object(worker.tool_unit,"command",lambda args,place,**_more:list(args)), \
                 patch.object(worker,"_backup_context",context):
                accounts.return_value.get.return_value=account
                _,env,base=context()
                worker._restic([*base,"init"],env,lambda:False,as_uid=0,reason="test")
                if box_id:
                    worker.RESTORES.mkdir()
                    (worker.RUN/"appmage").mkdir(parents=True)
                    sessions=pathlib.Path(os.environ["APPMAGE_TEST_HOME_EXPORT_RUN"])/"sessions"
                    (worker.RUN/"appmage/sessions").symlink_to(sessions)
                lease=worker.RUN/"appmage-android-box/owner.json"
                lease.parent.mkdir(parents=True)
                lease.write_text(json.dumps({"uid":1000}))
                with self.assertRaisesRegex(RuntimeError,"Stop the Android Box"):
                    run("run")
                self.assertEqual(store.get(identifier)["snapshots"],[])
                lease.write_text(json.dumps({"uid":1001}))
                from appmage_dbus_server.account_storage import account_use
                with account_use(1000, retiring=True), self.assertRaises(BlockingIOError):
                    run("run")
                self.assertEqual(store.get(identifier)["snapshots"], [])
                def check_guards(*args, **kwargs):
                    with self.assertRaises(BlockingIOError), account_use(1000, retiring=True):
                        self.fail("retirement entered during backup")
                    with account_use(1001, retiring=True):
                        return resolve_backup_sources(*args, **kwargs)
                with patch("appmage_storage_server.backup.resolve_backup_sources",check_guards):
                    self.assertTrue(run("run"))
                snapshot,=store.get(identifier)["snapshots"]
                self.assertIn(str(live.parent.parent),snapshot["paths"])
                self.assertEqual(len(snapshot["paths"]),2 if box_id else 1)
                job["metadata"]["snapshotId"]=snapshot["snapshotId"]
                live.write_text("changed after backup")
                self.assertTrue(run("restore"))
                target=worker.RESTORES/ACCOUNT
                self.assertEqual(target.stat().st_mode & 0o777,0o700)
                restored=target/live.relative_to("/")
                self.assertEqual(restored.read_text(),"1000")
                if box_id:
                    import tarfile
                    archive,=target.rglob("*."+box_id+".tar")
                    home,=updates[-1]["metadata"]["boxHomes"]
                    self.assertEqual(home["boxId"],box_id)
                    if os.getenv("APPMAGE_TEST_RECOVERY_DIR"):
                        from appmage_security_server import worker_handlers as security
                        recovery=pathlib.Path(os.environ["APPMAGE_TEST_RECOVERY_DIR"])
                        recovery.mkdir()
                        with patch.object(security,"RESTORES",worker.RESTORES), patch.object(security,"BOX_RECOVERY",recovery):
                            staged = dict(job, kind="storage.backup.restore-stage", state="succeeded",
                                          metadata=updates[-1]["metadata"])
                            if config_path := os.getenv("APPMAGE_TEST_CLAMD_CONFIG"):
                                with (patch.object(security, "CLAMD_CONFIG", pathlib.Path(config_path)),
                                      patch.object(security, "JobStore") as jobs,
                                      patch.object(security, "SecurityEventStore") as events):
                                    jobs.return_value.get.return_value = staged
                                    request = dict(job, metadata={"restoreId": ACCOUNT})
                                    self.assertIs(security.scan_restore(request, lambda **kw: None, lambda: False), True)
                                    self.assertEqual(events.return_value.create.call_args.kwargs["verdict"], "clean")
                                    scanned = jobs.return_value.update.call_args.kwargs["metadata"]
                                    self.assertEqual(scanned["securityState"], "clean")
                                    released = scanned["boxHomes"]
                            else:
                                released = security._release_box_homes(staged, lambda: False)
                            (recovery/"fixture.json").write_text(json.dumps(released))
                    with tarfile.open(archive) as tar:
                        entry,=[item for item in tar if item.name.endswith("test file")]
                        self.assertEqual(tar.extractfile(entry).read(),b"preserved")
                    self.assertEqual([],list((worker.RESTORES/".box-exports").iterdir()))
                self.assertEqual(live.read_text(),"changed after backup")
                self.assertFalse((target/(users/"1001").relative_to("/")).exists())
                self.assertEqual(updates[-1]["metadata"]["securityState"],"pending-scan")
                with self.assertRaises(FileExistsError):
                    run("restore")
                self.assertEqual(restored.read_text(),"1000")
                job["jobId"]="a"*8+ACCOUNT[8:]
                with patch.object(worker,"_restic",return_value=None):
                    self.assertFalse(run("restore"))
                self.assertFalse((worker.RESTORES/job["jobId"]).exists())
                self.assertEqual(restored.read_text(),"1000")

    def test_policy_store_never_contains_repository_password(self):
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory);record=store.create(backup_policy_request({"label":"B","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}]}),1000)
            serialized=(pathlib.Path(directory)/"backup-policies"/f"{record['backupId']}.json").read_text()
            self.assertNotIn("repositoryPassword",serialized)

    def test_restic_argv_and_environment_contain_only_credential_file_paths(self):
        policy={"backupId":"00000000-0000-0000-0000-000000000001","remotePrefix":"backups"}
        account={"provider":"backblaze-b2","endpoint":"https://s3.example.test","bucket":"bucket","prefix":"root","region":"region"}
        account_secret={"accessKeyId":"access-marker","secretAccessKey":"secret-marker"};repository_secret={"repositoryPassword":"password-marker"}
        with tempfile.TemporaryDirectory() as directory:
            old=pathlib.Path("/run/appmage/storage")
            import unittest.mock as mock
            with mock.patch("appmage_storage_server.worker_handlers.tempfile.mkdtemp",return_value=str(pathlib.Path(directory)/"runtime")):
                pathlib.Path(directory,"runtime").mkdir();runtime,environment,argv=_backup_context(policy,account,account_secret,repository_secret)
            exposed=json.dumps({"argv":argv,"environment":environment})
            self.assertNotIn("access-marker",exposed);self.assertNotIn("secret-marker",exposed);self.assertNotIn("password-marker",exposed)
            self.assertIn("AWS_SHARED_CREDENTIALS_FILE",environment)

    def test_backup_run_refreshes_the_snapshot_index(self):
        # "Back up now" must leave the new snapshot in the policy's index (2026-12-09); before,
        # the index changed only when the person pressed Snapshots.
        import unittest.mock as mock
        from appmage_storage_server import worker_handlers
        snapshot="ab"*32
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory)
            policy=store.create(backup_policy_request({"label":"Home","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            store.update(policy["backupId"],repositoryState="ready",state="idle")
            runtime=pathlib.Path(directory,"runtime");runtime.mkdir()
            calls=[]
            def restic(args,environment,is_cancelled,capture=False,**_more):
                calls.append(args[0]);return json.dumps([{"id":snapshot,"time":"2026-12-09T10:00:00Z","paths":["/home/demo"]}]) if args[0]=="snapshots" else ""
            account={"accountId":ACCOUNT,"health":"usable","ownerUid":1000}
            with mock.patch("appmage_storage_server.backup.BackupStore",lambda:BackupStore(directory)), \
                 mock.patch("appmage_storage_server.backup.resolve_backup_sources",lambda policy,**kw:[pathlib.Path(directory)]), \
                 mock.patch("appmage_storage_server.backup.backup_secret_store",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch("appmage_storage_server.store.AccountStore",lambda:types.SimpleNamespace(get=lambda _id:account)), \
                 mock.patch("appmage_storage_server.secrets.SecretStore",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch.object(worker_handlers,"_backup_context",lambda *a:(runtime,{},[])), \
                 mock.patch.object(worker_handlers,"_restic",restic), \
                 mock.patch.object(worker_handlers.pwd,"getpwuid",lambda uid:types.SimpleNamespace(pw_uid=uid,pw_gid=uid,pw_dir="/home/demo")), \
                 mock.patch.object(worker_handlers.db_export,"export_as_user",lambda *a,**k:{"exported":[],"failed":[]}), \
                 mock.patch.object(worker_handlers.db_export,"clean_as_user",lambda *a,**k:None):
                worker_handlers.backup_job({"metadata":{"backupId":policy["backupId"],"backupRevision":policy["revision"]}},lambda **kw:None,lambda:False,"run")
            after=store.get(policy["backupId"])
            self.assertEqual(["backup","snapshots"],calls)
            self.assertEqual("backup-complete",after["reason"])
            self.assertEqual([snapshot],[item["snapshotId"] for item in after["snapshots"]])

    def test_provider_errors_are_redacted_to_stable_reasons(self):
        reason=_backup_error("AccessDenied object secret-marker")
        self.assertEqual("provider-permission-denied",reason);self.assertNotIn("secret-marker",reason)
        self.assertEqual("fuse-unavailable",_backup_error("fusermount3: failed to open /dev/fuse secret-marker"))

    def test_restore_and_maintenance_are_finite_allowlisted_workers(self):
        for kind in ("storage.backup.maintain","storage.backup.check","storage.backup.restore-stage"):
            self.assertIn(kind,HANDLERS)
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_storage_server/backup.py").read_text()
        self.assertIn('len(snapshot)!=64',source);self.assertNotIn('targetPath',source)

    def test_browse_mount_is_read_only_idle_expiring_service_not_a_job(self):
        wrapper=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-storage-backup-browse").read_text()
        unit=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-storage-backup-browse@.service").read_text()
        self.assertIn('"mount",*allow_other,"--tag"',wrapper);self.assertIn("cwd=directory",wrapper)
        # --allow-other is gated: only a backup whose sources are all the
        # owner's own home may expose the read-only mount to non-root.
        self.assertIn('allow_other=["--allow-other"] if personal else []',wrapper)
        self.assertIn('s.get("classId")=="user-home" and s.get("assignedUid")==policy["ownerUid"]',wrapper)
        self.assertIn("IDLE_SECONDS=15*60",wrapper);self.assertIn("Type=notify",unit)
        self.assertNotIn("storage.backup.browse",HANDLERS)

    def test_backup_policy_can_be_disabled_and_removed_only_when_idle(self):
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory);record=store.create(backup_policy_request({"label":"B","accountId":ACCOUNT,"sources":[{"classId":"machine-config"}]}),1000)
            credentials=type("Secrets",(),{"delete":lambda self,_id:None})()
            service=type("Service",(),{"require":lambda *a,**k:None,"sender_uid":lambda self,_:1000,"jobs":type("Jobs",(),{"store":type("JobStore",(),{"list":lambda self:[]})()})(),"run_command":lambda *a,**k:None})()
            operations=BackupOperations(service,store,credentials)
            self.assertFalse(__import__("json").loads(operations.set_enabled(record["backupId"],False,":1.2"))["enabled"])
            import dbus
            restore = {"jobId": ACCOUNT, "kind": "storage.backup.restore-stage", "state": "succeeded",
                       "metadata": {"backupId": record["backupId"], "securityState": "quarantined"}}
            jobs = [restore]
            service.jobs.store.list = lambda: jobs
            with self.assertRaisesRegex(dbus.exceptions.DBusException, "restore"):
                operations.remove(record["backupId"], ":1.2")
            restore["metadata"]["securityState"] = "pending-scan"
            jobs.append({"kind": "security.scan-restore", "state": "running", "metadata": {"restoreId": ACCOUNT}})
            with self.assertRaisesRegex(dbus.exceptions.DBusException, "restore"):
                operations.remove(record["backupId"], ":1.2")
            self.assertEqual(store.get(record["backupId"])["backupId"], record["backupId"])
            restore["metadata"]["securityState"] = "deleted"
            jobs[1]["state"] = "needs-attention"
            self.assertTrue(__import__("json").loads(operations.remove(record["backupId"],":1.2"))["success"])

# The quick "Back up my whole home" exclusions as Settings shipped them before 0.3 (0.2 and 0.3-dev
# policies store exactly these). In 0.3 per-user app data moved into the home.
SHIPPED_HOME_RULES_V1=[".cache/**",".local/state/**",".local/share/Trash/**",".thumbnails/**",".local/share/baloo/**",
    ".local/share/tracker3/**",".local/share/gvfs-metadata/**",".local/share/recently-used.xbel*",".local/share/appmage/**",
    ".config/appmage/**/Cache/**","**/*.db-wal","**/*.db-shm","**/Cache/**","**/Code Cache/**","**/GPUCache/**",
    "**/ShaderCache/**","**/DawnCache/**","**/CachedData/**","**/blob_storage/**",".mozilla/firefox/**/cache2/**",
    ".mozilla/firefox/**/startupCache/**","**/node_modules/**","**/__pycache__/**","**/.venv/**","**/venv/**",
    "**/.mypy_cache/**","**/.pytest_cache/**","**/.ruff_cache/**","**/target/debug/**",".npm/_cacache/**",
    ".cargo/registry/**",".rustup/toolchains/**",".gradle/caches/**",".m2/repository/**","go/pkg/mod/cache/**",
    ".var/app/*/cache/**","snap/*/*/.cache/**",".local/share/Steam/steamapps/**",".steam/**","**/*.tmp","**/*.temp",
    "**/*.swp","**/*~","**/.DS_Store","**/*.log","**/*.log.*","**/*.sock"]


def _excluded(path, rules):
    """restic's rule for a relative pattern: it may match the path or any trailing part of it."""
    import re
    def regex(rule):
        out=""
        i=0
        while i<len(rule):
            if rule.startswith("**/",i):out+="(?:.*/)?";i+=3
            elif rule.startswith("**",i):out+=".*";i+=2
            elif rule[i]=="*":out+="[^/]*";i+=1
            else:out+=re.escape(rule[i]);i+=1
        return re.compile(out+"(?:/.*)?$")
    parts=path.split("/")
    return any(regex(rule).fullmatch("/".join(parts[i:])) for rule in rules for i in range(len(parts)))


def _settings_home_rules():
    import re
    text=(ROOT/"subsystems/web-runtime/apps/settings/src/client/components/panels/StorageDataUi.js").read_text()
    body=text.split("export const defaultHomeIgnoreRules=[",1)[1].split("];",1)[0]
    body="\n".join(line.split("//",1)[0] if line.lstrip().startswith("//") else line for line in body.splitlines())
    return re.findall(r'"([^"]+)"',body)


class HomeDataBackupCoverageTests(unittest.TestCase):
    """The default home backup covers app data that moved from /var into the home."""

    # Where 0.3 keeps a person's app data (appmage_user_dirs.TREES), relative to the home.
    PERSONAL=(".local/share/appmage/mail/mail.db",".local/share/appmage/mail/mail.db-wal",
              ".local/share/appmage/calendar/calendar.db",".local/share/appmage/contacts/contacts.db",
              ".local/share/appmage/chat/chat.db",".local/share/appmage/chat/blobs/ab",
              ".local/share/appmage/projects/demo/creation/creation.json",".local/share/appmage/experience/projects/x/index.html",
              ".local/share/appmage/sync/state.json",".local/share/appmage/browser/cookies.sqlite",
              ".local/share/appmage/browser/storage/o/LocalStorage/localstorage.sqlite3-wal",
              ".config/desktop-config/appearance.json",".config/desktop-config/settings-history.json",
              ".config/desktop-config/ai-agent/threads.db",".config/desktop-config/ai-agent/threads.db-wal",
              ".config/desktop-config/agent/turn-trace.jsonl",".config/appmage/keyring/default.db",
              ".config/appmage/keyring/default.key.cred",".config/appmage/keyring/settings.json",
              "Documents/report.odt","Projects/app/Cargo.lock")
    # Regenerable, machine-bound or unsafe to restore.
    SKIPPED=(".cache/appmage/x",".local/state/appmage/session-secret.key",".local/state/appmage/agent-token",
             ".local/state/appmage/machine-account.json",".local/state/appmage/home-data.json",
             ".local/state/appmage/.home-data-staging/0/x",".local/state/appmage/.home-data-journal",
             ".local/share/appmage/browser/WebKitCache/Version 17/Records/a",".local/share/appmage/browser/CacheStorage/s/x",
             ".local/share/appmage/whatsapp/acct/session-1.json",".local/share/appmage/mail/mail.db-shm",
             ".config/desktop-config/agent/turn-trace.jsonl.1",".config/desktop-config/agent/contract-vectors.all-minilm-l6-v2.json",
             ".var/app/org.example/cache/x")

    def test_old_quick_defaults_are_read_with_the_0_3_rules(self):
        from appmage_storage_server.schemas import effective_ignore_rules
        rules=effective_ignore_rules(SHIPPED_HOME_RULES_V1)
        for path in self.PERSONAL:
            self.assertFalse(_excluded(path,rules),path)
        for path in self.SKIPPED:
            self.assertTrue(_excluded(path,rules),path)
        # The policy as stored before 0.3 really did leave the app data out.
        self.assertTrue(_excluded(".local/share/appmage/mail/mail.db",SHIPPED_HOME_RULES_V1))
        self.assertTrue(_excluded(".config/desktop-config/ai-agent/threads.db-wal",SHIPPED_HOME_RULES_V1))

    def test_settings_list_is_the_upgraded_list(self):
        from appmage_storage_server.schemas import effective_ignore_rules
        settings=_settings_home_rules()
        self.assertEqual(sorted(set(settings)),sorted(set(effective_ignore_rules(SHIPPED_HOME_RULES_V1))))
        # A new policy made from the Settings list is already current: nothing to upgrade.
        self.assertEqual(effective_ignore_rules(settings),settings)

    def test_custom_rules_are_kept_as_written(self):
        from appmage_storage_server.schemas import effective_ignore_rules
        custom=[".local/share/appmage/**","**/*.db-wal","Downloads/**"]
        self.assertEqual(effective_ignore_rules(custom),custom)
        self.assertEqual(effective_ignore_rules(None),[])

    def test_backup_run_passes_the_upgraded_exclusions_to_restic(self):
        import unittest.mock as mock
        from appmage_storage_server import worker_handlers
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory)
            policy=store.create(backup_policy_request({"label":"Home","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}],
                                                      "ignoreRules":SHIPPED_HOME_RULES_V1}),1000)
            store.update(policy["backupId"],repositoryState="ready",state="idle")
            runtime=pathlib.Path(directory,"runtime");runtime.mkdir()
            seen={}
            def restic(args,environment,is_cancelled,capture=False,**_more):
                if args[0]=="backup":
                    seen["rules"]=pathlib.Path(args[args.index("--exclude-file")+1]).read_text().splitlines()
                return "[]" if args[0]=="snapshots" else ""
            account={"accountId":ACCOUNT,"health":"usable","ownerUid":1000}
            with mock.patch("appmage_storage_server.backup.BackupStore",lambda:BackupStore(directory)), \
                 mock.patch("appmage_storage_server.backup.resolve_backup_sources",lambda policy,**kw:[pathlib.Path(directory)]), \
                 mock.patch("appmage_storage_server.backup.backup_secret_store",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch("appmage_storage_server.store.AccountStore",lambda:types.SimpleNamespace(get=lambda _id:account)), \
                 mock.patch("appmage_storage_server.secrets.SecretStore",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch.object(worker_handlers,"_backup_context",lambda *a:(runtime,{},[])), \
                 mock.patch.object(worker_handlers,"_restic",restic), \
                 mock.patch.object(worker_handlers.pwd,"getpwuid",lambda uid:types.SimpleNamespace(pw_uid=uid,pw_gid=uid,pw_dir="/home/demo")), \
                 mock.patch.object(worker_handlers.db_export,"export_as_user",lambda *a,**k:{"exported":[],"failed":[]}), \
                 mock.patch.object(worker_handlers.db_export,"clean_as_user",lambda *a,**k:None):
                worker_handlers.backup_job({"metadata":{"backupId":policy["backupId"],"backupRevision":policy["revision"]}},lambda **kw:None,lambda:False,"run")
            self.assertNotIn(".local/share/appmage/**",seen["rules"])
            self.assertNotIn("**/*.db-wal",seen["rules"])
            self.assertIn("**/WebKitCache/**",seen["rules"])
            # The stored policy is unchanged: the upgrade is how it is read, not a rewrite.
            self.assertEqual(store.get(policy["backupId"])["ignoreRules"],SHIPPED_HOME_RULES_V1)


class BackupAccountBindingTests(unittest.TestCase):
    """A plan for someone else's home follows that account, not its UID."""

    def _service(self,uid):
        return type("Service",(),{"require":lambda *a,**k:None,"storage_accounts":types.SimpleNamespace(store=types.SimpleNamespace(get=lambda _id:{"ownerUid":uid})),"sender_uid":lambda self,_:uid,"run_command":lambda *a,**k:None,
            "jobs":type("Jobs",(),{"store":type("JobStore",(),{"list":lambda self:[]})()})()})()

    def test_another_accounts_home_is_bound_and_a_replaced_account_stops_the_plan(self):
        from unittest.mock import patch
        import uuid
        accounts={uid: types.SimpleNamespace(identity=uuid.uuid4()) for uid in (1000,1001)}
        with tempfile.TemporaryDirectory() as directory, patch(
                "appmage_storage_server.backup.registered_account", side_effect=accounts.get):
            store=BackupStore(directory)
            record=store.create(backup_policy_request({"label":"Family","accountId":ACCOUNT,"sources":[
                {"classId":"user-home","assignedUid":1000},{"classId":"user-home","assignedUid":1001}]}),1000)
            self.assertEqual(record["accountBindings"],{"1001":accounts[1001].identity.hex})
            # The account behind UID 1001 is removed and a new person gets the UID.
            accounts[1001]=types.SimpleNamespace(identity=uuid.uuid4())
            with self.assertRaisesRegex(ValueError,"identity changed"):
                store.get(record["backupId"])
            operations=BackupOperations(self._service(1000),store,type("Secrets",(),{"delete":lambda self,_id:None})())
            listed=json.loads(operations.list(":1.2"))
            self.assertEqual([(item["backupId"],item["reason"],item["enabled"]) for item in listed],
                             [(record["backupId"],"account-identity-changed",False)])
            self.assertTrue(json.loads(operations.remove(record["backupId"],":1.2"))["success"])
            self.assertEqual(json.loads(operations.list(":1.2")),[])

    def test_own_home_needs_no_binding_and_old_plans_keep_working(self):
        from unittest.mock import patch
        import uuid
        accounts={uid: types.SimpleNamespace(identity=uuid.uuid4()) for uid in (1000,1001)}
        with tempfile.TemporaryDirectory() as directory, patch(
                "appmage_storage_server.backup.registered_account", side_effect=accounts.get):
            store=BackupStore(directory)
            own=store.create(backup_policy_request({"label":"Mine","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            self.assertNotIn("accountBindings",own)
            legacy=store.create(backup_policy_request({"label":"Old","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1001}]}),1000)
            legacy.pop("bindingsVersion");legacy.pop("accountBindings",None);store._write(legacy)
            accounts[1001]=types.SimpleNamespace(identity=uuid.uuid4())
            self.assertEqual(store.get(legacy["backupId"])["backupId"],legacy["backupId"])

    def test_identity_upgrade_binds_old_plans_for_another_accounts_home(self):
        from unittest.mock import patch
        import uuid
        from appmage_storage_server.backup import bind_legacy_home_sources
        accounts={uid: types.SimpleNamespace(identity=uuid.uuid4()) for uid in (1000,1001)}
        with tempfile.TemporaryDirectory() as directory, patch(
                "appmage_storage_server.backup.registered_account", side_effect=accounts.get):
            store=BackupStore(directory)
            legacy=store.create(backup_policy_request({"label":"Old","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1001}]}),1000)
            own=store.create(backup_policy_request({"label":"Mine","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            for record in (legacy,own):
                record.pop("bindingsVersion");record.pop("accountBindings",None);store._write(record)
            self.assertEqual(bind_legacy_home_sources(1001,str(accounts[1001].identity),directory),1)
            self.assertEqual(bind_legacy_home_sources(1001,str(accounts[1001].identity),directory),0)
            self.assertEqual(bind_legacy_home_sources(1000,str(accounts[1000].identity),directory),0)
            self.assertEqual(store.get(legacy["backupId"])["accountBindings"],{"1001":accounts[1001].identity.hex})
            self.assertNotIn("accountBindings",store.get(own["backupId"]))
            accounts[1001]=types.SimpleNamespace(identity=uuid.uuid4())
            with self.assertRaisesRegex(ValueError,"identity changed"):
                store.get(legacy["backupId"])
            self.assertEqual(store.get(own["backupId"])["backupId"],own["backupId"])


class BackupRecoveryHookTests(unittest.TestCase):
    """Backup-side hooks for claude-crypt's recovery key and Attach."""
    REPO="00000000-0000-4000-8000-0000000000aa"

    def _operations(self,directory,secrets_store):
        jobs=[]
        service=types.SimpleNamespace(sender_uid=lambda _:1000,require=lambda *a,**k:None,run_command=lambda *a,**k:None,
            storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(get=lambda _id:{"health":"usable","ownerUid":1000})),
            log=types.SimpleNamespace(event=lambda *a,**k:None),
            jobs=types.SimpleNamespace(store=types.SimpleNamespace(list=lambda:[]),
                start=lambda **kw:jobs.append(kw) or {"jobId":ACCOUNT,**kw},public=lambda job:job))
        return BackupOperations(service,BackupStore(directory),secrets_store),jobs

    def test_attach_uses_the_existing_repository_and_keeps_the_passphrase_out_of_the_plan(self):
        from unittest.mock import patch
        sealed={}
        secrets_store=types.SimpleNamespace(put=lambda i,v:sealed.__setitem__(i,v),get=lambda i:sealed[i],delete=lambda i:sealed.pop(i,None))
        with tempfile.TemporaryDirectory() as directory, patch("appmage_storage_server.backup.authorize",return_value=types.SimpleNamespace(is_allowed=lambda:True,decision=None)), \
             patch("appmage_storage_server.backup.enforce_authorization",return_value=True):
            operations,jobs=self._operations(directory,secrets_store)
            result=json.loads(operations.create(json.dumps({"label":"Restored","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}],
                "attachRepositoryId":self.REPO,"recoveryPassphrase":"correct horse battery"}),":1.2"))
            plan=result["backup"]
            self.assertEqual(plan["repositoryId"],self.REPO)
            self.assertEqual(sealed[plan["backupId"]],{"repositoryPassword":"correct horse battery"})
            stored=(pathlib.Path(directory)/"backup-policies"/f"{plan['backupId']}.json").read_text()
            self.assertNotIn("correct horse",stored)
            import dbus
            with self.assertRaises(dbus.exceptions.DBusException):
                operations.create(json.dumps({"label":"X","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}],
                    "attachRepositoryId":self.REPO,"recoveryPassphrase":"short"}),":1.2")
        policy={"backupId":ACCOUNT,"repositoryId":self.REPO,"remotePrefix":"backups"}
        account={"provider":"s3","endpoint":"https://s3.example.test","bucket":"bucket","prefix":"","region":"region"}
        with tempfile.TemporaryDirectory() as directory:
            import unittest.mock as mock
            with mock.patch("appmage_storage_server.worker_handlers.tempfile.mkdtemp",return_value=str(pathlib.Path(directory)/"runtime")):
                pathlib.Path(directory,"runtime").mkdir()
                runtime,_,_=_backup_context(policy,account,{"accessKeyId":"abc","secretAccessKey":"abcdefgh"},{"repositoryPassword":"p"})
            self.assertTrue((runtime/"repository").read_text().strip().endswith("/backups/"+self.REPO))

    def _job(self,directory,policy,action,restic,secret,pending=None):
        import unittest.mock as mock
        from appmage_storage_server import worker_handlers
        runtime=pathlib.Path(directory,"runtime");runtime.mkdir(exist_ok=True)
        account={"accountId":ACCOUNT,"health":"usable","ownerUid":1000}
        # appmage-job@.service mounts backup-secrets read-only: the job may read it, never write.
        def read_only(*_a):raise OSError(30,"Read-only file system")
        sealed=types.SimpleNamespace(get=lambda _id:dict(secret),put=read_only,delete=read_only)
        pending=pending if pending is not None else {}
        recovery=types.SimpleNamespace(get=lambda _id:dict(pending[_id]),delete=lambda _id:pending.pop(_id,None))
        with mock.patch("appmage_storage_server.backup.BackupStore",lambda:BackupStore(directory)), \
             mock.patch("appmage_storage_server.backup.backup_secret_store",lambda:sealed), \
             mock.patch("appmage_storage_server.backup.recovery_key_store",lambda *a:recovery,create=True), \
             mock.patch("appmage_storage_server.store.AccountStore",lambda:types.SimpleNamespace(get=lambda _id:account)), \
             mock.patch("appmage_storage_server.secrets.SecretStore",lambda:types.SimpleNamespace(get=lambda _id:{})), \
             mock.patch.object(worker_handlers,"_backup_context",lambda *a:(runtime,{},[])), \
             mock.patch.object(worker_handlers,"_restic",restic):
            return worker_handlers.backup_job({"metadata":{"backupId":policy["backupId"],"backupRevision":policy["revision"]}},lambda **kw:None,lambda:False,action)

    def test_attached_plan_never_creates_a_repository(self):
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory)
            policy=store.create({**backup_policy_request({"label":"R","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),"repositoryId":self.REPO},1000)
            calls=[]
            def restic(args,*a,**k):
                calls.append(args[0])
                if args[0]=="cat":raise RuntimeError("backup-provider-command-failed:diagnostic-repository")
                return ""
            with self.assertRaisesRegex(RuntimeError,"attach-repository-unavailable"):
                self._job(directory,policy,"initialize",restic,{"repositoryPassword":"p"})
            self.assertNotIn("init",calls)

    def test_recovery_key_is_added_then_forgotten(self):
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory)
            policy=store.create(backup_policy_request({"label":"R","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            store.update(policy["backupId"],repositoryState="ready",state="idle")
            seen={}
            def restic(args,*a,**k):
                if args[:2]==["key","add"]:seen["key"]=pathlib.Path(args[args.index("--new-password-file")+1]).read_text().strip()
                return ""
            secret={"repositoryPassword":"p"}
            pending={policy["backupId"]:{"recoveryPassphrase":"correct horse battery"}}
            self.assertTrue(self._job(directory,policy,"recovery-key",restic,secret,pending))
            self.assertEqual(seen["key"],"correct horse battery")
            self.assertEqual(pending,{},"the sealed passphrase is deleted once added")
            self.assertEqual(secret,{"repositoryPassword":"p"},"the repository credential is untouched")
            self.assertIsInstance(store.get(policy["backupId"])["recoveryKeyAddedAt"],int)
            # A failed key add also forgets the passphrase (the person retries), and says why.
            pending[policy["backupId"]]={"recoveryPassphrase":"correct horse battery"}
            def failing(args,*a,**k):
                if args[:2]==["key","add"]:raise RuntimeError("backup-provider-command-failed:diagnostic")
                return ""
            with self.assertRaisesRegex(RuntimeError,"backup-provider-command-failed"):
                self._job(directory,policy,"recovery-key",failing,secret,pending)
            self.assertEqual(pending,{})

    def test_add_recovery_key_seals_the_passphrase_for_the_job_only(self):
        from unittest.mock import patch
        sealed={ACCOUNT:{"repositoryPassword":"p"}};pending={}
        credentials=types.SimpleNamespace(put=lambda i,v:sealed.__setitem__(i,v),get=lambda i:sealed[i],delete=lambda i:sealed.pop(i,None))
        recovery=types.SimpleNamespace(put=lambda i,v:pending.__setitem__(i,v),delete=lambda i:pending.pop(i,None))
        with tempfile.TemporaryDirectory() as directory, patch("appmage_storage_server.backup.authorize",return_value=types.SimpleNamespace(is_allowed=lambda:True,decision=None)), \
             patch("appmage_storage_server.backup.enforce_authorization",return_value=True):
            operations,jobs=self._operations(directory,credentials)
            operations.recovery=recovery
            store=operations.store
            policy=store.create(backup_policy_request({"label":"R","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            store.update(policy["backupId"],repositoryState="ready",state="idle")
            operations.add_recovery_key(policy["backupId"],json.dumps({"recoveryPassphrase":"correct horse battery"}),":1.2")
            self.assertEqual(pending,{policy["backupId"]:{"recoveryPassphrase":"correct horse battery"}})
            self.assertEqual(sealed,{ACCOUNT:{"repositoryPassword":"p"}})
            self.assertEqual(jobs[-1]["kind"],"storage.backup.recovery-key")

    def test_job_unit_lets_restic_restore_keep_file_owners(self):
        # 2026-12-16, test VM: restoring a home snapshot in appmage-job@'s sandbox failed with
        # "lchown ...: operation not permitted" on every file of the account (137 errors).
        unit=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-job@.service").read_text()
        for key in ("CapabilityBoundingSet=","AmbientCapabilities="):
            caps=[line[len(key):].split() for line in unit.splitlines() if line.startswith(key)][0]
            self.assertIn("CAP_CHOWN",caps,key)

    def test_recovery_passphrase_is_sealed_where_the_job_can_delete_it(self):
        # The job unit mounts backup-secrets read-only; the pending passphrase must live in a path
        # the job can write (2026-12-16, test VM: a job writing backup-secrets would fail).
        from appmage_storage_server.backup import recovery_key_store
        unit=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-job@.service").read_text()
        writable=[line.split("=",1)[1].split() for line in unit.splitlines() if line.startswith("ReadWritePaths=")][0]
        directory=str(recovery_key_store().root/recovery_key_store().directory)
        self.assertIn(directory,writable)


if __name__=="__main__":unittest.main()
