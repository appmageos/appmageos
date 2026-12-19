"""Account identity tests with isolated records."""
import json
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_storage_server import account_identity as accounts


class AccountIdentity(unittest.TestCase):
    def setUp(self):
        self.users = {}
        self.records = {}
        for uid, name in [(1001, "alice"), (1002, "bob")]:
            self.users[uid] = types.SimpleNamespace(pw_name=name, pw_uid=uid, pw_gid=uid+1,
                                                    pw_dir="/home/" + name)
            self.records[uid] = dict(userName=name, uid=uid, storage="directory", disposition="regular",
                                     imagePath=f"/home/{name}.homedir", uuid=str(uuid4()))
        manager = Mock()
        manager.GetUserRecordByUID.side_effect = lambda uid, timeout: (json.dumps(self.records[uid]), True, "/home")
        self.enterContext(patch.object(accounts, "home_manager", return_value=manager))
        self.enterContext(patch.object(accounts, "active_home", side_effect=lambda uid, bus, *, allow_online_resize: self.users.get(uid)))
        self.pair = tuple(accounts.active_account(uid) for uid in self.users)
        self.assertTrue(all(self.pair))

    def test_device_content_accepts_active_subvolume_identity(self):
        # Every home since 0.3 is a subvolume home (disk-encryption-and-home-storage.md §4).
        self.records[1001].update(storage="subvolume", imagePath="/home/alice.homedir")
        self.assertEqual(accounts.active_account(1001), self.pair[0])
        self.records[1001]["locked"] = True
        self.assertIsNone(accounts.active_account(1001))

    def test_inactive_nss_fallback_only_permits_verified_registration(self):
        user = self.users[1001]
        user.pw_dir = "/"
        status = accounts.home_manager().GetHomeByUID
        with patch.object(accounts.pwd, "getpwuid", return_value=user):
            status.return_value = ["alice","inactive",user.pw_gid,"Alice","/home/alice"]
            self.assertEqual(accounts.registered_account(1001), self.pair[0])
            self.assertIsNone(accounts.active_account(1001))
            for index, value in [(0,"bob"),(1,"active"),(2,1009),(4,"/")]:
                with self.subTest(index=index):
                    old = status.return_value[index]
                    status.return_value[index] = value
                    self.assertIsNone(accounts.registered_account(1001))
                    status.return_value[index] = old

    def test_unqualified_records_stay_private(self):
        original = self.records[1001]
        for changes in [dict(uuid="bad"), dict(uuid="0"*32), dict(storage="luks"),
                        dict(storage="luks", imagePath="/home/alice.home"), dict(storage="fscrypt"),
                        dict(storage="subvolume", imagePath="/home/alice.home"), dict(locked=True),
                        dict(userName="other"), dict(uid=1002), dict(realm="different"),
                        dict(disposition="system"), dict(imagePath="/home/bob.homedir")]:
            self.records[1001] = {**original, **changes}
            self.assertIsNone(accounts.active_account(1001))
        self.records[1001] = original.copy()
        del self.records[1001]["uuid"]
        self.assertIsNone(accounts.active_account(1001))
        self.assertIsNone(accounts.active_account(0))


if __name__ == "__main__":
    unittest.main()
