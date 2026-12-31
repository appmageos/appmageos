import pathlib,sys,tempfile,types,unittest
import hashlib, os, subprocess, tarfile, uuid
from unittest.mock import patch
LIVE_SCAN = os.getenv("APPMAGE_TEST_BOX_CLAMD") == "1"
ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,"/usr/lib/appmage" if LIVE_SCAN else str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_security_server.worker_handlers import _inventory,HANDLERS
from appmage_security_server.security import SecurityEventStore,SecurityOperations
from appmage_dbus_server.jobs import JobStore
from appmage_dbus_server import authorization

def _script(name):
    """A program without a .py name, as a module."""
    from importlib.machinery import SourceFileLoader
    module=types.ModuleType(name.replace("-","_"));SourceFileLoader(module.__name__,str(ROOT/"mkosi.extra/usr/lib/appmage"/name)).exec_module(module)
    return module

class SecurityTests(unittest.TestCase):
    def test_large_box_release_requires_all_scans_and_unchanged_bytes(self):
        from appmage_security_server import worker_handlers as worker
        import io
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            restores = root / "restores"
            recovery = root / "recovery"
            recovery.mkdir()
            jobs = JobStore(root / "jobs")
            home = {"profile": "wine", "batch": "fixture", "boxId": str(uuid.uuid4())}
            job = jobs.create(kind="storage.backup.restore-stage", owner_uid=1000, title="Restore",
                              message="Done", metadata={"securityState": "pending-scan", "boxHomes": [home]})
            key = job["jobId"]
            jobs.update(key, state="succeeded")
            record = {"jobId": str(uuid.uuid4()), "ownerUid": 1000, "metadata": {"restoreId": key}}
            staged = restores / key
            source = staged / restores.relative_to("/") / ".box-exports/fixture" / ("wine." + home["boxId"] + ".tar")
            source.parent.mkdir(parents=True)
            with tarfile.open(source, "w") as tar:
                for i in range(2):
                    item = tarfile.TarInfo(str(i))
                    item.size = 4096
                    tar.addfile(item, io.BytesIO(bytes(item.size)))
            ordinary = staged / "another class"
            ordinary.write_bytes(b"other data")
            scans = []
            def emulate(command, **kwargs):
                self.assertEqual(command[0], "clamdscan")
                path = pathlib.Path(command[-1])
                self.assertLessEqual(path.stat().st_size, 8192)
                scans.append(path.name)
                if len(scans) == 3:
                    with source.open("r+b") as stream:
                        stream.write(b"changed")
                return subprocess.CompletedProcess(command, 0)

            with patch.multiple(worker, RESTORES=restores, BOX_RECOVERY=recovery, JobStore=lambda: jobs,
                                _scanner_settings=lambda: (root / "scanner", 8192)), \
                 patch.object(pathlib.Path, "is_socket", return_value=True), \
                 patch.object(subprocess, "run", side_effect=emulate):
                with self.assertRaisesRegex(RuntimeError, "changed-after-scan"):
                    worker.scan_restore(record, lambda **kw: None, lambda: False)
            self.assertEqual(scans, ["another class", "group.tar", "group.tar"])
            self.assertEqual(jobs.get(key)["metadata"]["securityState"], "pending-scan")
            self.assertEqual(list(recovery.iterdir()), [])
            self.assertEqual(list((restores / ".box-exports").iterdir()), [])

    def test_box_scan_release(self):
        import appmage_security_server.worker_handlers as worker
        worker_interactions = worker.InteractionStore
        policies = self.enterContext(patch("appmage_storage_server.backup.BackupStore")).return_value
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            jobs = JobStore(root / "jobs")
            events = SecurityEventStore(root / "events")
            self.enterContext(patch("appmage_dbus_server.account_storage.RUN", root / "run"))
            restores, recovery = root / "restores", root / "recovery"
            recovery.mkdir()
            box = str(uuid.uuid4())
            home = {"profile":"ubuntu","batch":"tmpfixture","boxId":box}
            policies.get.return_value = {"ownerUid":1000, "revision":1, "sources":[
                {"classId":"box-home","boxId":box,"assignedUid":1000}]}
            restore = jobs.create(kind="storage.backup.restore-stage",owner_uid=1000,
                title="Restore",message="Done",metadata={"backupId":str(uuid.uuid4()),"backupRevision":1,"securityState":"pending-scan","boxHomes":[home]})
            key = restore["jobId"]
            jobs.update(key,state="succeeded")
            record = {"jobId":str(uuid.uuid4()),"ownerUid":1000,"metadata":{"restoreId":key}}
            source = restores / key / restores.relative_to("/") / ".box-exports/tmpfixture" / f"ubuntu.{box}.tar"
            source.parent.mkdir(parents=True)
            (root / "sample").write_text("Box recovery fixture")
            with tarfile.open(source,"w") as archive:
                archive.add(root / "sample",arcname="sample")
            def scan():
                return worker.scan_restore(record,lambda **kwargs: None,lambda: False)
            with patch.multiple(worker, RESTORES=restores, BOX_RECOVERY=recovery,
                    JobStore=lambda:jobs, SecurityEventStore=lambda:events,
                    InteractionStore=lambda:worker_interactions(root/"interactions")):
                record["ownerUid"] = 1001
                with self.assertRaisesRegex(RuntimeError,"restore-owner-mismatch"):
                    scan()
                record["ownerUid"] = 1000
                oversized = source.with_name("large.tar")
                with oversized.open("xb") as stream:
                    stream.truncate(worker._scanner_settings()[1] + 1)
                with patch.object(subprocess, "run", side_effect=AssertionError("unexpected scanner call")):
                    with self.assertRaisesRegex(RuntimeError, "security-scan-file-too-large"):
                        scan()
                self.assertEqual(jobs.get(key)["metadata"]["securityState"], "pending-scan")
                self.assertFalse((root / "quarantine").exists())
                self.assertEqual(list(recovery.iterdir()), [])
                oversized.unlink()
                if LIVE_SCAN:
                    self.assertIs(scan(),True)
                else:
                    run = subprocess.run
                    def emulate(command, **kwargs):
                        if command[0] == "clamdscan":
                            self.assertIn("--config-file="+str(worker.CLAMD_CONFIG), command)
                            return subprocess.CompletedProcess(command,0)
                        return run(command, **kwargs)
                    with patch.object(pathlib.Path,"is_socket",return_value=False):
                        self.assertEqual(scan(),"blocked")
                    with patch.object(pathlib.Path,"is_socket",return_value=True):
                        with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],2)):
                            with self.assertRaisesRegex(RuntimeError,"scanner-unavailable"):
                                scan()
                        self.assertEqual(list(recovery.iterdir()),[])
                        with patch.object(subprocess,"run",side_effect=emulate):
                            policies.get.return_value["ownerUid"]=1001
                            with self.assertRaisesRegex(RuntimeError,"restore-owner-mismatch"):
                                scan()
                            self.assertEqual(list(recovery.iterdir()),[])
                            policies.get.return_value["ownerUid"]=1000
                            self.assertIs(scan(),True)
                metadata = jobs.get(key)["metadata"]
                self.assertEqual(metadata["securityState"],"clean")
                output = recovery / "1000" / key / source.name
                self.assertEqual(output.read_bytes(),source.read_bytes())
                self.assertEqual(metadata["boxHomes"],[{"boxId":box,"profile":"ubuntu",
                    "size":output.stat().st_size,"sha256":hashlib.sha256(source.read_bytes()).hexdigest()}])
                acl = subprocess.check_output(["getfacl","-cn",str(output)],text=True)
                self.assertIn("user:1000:r--",acl)
                self.assertIn("other::---",acl)
                if LIVE_SCAN:
                    self.assertEqual(output.stat().st_uid,0)
                with self.assertRaisesRegex(RuntimeError,"not-awaiting-scan"):
                    scan()

    def test_restore_scan_is_finite_allowlisted_and_never_accepts_a_path(self):
        self.assertIn("security.scan-restore",HANDLERS)
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_security_server/security.py").read_text()
        self.assertNotIn("targetPath",source);self.assertIn('restore["kind"]!="storage.backup.restore-stage"',source)
    def test_inventory_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as root:
            path=pathlib.Path(root);(path/"file").write_text("safe");(path/"link").symlink_to(path/"file")
            with self.assertRaisesRegex(RuntimeError,"symlink"):_inventory(path)
    def test_scanner_failure_is_not_mapped_clean(self):
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_security_server/worker_handlers.py").read_text()
        self.assertIn('if completed.returncode==0:',source);self.assertIn('if completed.returncode!=1:raise RuntimeError("security-scanner-unavailable-or-failed")',source)
        self.assertIn('return "blocked"',source)
        self.assertIn('os.replace(root,target)',source);self.assertNotIn("--remove",source)
    def test_clamd_is_bounded_and_signature_updates_are_systemd_scheduled(self):
        config=(ROOT/"mkosi.extra/usr/lib/appmage/security/clamd.conf").read_text();timer=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-security-signatures.timer").read_text()
        for setting in ("MaxThreads 2","MaxQueue 16","MaxScanTime 120000","AlertExceedsMax yes"):self.assertIn(setting,config)
        self.assertIn("Persistent=true",timer);self.assertIn("OnBootSec=30sec",timer);self.assertIn("OnUnitInactiveSec=30min",timer)
    def test_scheduled_signature_update_fits_what_the_computer_runs_from(self):
        units=ROOT/"mkosi.extra/usr/lib/systemd/system"
        timer=(units/"appmage-security-signatures.timer").read_text()
        # /var in memory: nothing scheduled. A person and a scan start the update service itself, which has no condition.
        self.assertIn("ConditionPathExists=!/run/appmage/live-var-size",timer);self.assertIn("Unit=appmage-security-signatures-scheduled.service",timer)
        self.assertNotIn("Condition",(units/"appmage-security-signatures.service").read_text())
        self.assertIn('"--no-block","appmage-security-signatures.service"',(ROOT/"mkosi.extra/usr/lib/appmage/appmage_security_server/security.py").read_text())
        module=_script("appmage-security-signatures-scheduled")
        plenty,little=8*1024*1024,1024*1024
        self.assertIsNone(module.reason_to_wait("installed",30,little))
        self.assertEqual(module.reason_to_wait("portable",30,plenty),"just-started")
        self.assertEqual(module.reason_to_wait("portable",3600,little),"little-memory")
        self.assertIsNone(module.reason_to_wait("portable",3600,plenty))
        with tempfile.TemporaryDirectory() as root:
            snapshot=pathlib.Path(root)/"snapshot.json"
            self.assertEqual(module.media(snapshot),"unknown")
            snapshot.write_text('{"environment":{"media":"portable"}}');self.assertEqual(module.media(snapshot),"portable")
    def test_signature_seed_takes_no_memory_when_var_is_in_memory(self):
        module=_script("appmage-security-seed-signatures")
        names=("main.cvd","daily.cvd","bytecode.cvd")
        for in_memory in (False,True):
            with self.subTest(in_memory=in_memory),tempfile.TemporaryDirectory() as root:
                base=pathlib.Path(root);module.SOURCE=base/"image";module.TARGET=base/"clamav";module.VAR_IN_MEMORY=base/"marker"
                module.SOURCE.mkdir();module.TARGET.mkdir()
                for name in names:(module.SOURCE/name).write_text(name)
                if in_memory:module.VAR_IN_MEMORY.touch()
                account=types.SimpleNamespace(pw_uid=os.getuid(),pw_gid=os.getgid())
                with patch.object(module.pwd,"getpwnam",return_value=account),patch.object(module.subprocess,"run",return_value=types.SimpleNamespace(returncode=0)):
                    module.main()
                for name in names:
                    self.assertEqual((module.TARGET/name).is_symlink(),in_memory);self.assertEqual((module.TARGET/name).read_text(),name)
        platform=(ROOT/"mkosi.extra/usr/lib/appmage/appmage_dbus_server/platform.py").read_text()
        self.assertIn("_resume_security_jobs",platform);self.assertIn('scanner[0]=="available"',platform)
        build=(ROOT/"scripts/build-os.sh").read_text();seed=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-security-seed-signatures").read_text()
        self.assertIn("fetch-clamav-signatures.sh",build);self.assertIn("/usr/share/appmage/security/signatures",build)
        self.assertIn('sigtool","--info"',seed);self.assertIn("os.replace(temporary,target)",seed)
    def test_restore_detection_stays_on_staging_mount_until_admin_decision(self):
        for decision in ("release", "delete", "keep-then-delete"):
            with self.subTest(decision=decision):
                self._restore_decision(decision)

    def _restore_decision(self, decision):
        from appmage_security_server import worker_handlers as worker, security
        generic = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory(
            dir=os.getenv("APPMAGE_TEST_QUARANTINE_MOUNT")))) / "quarantine"
        root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        if os.getenv("APPMAGE_TEST_QUARANTINE_MOUNT"):
            self.assertNotEqual(root.stat().st_dev, generic.parent.stat().st_dev)
        restores = root / "restores"
        jobs = JobStore(root / "jobs")
        events = SecurityEventStore(root / "security")
        prompts = worker.InteractionStore(root / "interactions")
        from appmage_storage_server import backup
        from appmage_dbus_server.account_storage import account_use
        policy_store = backup.BackupStore(root)
        owner = types.SimpleNamespace(identity=uuid.uuid4())
        self.enterContext(patch.object(backup, "registered_account", return_value=owner))
        self.enterContext(patch.object(backup, "BackupStore", return_value=policy_store))
        self.enterContext(patch("appmage_dbus_server.account_storage.RUN", root / "run"))
        policy = policy_store.create({"sources": [{"classId": "android-user-data", "assignedUid": 1000}]}, 1000)
        job = jobs.create(kind="storage.backup.restore-stage", owner_uid=1000, title="Restore",
                          message="Done", metadata={"securityState": "pending-scan",
                          "backupId": policy["backupId"], "backupRevision": policy["revision"]})
        key = job["jobId"]
        jobs.update(key, state="succeeded")
        staged = restores / key
        staged.mkdir(parents=True)
        (staged / "sample").write_bytes(b"fixture")
        before = staged.stat()
        record = {"jobId": str(uuid.uuid4()), "ownerUid": 1000, "metadata": {"restoreId": key}}
        original = owner.identity
        owner.identity = uuid.uuid4()
        service = types.SimpleNamespace(jobs=types.SimpleNamespace(store=jobs), sender_uid=lambda sender: 1000,
                                        require=lambda *args, **kwargs: None)
        operations = service.security = SecurityOperations(service, events)
        with self.assertRaisesRegex(security.dbus.exceptions.DBusException, "account"):
            operations.scan_restore(key, ":1.1")
        owner.identity = original
        with patch.multiple(worker, RESTORES=restores, JobStore=lambda: jobs, SecurityEventStore=lambda: events,
                            InteractionStore=lambda: prompts), patch.object(worker, "QUARANTINE", generic, create=True), \
             patch.object(pathlib.Path, "is_socket", return_value=True), \
             patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1)):
            self.assertEqual(worker.scan_restore(record, lambda **kw: None, lambda: False), "needs-attention")
        self.assertFalse(staged.exists())
        self.assertFalse(generic.exists())
        event = events.get(jobs.get(key)["metadata"]["securityEventId"])
        held = restores / ".quarantine" / event["quarantineId"]
        self.assertTrue(os.path.samestat(before, held.stat()))
        self.assertEqual(held.parent.stat().st_mode & 0o777, 0o700)
        request = prompts.get(event["interactionId"])
        self.assertEqual(request["requiredAuthority"], "administrator")
        from appmage_dbus_server.interactions import InteractionOperations
        service.interactions = InteractionOperations(service, prompts)
        service.InteractionChanged = lambda *_: None
        allowed = False

        def require(sender, rule):
            self.assertEqual(rule, authorization.STORAGE_ADMIN)
            if not allowed:
                raise security.dbus.exceptions.DBusException("Denied")

        service.require = require
        with patch.multiple(security, RESTORES=restores, QUARANTINE=generic):
            for operation in (operations.release, operations.delete):
                with self.assertRaises(security.dbus.exceptions.DBusException):
                    operation(event["eventId"], ":1.1")
            self.assertTrue(held.exists())
            self.assertEqual(prompts.get(event["interactionId"])["state"], "pending")
            allowed = True
            owner.identity = uuid.uuid4()
            for operation in (operations.release, operations.delete):
                with self.assertRaises(security.dbus.exceptions.DBusException):
                    operation(event["eventId"], ":1.1")
            owner.identity = original
            with account_use(1000, retiring=True):
                with self.assertRaises(security.dbus.exceptions.DBusException):
                    operations.delete(event["eventId"], ":1.1")
            self.assertTrue(held.exists())
            self.assertEqual(prompts.get(event["interactionId"])["state"], "pending")
            if decision == "keep-then-delete":
                service.interactions.respond(request["requestId"], request["generation"], "keep-blocked", ":1.1")
                allowed = False
                with self.assertRaises(security.dbus.exceptions.DBusException):
                    operations.delete(event["eventId"], ":1.1")
                self.assertTrue(held.exists())
                allowed = True
            if decision != "release":
                operations.delete(event["eventId"], ":1.1")
                self.assertFalse(held.exists())
                self.assertFalse(staged.exists())
                self.assertEqual(jobs.get(key)["metadata"]["securityState"], "deleted")
                self.assertEqual(events.get(event["eventId"])["decision"], "delete")
                return
            operations.release(event["eventId"], ":1.1")
            self.assertEqual(prompts.get(event["interactionId"])["resolution"]["action"], "ignore-once")
            self.assertTrue(os.path.samestat(before, staged.stat()))
            self.assertEqual(jobs.get(key)["metadata"]["securityState"], "allowed-once")

    def test_ignore_once_releases_only_the_related_quarantine_object(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory);jobs=JobStore(root/"jobs");events=SecurityEventStore(root/"security")
            from appmage_storage_server import backup
            store = backup.BackupStore(root)
            self.enterContext(patch.object(backup, "BackupStore", return_value=store))
            policy = store.create({"sources": []}, 1000)
            restore=jobs.create(kind="storage.backup.restore-stage",owner_uid=1000,title="Restore",message="Done",
                                metadata={"securityState":"quarantined","backupId":policy["backupId"],"backupRevision":1})
            quarantine_id="123e4567-e89b-12d3-a456-426614174000";request_id="223e4567-e89b-12d3-a456-426614174000"
            event=events.create(ownerUid=1000,origin="backup-restore",objectId=restore["jobId"],verdict="malicious",state="quarantined",quarantineId=quarantine_id,interactionId=request_id)
            jobs.update(restore["jobId"],state="succeeded",metadata={**restore["metadata"],"securityEventId":event["eventId"],"quarantineId":quarantine_id})
            service=types.SimpleNamespace(jobs=types.SimpleNamespace(store=jobs));security=SecurityOperations(service,events)
            request={"origin":"security","requestId":request_id,"parameters":{"eventId":event["eventId"]}}
            import appmage_security_server.security as module
            old_restores,old_quarantine=module.RESTORES,module.QUARANTINE;module.RESTORES,module.QUARANTINE=root/"restores",root/"quarantine"
            try:
                source=module.QUARANTINE/quarantine_id;source.mkdir(parents=True);(source/"payload").write_text("test")
                security.apply_interaction(request,"ignore-once",1000)
                self.assertTrue((module.RESTORES/restore["jobId"]/"payload").is_file())
                self.assertEqual("allowed-once",jobs.get(restore["jobId"])["metadata"]["securityState"])
                self.assertEqual("ignore-once",events.get(event["eventId"])["decision"])
                security.apply_interaction(request,"ignore-once",1000)
            finally:module.RESTORES,module.QUARANTINE=old_restores,old_quarantine

if __name__=="__main__":unittest.main()
