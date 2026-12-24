"""0.3: per-account caches are never trimmed by the OS; only a low-space valve.

Apps size their own caches and the person clears one in Settings.
When the var file system is below its free-space floor, the caches of accounts with no running
user manager are emptied, largest first; a running account is never touched. The resolver
(appmage_user_dirs.py) is stubbed. Fails on the 0.3 budget trim (git show 6d3c6c24), which
deleted the oldest files of every account, running or not, above min(2 GiB, 10%).
"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "appmage_cache_policy", REPO / "mkosi.extra/usr/lib/appmage/appmage_cache_policy.py")
POLICY = importlib.util.module_from_spec(spec)
spec.loader.exec_module(POLICY)


def write(path, size, mtime):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(os.urandom(size))
    os.utime(path, (mtime, mtime))
    return path


def statvfs(size, free):
    return types.SimpleNamespace(f_blocks=size // 4096, f_frsize=4096, f_bavail=free // 4096)


class Clear(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Path(self.tmp.name) / "cache"

    def tearDown(self):
        self.tmp.cleanup()

    def test_clear_empties_the_cache_and_keeps_the_directory(self):
        write(self.cache / "browser/WebKitCache/Version 17/salt", 4096, 1)
        write(self.cache / "thumbnails/a.png", 8192, 2)
        result = POLICY.clear(str(self.cache))
        self.assertGreater(result["freed"], 0)
        self.assertTrue(self.cache.is_dir())
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_a_symlink_is_never_followed(self):
        outside = write(Path(self.tmp.name) / "outside/precious", 64 * 1024, 1)
        self.cache.mkdir()
        (self.cache / "link").symlink_to(outside.parent)
        (self.cache / "filelink").symlink_to(outside)
        write(self.cache / "x", 64 * 1024, 2)
        POLICY.clear(str(self.cache))
        self.assertTrue(outside.exists())
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_the_floor_is_two_gib_or_five_percent_of_a_small_disk(self):
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(500 * 1024 ** 3, 3 * 1024 ** 3)):
            self.assertEqual(POLICY.free_space("/x"), (3 * 1024 ** 3, 2 * 1024 ** 3, False))
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(16 * 1024 ** 3, 512 * 1024 ** 2)):
            free, threshold, low = POLICY.free_space("/x")
            self.assertEqual(threshold, int(16 * 1024 ** 3 * 0.05))
            self.assertTrue(low)

    def test_no_routine_trim_is_left(self):
        for name in ("trim", "budget_for", "trim_all", "account_trim", "scan"):
            self.assertFalse(hasattr(POLICY, name), name)


class Accounts(unittest.TestCase):
    """Both account kinds, with the resolver from homedata-03 stubbed."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root, self.sys = base / "root", base / "sys"
        self.env = POLICY.Env(root=self.root, sysfs=self.sys)
        self.infos = {}
        resolver = types.ModuleType("appmage_user_dirs")
        resolver.resolve = lambda uid: self.infos[uid]
        patcher = mock.patch.dict(sys.modules, {"appmage_user_dirs": resolver})
        patcher.start()
        self.addCleanup(patcher.stop)
        (self.root / "run/appmage").mkdir(parents=True)
        (self.root / "proc/self").mkdir(parents=True)
        (self.root / "proc/self/mountinfo").write_text("")

    def tearDown(self):
        self.tmp.cleanup()

    def directory_account(self, uid=1000):
        self.infos[uid] = {"cache": f"/var/cache/appmage/users/{uid}", "homeActive": True, "home": "/home/ana"}

    def cache_of(self, uid, size):
        self.infos[uid] = {"cache": f"/var/cache/appmage/users/{uid}", "homeActive": True}
        return write(self.root / f"var/cache/appmage/users/{uid}/browser/WebKitCache/r", size, 1)

    def running(self, uid):
        sock = self.root / f"run/user/{uid}/systemd/private"
        sock.parent.mkdir(parents=True, exist_ok=True)
        sock.write_text("")

    def test_plenty_of_space_touches_nothing_even_for_a_huge_cache(self):
        page = self.cache_of(1000, 256 * 1024)
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(64 * 1024 ** 3, 30 * 1024 ** 3)):
            result = POLICY.low_space(self.env)
        self.assertEqual(result["cleared"], [])
        self.assertFalse(result["low"])
        self.assertTrue(page.exists())

    def test_low_space_never_clears_a_running_account(self):
        running = self.cache_of(1000, 256 * 1024)
        idle = self.cache_of(1001, 64 * 1024)
        self.running(1000)
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(64 * 1024 ** 3, 1 * 1024 ** 3)):
            result = POLICY.low_space(self.env)
        self.assertTrue(running.exists())
        self.assertFalse(idle.exists())
        self.assertEqual(result["keptRunning"], [1000])
        self.assertEqual([c["uid"] for c in result["cleared"]], [1001])
        state = json.loads((self.root / "run/appmage/cache-cleared.json").read_text())
        self.assertEqual([c["uid"] for c in state["cleared"]], [1001])

    def test_low_space_stops_once_above_the_floor_largest_first(self):
        big = self.cache_of(1001, 256 * 1024)
        small = self.cache_of(1002, 16 * 1024)
        answers = iter([statvfs(64 * 1024 ** 3, 1 * 1024 ** 3), statvfs(64 * 1024 ** 3, 3 * 1024 ** 3)])
        # The policy counts blocks; some file systems give a new file its blocks only seconds later.
        written = lambda path: sum(f.stat().st_size for f in Path(path).rglob("*") if f.is_file())
        with mock.patch.object(POLICY.os, "statvfs", side_effect=lambda _p: next(answers)), \
                mock.patch.object(POLICY, "cache_size", side_effect=written):
            result = POLICY.low_space(self.env)
        self.assertFalse(big.exists())
        self.assertTrue(small.exists())
        self.assertEqual([c["uid"] for c in result["cleared"]], [1001])

    def test_login_clears_only_its_own_cache_and_only_when_low(self):
        own = self.cache_of(1000, 64 * 1024)
        other = self.cache_of(1001, 256 * 1024)
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(64 * 1024 ** 3, 30 * 1024 ** 3)):
            self.assertEqual(POLICY.login(1000, self.env), {"uid": 1000, "cache": "/var/cache/appmage/users/1000"})
        self.assertTrue(own.exists())
        with mock.patch.object(POLICY.os, "statvfs", return_value=statvfs(64 * 1024 ** 3, 1 * 1024 ** 3)):
            result = POLICY.login(1000, self.env)
        self.assertFalse(own.exists())
        self.assertTrue(other.exists())
        self.assertEqual([c["uid"] for c in result["lowSpace"]["cleared"]], [1000])

    def test_the_per_home_luks_handling_is_gone(self):
        for name in ("purge", "home_bdis", "cap_bdis", "storage_class"):
            self.assertFalse(hasattr(POLICY, name), name)
        source = (REPO / "mkosi.extra/usr/lib/appmage/appmage_cache_policy.py").read_text()
        self.assertNotIn("luks", source.lower())

    def test_without_the_resolver_the_var_tier_is_used(self):
        with mock.patch.dict(sys.modules, {"appmage_user_dirs": None}):
            cache, info = POLICY.resolve_cache(1000, self.env)
        self.assertEqual((cache, info), ("/var/cache/appmage/users/1000", None))


if __name__ == "__main__":
    unittest.main()
