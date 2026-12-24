"""A backup carries a consistent copy of every app database, even under write load."""
from __future__ import annotations
import json,os,pathlib,shutil,sqlite3,sys,tempfile,threading,types,unittest
from unittest import mock

ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None
from appmage_storage_server import db_export, worker_handlers
from appmage_storage_server.backup import BackupStore
from appmage_storage_server.schemas import backup_policy_request

ACCOUNT="123e4567-e89b-12d3-a456-426614174000"


def _wal_db(path):
    path.parent.mkdir(parents=True,exist_ok=True)
    db=sqlite3.connect(path,check_same_thread=False)
    db.execute("PRAGMA journal_mode=WAL");db.execute("PRAGMA wal_autocheckpoint=8")
    db.execute("CREATE TABLE IF NOT EXISTS a(n INTEGER, pad BLOB)");db.execute("CREATE TABLE IF NOT EXISTS b(n INTEGER, pad BLOB)")
    db.commit()
    return db


class DatabaseExportTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.home=pathlib.Path(self.tmp.name)/"home/alice"
        (self.home/".local/share/appmage").mkdir(parents=True)

    def tearDown(self):self.tmp.cleanup()

    def test_copy_under_write_load_is_consistent_and_complete(self):
        live=self.home/".local/share/appmage/mail/mail.db"
        db=_wal_db(live)
        stop=threading.Event();written=[0]
        def writer():
            # Every transaction writes one row to each table: a consistent copy has equal counts.
            while not stop.is_set():
                n=written[0]+1
                db.execute("INSERT INTO a VALUES(?,?)",(n,os.urandom(3000)));db.execute("INSERT INTO b VALUES(?,?)",(n,os.urandom(3000)))
                db.commit();written[0]=n
        thread=threading.Thread(target=writer);thread.start()
        try:
            while written[0]<200:pass
            results=[]
            for _ in range(5):
                before=written[0]
                result=db_export.export(self.home)
                self.assertEqual(result["exported"],[".local/share/appmage/mail/mail.db"])
                copy=self.home/db_export.EXPORT_DIR/".local/share/appmage/mail/mail.db"
                self.assertFalse(pathlib.Path(f"{copy}-wal").exists())
                check=sqlite3.connect(copy)
                self.assertEqual(check.execute("PRAGMA integrity_check").fetchone()[0],"ok")
                a,b=(check.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in ("a","b"))
                check.close()
                self.assertEqual(a,b)
                self.assertGreaterEqual(a,before)  # nothing committed before the copy is missing
                results.append(a)
        finally:
            stop.set();thread.join();db.close()

    def test_finds_only_app_databases_and_honors_exclusions(self):
        for rel in (".local/share/appmage/chat/chat.db",".config/desktop-config/ai-agent/threads.db",
                    ".local/share/appmage/browser/WebKitCache/x.db",".local/share/appmage/notes.txt","Documents/own.db"):
            path=self.home/rel;path.parent.mkdir(parents=True,exist_ok=True)
            if rel.endswith(".db"):sqlite3.connect(path).execute("CREATE TABLE t(x)").connection.commit()
            else:path.write_text("x")
        found=db_export.find_databases(self.home,["**/WebKitCache/**"])
        self.assertEqual(sorted(found),[".config/desktop-config/ai-agent/threads.db",".local/share/appmage/chat/chat.db"])

    def test_low_space_leaves_the_database_live(self):
        _wal_db(self.home/".local/share/appmage/mail/mail.db").close()
        with mock.patch.object(db_export.shutil,"disk_usage",return_value=types.SimpleNamespace(free=10)):
            result=db_export.export(self.home)
        self.assertEqual(result["exported"],[]);self.assertEqual(result["failed"][0]["reason"],"low-space")
        self.assertEqual(db_export.live_exclusions(self.home,result["exported"]),[])

    def test_live_exclusions_escape_glob_characters(self):
        rules=db_export.live_exclusions("/home/a",[".local/share/appmage/x[1]/m*.db"])
        self.assertEqual(rules[0],"/home/a/.local/share/appmage/x\\[1\\]/m\\*.db")
        self.assertEqual(rules[1:],[rules[0]+s for s in ("-wal","-shm","-journal")])

    def test_restore_puts_copies_back_where_the_apps_read_them(self):
        target=pathlib.Path(self.tmp.name)/"staging"
        home=target/"home/alice"
        copy=home/db_export.EXPORT_DIR/".local/share/appmage/mail/mail.db"
        copy.parent.mkdir(parents=True);copy.write_bytes(b"copy")
        (home/"Documents").mkdir();(home/"Documents/a.txt").write_text("a")
        self.assertEqual(db_export.unfold_restored(target),1)
        self.assertEqual((home/".local/share/appmage/mail/mail.db").read_bytes(),b"copy")
        self.assertFalse((home/db_export.EXPORT_DIR).exists())

    def test_backup_run_backs_up_copies_instead_of_live_files_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as directory:
            store=BackupStore(directory)
            policy=store.create(backup_policy_request({"label":"Home","accountId":ACCOUNT,"sources":[{"classId":"user-home","assignedUid":1000}]}),1000)
            store.update(policy["backupId"],repositoryState="ready",state="idle")
            runtime=pathlib.Path(directory,"runtime");runtime.mkdir()
            seen={};events=[]
            def restic(args,environment,is_cancelled,capture=False,**_more):
                if args[0]=="backup":
                    events.append("restic")
                    seen["rules"]=pathlib.Path(args[args.index("--exclude-file")+1]).read_text().splitlines()
                return "[]" if args[0]=="snapshots" else ""
            account={"accountId":ACCOUNT,"health":"usable","ownerUid":1000}
            user=types.SimpleNamespace(pw_uid=1000,pw_gid=1000,pw_dir="/home/alice")
            with mock.patch("appmage_storage_server.backup.BackupStore",lambda:BackupStore(directory)), \
                 mock.patch("appmage_storage_server.backup.resolve_backup_sources",lambda policy,**kw:[pathlib.Path("/home/alice")]), \
                 mock.patch("appmage_storage_server.backup.backup_secret_store",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch("appmage_storage_server.store.AccountStore",lambda:types.SimpleNamespace(get=lambda _id:account)), \
                 mock.patch("appmage_storage_server.secrets.SecretStore",lambda:types.SimpleNamespace(get=lambda _id:{})), \
                 mock.patch.object(worker_handlers,"_backup_context",lambda *a:(runtime,{},[])), \
                 mock.patch.object(worker_handlers,"_restic",restic), \
                 mock.patch.object(worker_handlers.pwd,"getpwuid",lambda uid:user), \
                 mock.patch.object(worker_handlers.db_export,"export_as_user",lambda *a,**k:events.append("export") or {"exported":[".local/share/appmage/mail/mail.db"],"failed":[]}), \
                 mock.patch.object(worker_handlers.db_export,"clean_as_user",lambda *a,**k:events.append("clean")):
                worker_handlers.backup_job({"metadata":{"backupId":policy["backupId"],"backupRevision":policy["revision"]}},lambda **kw:None,lambda:False,"run")
            self.assertEqual(events,["export","restic","clean"])
            self.assertIn("/home/alice/.local/share/appmage/mail/mail.db",seen["rules"])
            self.assertIn("/home/alice/.local/share/appmage/mail/mail.db-wal",seen["rules"])
            self.assertNotIn(db_export.EXPORT_DIR+"/**",seen["rules"])

    def test_export_as_user_runs_as_the_account_and_drops_unsafe_paths(self):
        calls={}
        class Process:
            returncode=0
            def __init__(self,command,**kw):
                calls["command"]=command;import io;self.stdin=io.StringIO()
                self.stdout=io.StringIO(json.dumps({"exported":["ok.db","/etc/x","a/../b.db"],"failed":[]}))
            def poll(self):return 0
        user=types.SimpleNamespace(pw_uid=1000,pw_gid=1000,pw_dir="/home/alice")
        result=db_export.export_as_user(user,[],ACCOUNT,lambda:False,run=Process)
        self.assertEqual(result["exported"],["ok.db"])
        self.assertIn("--uid=1000",calls["command"]);self.assertIn("NoNewPrivileges=yes",calls["command"])

if __name__=="__main__":unittest.main()
