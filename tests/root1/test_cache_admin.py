"""Root1 CacheAccounts / CacheClear (cache_admin.py).

The OS never trims caches; Settings shows every account's cache size and an administrator can
clear an idle account's cache. A signed-in account is never cleared from here (its apps may hold
the cache open; it clears its own caches per app in its session).
"""
import importlib.util
import json
import pathlib
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
from appmage_dbus_server.cache_admin import CacheAdminOperations  # noqa: E402
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from memory_folder import memory_folder  # noqa: E402
from root1_call import Root, administrator, refused_callers  # noqa: E402

spec = importlib.util.spec_from_file_location("appmage_cache_policy_admin", LIB / "appmage_cache_policy.py")
POLICY = importlib.util.module_from_spec(spec)
spec.loader.exec_module(POLICY)


class CacheAdmin(unittest.TestCase):
    def setUp(self):
        self.tmp = memory_folder()
        base = pathlib.Path(self.tmp.name)
        self.users = base / "var/cache/appmage/users"
        self.active = set()
        policy = types.SimpleNamespace(
            VAR_CACHE_USERS=str(self.users).replace(str(base), "") or "/",
            accounts=lambda: sorted(int(p.name) for p in self.users.iterdir()),
            resolve_cache=lambda uid: (str(self.users / str(uid)), None),
            cache_size=POLICY.cache_size, clear=POLICY.clear,
            account_active=lambda uid: uid in self.active)
        policy.VAR_CACHE_USERS = str(self.users)
        self.service = mock.Mock()
        self.ops = CacheAdminOperations(self.service, policy=policy)
        names = {1000: "ana", 1001: "ben"}
        patcher = mock.patch("appmage_dbus_server.cache_admin.pwd.getpwuid",
                             side_effect=lambda uid: types.SimpleNamespace(pw_name=names[uid]) if uid in names else (_ for _ in ()).throw(KeyError(uid)))
        patcher.start()
        self.addCleanup(patcher.stop)
        for uid, size in ((1000, 8192), (1001, 65536)):
            page = self.users / str(uid) / "browser/WebKitCache/r"
            page.parent.mkdir(parents=True)
            page.write_bytes(b"x" * size)

    def tearDown(self):
        self.tmp.cleanup()

    def rows(self, root):
        self.service.sender_uid, self.service.is_administrator = root.sender_uid, root.is_administrator
        return {r["uid"]: r for r in json.loads(root.call("CacheAccounts", self.ops.accounts))["accounts"]}

    def test_a_standard_account_sees_its_own_size_only(self):
        self.assertEqual([1001], list(self.rows(Root(admin=False, uid=1001))))
        self.assertEqual([], list(self.rows(Root(admin=False, uid=1002))))

    def test_an_administrator_sees_every_account(self):
        self.active.add(1000)
        rows = self.rows(Root(admin=True, uid=1000))
        self.assertEqual(rows[1000]["name"], "ana")
        self.assertTrue(rows[1000]["active"])
        self.assertGreaterEqual(rows[1001]["cacheBytes"], 65536)

    def test_an_idle_account_is_cleared_by_an_administrator(self):
        root = administrator()
        result = json.loads(root.call("CacheClear", self.ops.clear, 1001))
        self.assertEqual([("org.appmage.disk.manage", True)], root.asked)
        self.assertGreaterEqual(result["freedBytes"], 65536)
        self.assertEqual(list((self.users / "1001").iterdir()), [])
        self.assertTrue((self.users / "1000/browser/WebKitCache/r").exists())

    def test_a_signed_in_account_is_never_cleared(self):
        self.active.add(1001)
        with self.assertRaises(PermissionError):
            self.ops.clear(1001, ":1.5")
        self.assertTrue((self.users / "1001/browser/WebKitCache/r").exists())

    def test_refused_without_administrator_or_for_unknown_accounts(self):
        for why, root in refused_callers().items():
            if why == "a program that is not the session agent":
                root.polkit = False  # polkit asks for the password; it was not given
            with self.subTest(why), self.assertRaises(Exception):
                root.call("CacheClear", self.ops.clear, 1001)
        self.assertTrue((self.users / "1001/browser/WebKitCache/r").exists())
        for uid in (0, 999, 4242):
            with self.assertRaises(ValueError):
                self.ops.clear(uid, ":1.5")


if __name__ == "__main__":
    unittest.main()
