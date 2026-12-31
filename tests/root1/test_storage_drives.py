from __future__ import annotations
import json, pathlib, sys, tempfile, time, types, unittest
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

    def test_uploads_are_told_only_to_a_user_of_the_drive_and_only_for_names_inside_it(self):
        from appmage_storage_server import drive_uploads
        with tempfile.TemporaryDirectory() as directory:
            store=DriveStore(directory);record=store.create(drive_request({"label":"Cloud","accountId":ACCOUNT,"assignedUid":1000}),1000)
            asked=[]
            with mock.patch.object(drive_uploads,"uploads",side_effect=lambda path,items:asked.append((str(path),items)) or {}):
                operations=DriveOperations(types.SimpleNamespace(sender_uid=lambda _sender:1000),store)
                self.assertEqual("{}",operations.uploads(record["driveId"],'["a/b.txt"]',":1.2")())
                self.assertEqual([(f"/run/appmage/storage/drive-{record['driveId']}.1000.sock",["a/b.txt"])],asked)
                for bad in ('["../x"]','["/etc"]','["a//b"]','[]','["a\\u0000"]','{}','[1]',json.dumps(["x"]*51),"no"):
                    with self.assertRaises(Exception,msg=bad): operations.uploads(record["driveId"],bad,":1.2")
                stranger=DriveOperations(types.SimpleNamespace(sender_uid=lambda _sender:1001),store)
                with self.assertRaises(Exception): stranger.uploads(record["driveId"],'["a"]',":1.3")
            self.assertEqual(1,len(asked))

    def test_uploaded_is_only_what_the_service_lists(self):
        from appmage_storage_server import drive_uploads
        answers={"vfs/queue":{"queue":[{"name":"trip/day1/a.jpg"},{"name":"wait.txt"}]},"vfs/list":{"vfses":["remote:box"]}}
        def ask(_path,method,payload=None,timeout=0):
            if method=="operations/stat": return {"item":{"done":{"IsDir":True},"one.txt":{"IsDir":False,"Size":3}}.get(payload["remote"])}
            if method=="operations/list": return {"list":[{"Size":3},{"Size":4}]}
            return answers[method]
        with mock.patch.object(drive_uploads,"_ask",ask):
            self.assertEqual({"trip":{"state":"waiting"},"wait.txt":{"state":"waiting"},"wait":{"state":"missing"},"done":{"state":"uploaded","files":2,"bytes":7},"one.txt":{"state":"uploaded","files":1,"bytes":3}},
                             drive_uploads.uploads("sock",["trip","wait.txt","wait","done","one.txt"]))

    def test_a_slow_service_answers_in_time_with_what_is_known(self):
        from appmage_storage_server import drive_uploads
        now=[0]
        def ask(_path,method,payload=None,timeout=0):
            self.assertGreater(timeout,0);self.assertLessEqual(timeout,75)
            if method=="vfs/queue": return {"queue":[]}
            if method=="vfs/list": return {"vfses":["remote:"]}
            if timeout<10: now[0]+=timeout; raise TimeoutError()
            now[0]+=10
            return {"item":{"IsDir":False,"Size":1}}
        items=[f"f{n}" for n in range(50)]
        with mock.patch.object(drive_uploads,"_ask",ask): answer=drive_uploads.uploads("sock",items,clock=lambda:now[0])
        self.assertLessEqual(now[0],75)
        self.assertEqual(["uploaded"]*7+["waiting"]*43,[answer[item]["state"] for item in items])

    def test_an_answer_that_comes_byte_by_byte_ends_in_time_too(self):
        import socket,threading,time
        from appmage_storage_server import drive_uploads
        with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
            at=directory+"/s";server.bind(at);server.listen(2)
            def asked(peer):
                got=b""
                while not got.endswith(b"{}"): got+=peer.recv(65536)
            def drip():
                peer,_=server.accept()
                with peer:
                    asked(peer);peer.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
                    try:
                        for _n in range(60): peer.sendall(b" ");time.sleep(.1)
                    except OSError: pass
            threading.Thread(target=drip,daemon=True).start();begin=time.monotonic()
            with self.assertRaises(TimeoutError): drive_uploads._ask(at,"vfs/queue",timeout=.5)
            self.assertLess(time.monotonic()-begin,3)
            def answer():
                peer,_=server.accept()
                with peer: asked(peer);peer.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"queue":1}')
            threading.Thread(target=answer,daemon=True).start()
            self.assertEqual({"queue":1},drive_uploads._ask(at,"vfs/queue",timeout=5))

    def test_one_question_at_a_time_for_each_drive_and_user(self):
        import threading
        from appmage_storage_server import drive_uploads
        with tempfile.TemporaryDirectory() as directory:
            store=DriveStore(directory)
            record=store.create(drive_request({"label":"Cloud","accountId":ACCOUNT,"assignmentMode":"selected","assignedUids":[1000,1001]}),1000)
            senders={":a":1000,":b":1001};operations=DriveOperations(types.SimpleNamespace(sender_uid=senders.get),store)
            started,go,asked=threading.Event(),threading.Event(),[]
            def slow(path,_items):
                asked.append(path.name)
                if len(asked)==1: started.set();go.wait(10)
                return {}
            with mock.patch.object(drive_uploads,"uploads",side_effect=slow):
                first=threading.Thread(target=operations.uploads(record["driveId"],'["a"]',":a"));first.start();started.wait(10)
                with self.assertRaisesRegex(Exception,"asked already"): operations.uploads(record["driveId"],'["a"]',":a")()
                # Another user of the same shared drive asks their own mount, and is not held up.
                self.assertEqual("{}",operations.uploads(record["driveId"],'["a"]',":b")())
                go.set();first.join(10)
                self.assertEqual("{}",operations.uploads(record["driveId"],'["a"]',":a")())
            name=f"drive-{record['driveId']}"
            self.assertEqual([f"{name}.1000.sock",f"{name}.1001.sock",f"{name}.1000.sock"],asked)

    def test_a_drive_with_files_that_wait_is_removed_only_by_an_explicit_choice(self):
        with tempfile.TemporaryDirectory() as directory:
            store=DriveStore(directory);users={":a":1000,":b":1001,":c":1002,":admin":1003}
            record=store.create(drive_request({"label":"Cloud","accountId":ACCOUNT,"assignmentMode":"selected","assignedUids":[1000,1001]}),1000)
            drive=record["driveId"];moves=[]
            service=types.SimpleNamespace(sender_uid=users.get,is_administrator=lambda uid:uid==1003,log=mock.Mock(),platform=mock.Mock(),require_session_agent=mock.Mock(side_effect=PermissionError))
            operations=DriveOperations(service,store);operations._stop_legacy=lambda _record:None
            operations._transition=lambda action,record,uids=None:moves.append(action)
            def mark(uid,name,text):
                path=pathlib.Path(directory)/f"vfs/{drive}/{uid}/cache/vfsMeta/remote/sub/{name}"
                path.parent.mkdir(parents=True,exist_ok=True);path.write_text(text);return path
            mark(1000,"done.txt",'{"Dirty":false}');mine=mark(1000,"mine.txt",'{"Dirty":true}');torn=mark(1001,"torn.txt",'{"Dir')
            ask=lambda query,sender:json.loads(operations.waiting(json.dumps(query),sender)())["files"]
            # The owner hears a number for the whole drive; for one account only that account or an administrator does.
            self.assertEqual(2,ask({"driveId":drive},":a"));self.assertEqual(1,ask({"uid":1000},":a"));self.assertEqual(1,ask({"uid":1001},":admin"))
            for query,sender in (({"driveId":drive},":c"),({"uid":1000},":b"),({"uid":0},":a"),({"uid":"1000/../1001"},":a"),({"driveId":"*"},":a"),({"driveId":"../x"},":a"),({},":a")):
                with self.assertRaisesRegex(Exception,"Invalid query|not found|Only an admin",msg=query): operations.waiting(json.dumps(query),sender)
            with self.assertRaisesRegex(Exception,"2 files"): operations.remove(drive,":a")
            self.assertEqual([],moves);store.get(drive)
            store.root=pathlib.Path(directory)
            with mock.patch("appmage_storage_server.drives.pwd.getpwuid"),mock.patch("appmage_storage_server.drives.enforce_authorization"):
                with self.assertRaisesRegex(Exception,"1 files"): operations.set_assignments(drive,json.dumps({"assignmentMode":"selected","assignedUids":[1000]}),":a")
            self.assertEqual([1000,1001],store.get(drive)["assignedUids"])
            # Written while the drive was stopping: it starts again.
            mine.unlink();torn.unlink();store.update(drive,enabled=True)
            operations._transition=lambda action,record,uids=None:(moves.append(action),mark(1000,"late.txt",'{"Dirty":true}'))
            with self.assertRaisesRegex(Exception,"1 files"): operations.remove(drive,":a")
            self.assertEqual(["stop","start"],moves);store.get(drive)
            with self.assertRaises(Exception): operations.remove(drive,":b",anyway=True)
            # Another program of the owner can't choose it, only the desktop after it asked the person.
            with self.assertRaises(PermissionError): operations.remove(drive,":a",anyway=True)
            store.get(drive);service.require_session_agent.side_effect=None
            self.assertTrue(json.loads(operations.remove(drive,":a",anyway=True))["success"])
            cache=pathlib.Path(directory)/"vfs"/drive;aside=pathlib.Path(directory)/"vfs-removed"
            def erased():
                for _n in range(100):
                    if not any(aside.iterdir()): return True
                    time.sleep(.05)
            self.assertTrue(erased() and not cache.exists(),"the copies on this computer go with the drive")
            # An erasing that was cut short goes on at the next start. A cache without a drive record is not touched: it may hold files that wait.
            (aside/"cut-short/1000").mkdir(parents=True);cache.mkdir(parents=True)
            operations.reconcile_all();self.assertTrue(erased());self.assertTrue(cache.exists())
            mark(1000,"left.txt",'{"Dirty":true}') # a cache that could not be erased
            self.assertEqual(0,ask({"uid":1000},":a"),"the files of a removed drive are given up, not waiting")
            with self.assertRaises(Exception): store.get(drive)

    def test_the_control_socket_stays_with_root(self):
        source=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-storage-drive").read_text()
        self.assertIn('f"unix://{control}"',source)
        self.assertNotIn("--rc-addr\",\":",source)
        self.assertIn("d /run/appmage/storage 0700 root root",(ROOT/"mkosi.extra/usr/lib/tmpfiles.d/appmage-storage.conf").read_text())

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
