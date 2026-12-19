"""2026-12-17: a root process created /var/lib/appmage/machines/users/1000 as root:root 0700 before that account
signed in, so its session failed every Box listing with EACCES. appmage_machines_owner repairs that at login
(appmage-home-data@<uid>.service). There was no repair before, so these tests fail on the old image."""
import importlib.util
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("appmage_machines_owner", REPO / "mkosi.extra/usr/lib/appmage/appmage_machines_owner.py")
OWNER = importlib.util.module_from_spec(spec)
spec.loader.exec_module(OWNER)

ME = os.getuid()
REAL_STAT = os.stat
PERSON = 4242   # the account being repaired, distinct from the test runner standing in for root


def account(uid):
    if uid != PERSON:
        raise KeyError(uid)
    return types.SimpleNamespace(pw_uid=PERSON, pw_gid=PERSON)


class MachinesOwnerRepair(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name) / "users"
        self.base.mkdir()
        self.chowns = []
        patches = [mock.patch.object(OWNER, "ROOT_UID", ME),
                   mock.patch.object(OWNER.os, "chown", lambda path, uid, gid, dir_fd=None, follow_symlinks=True:
                                     self.chowns.append((path, uid, gid, follow_symlinks))),
                   mock.patch.object(OWNER.os, "fchown", lambda fd, uid, gid: self.chowns.append(("<top>", uid, gid, False)))]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def run_repair(self):
        return OWNER.repair(PERSON, base=str(self.base), getpwuid=account)

    def test_root_made_directory_is_given_to_the_account_without_following_links(self):
        top = self.base / str(PERSON)
        (top / "components").mkdir(parents=True)
        (top / "environments").mkdir()
        (top / "environments" / "default.json").write_text("{}")
        os.symlink("/etc/shadow", top / "components" / "trap")
        os.chmod(top, 0o755)
        self.assertEqual(self.run_repair(), "repaired")
        given = {path for path, uid, gid, follow in self.chowns if uid == PERSON and gid == PERSON and not follow}
        self.assertEqual(given, {"<top>", "components", "environments", "default.json", "trap"})
        self.assertTrue(all(not follow for *_rest, follow in self.chowns), "no chown follows a link")
        self.assertEqual(os.stat(top).st_mode & 0o777, 0o700)

    def test_directory_already_owned_by_the_account_is_not_touched(self):
        (self.base / str(PERSON)).mkdir()
        owned = lambda *a, **k: os.stat_result((*REAL_STAT(*a, **k)[:4], PERSON, *REAL_STAT(*a, **k)[5:]))
        with mock.patch.object(OWNER, "ROOT_UID", -1), mock.patch.object(OWNER.os, "stat", owned):
            self.assertEqual(self.run_repair(), "ok")
        self.assertEqual(self.chowns, [])

    def test_directory_made_by_another_account_is_never_adopted(self):
        top = self.base / str(PERSON)
        top.mkdir()
        (top / "planted.json").write_text("{}")
        def other(*a, **k):
            result = REAL_STAT(*a, **k)
            if a and a[0] == str(PERSON):
                return os.stat_result((*result[:4], 31337, *result[5:]))
            return result
        with mock.patch.object(OWNER.os, "stat", other):
            self.assertEqual(self.run_repair(), "moved-aside")
        self.assertFalse(top.exists())
        self.assertEqual(len(list((self.base / ".foreign").iterdir())), 1)
        self.assertEqual(self.chowns, [])

    def test_absent_directory_and_unknown_account_do_nothing(self):
        self.assertEqual(self.run_repair(), "absent")
        self.assertEqual(OWNER.repair(9999, base=str(self.base), getpwuid=account), "skipped")
        self.assertEqual(OWNER.repair(0, base=str(self.base), getpwuid=account), "skipped")

    def test_unit_runs_the_repair_before_the_session_server(self):
        unit = (REPO / "subsystems/web-runtime/apps/user-session-server/systemd/appmage-home-data@.service").read_text()
        self.assertIn("ExecStart=-/usr/lib/appmage/appmage_machines_owner.py %i", unit)
        self.assertIn("Before=user@%i.service user-session-server@%i.service", unit)
        sync = (REPO / "scripts/sync-all.sh").read_text()
        self.assertIn("mkosi.extra/usr/lib/appmage/appmage_machines_owner.py:/usr/lib/appmage/appmage_machines_owner.py", sync)


if __name__ == "__main__":
    unittest.main()
