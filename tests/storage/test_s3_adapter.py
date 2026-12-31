from __future__ import annotations
import json, pathlib, shutil, socket, subprocess, sys, tempfile, time, types, unittest

ROOT=pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
from appmage_storage_server.store import AccountStore
from appmage_storage_server.providers import validate_s3


@unittest.skipUnless(shutil.which("rclone"), "needs rclone")
class LocalS3AdapterTest(unittest.TestCase):
    def test_list_write_read_delete_against_local_s3(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); objects=root/"objects"; (objects/"test-bucket"/"root").mkdir(parents=True)
            probe=socket.socket(); probe.bind(("127.0.0.1",0)); port=probe.getsockname()[1]; probe.close()
            server=subprocess.Popen(["rclone","serve","s3",str(objects),"--addr",f"127.0.0.1:{port}","--auth-key","test-key,test-secret"],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
            try:
                deadline=time.time()+10
                while time.time()<deadline:
                    try:
                        with socket.create_connection(("127.0.0.1",port),timeout=.2): break
                    except OSError: time.sleep(.1)
                else: self.fail("local S3 server did not start")
                store=AccountStore(root/"state")
                account=store.create({"label":"Local S3","provider":"s3","endpoint":f"http://127.0.0.1:{port}","region":"us-east-1","bucket":"test-bucket","prefix":"root","ownerUid":1000})
                secret_file=root/"secret.json"; secret_file.write_text(json.dumps({"accessKeyId":"test-key","secretAccessKey":"test-secret"}))
                self.assertTrue(validate_s3(account["accountId"],lambda **changes:None,store,types.SimpleNamespace(materialize=lambda _id:secret_file)))
                result=store.get(account["accountId"])
                self.assertEqual("usable",result["health"])
                self.assertTrue(all(result["capabilities"][key] for key in ("list","read","write","delete")))
                self.assertEqual([],list((objects/"test-bucket"/"root"/".appmage-validation").glob("*")))
            finally:
                server.terminate()
                try: server.wait(timeout=5)
                except subprocess.TimeoutExpired: server.kill(); server.wait()
                if server.stderr: server.stderr.close()


if __name__=="__main__": unittest.main()
