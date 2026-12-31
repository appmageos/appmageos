"""2026-12-17: a root process created /var/lib/appmage/machines/users/1000 as root:root 0700 before that account
signed in, so its session failed every Box listing with EACCES. appmage_machines_owner repairs that at login
(appmage-home-data@<uid>.service). There was no repair before, so these tests fail on the old image."""
import importlib.util
import os
from pathlib import Path
import subprocess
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
    return types.SimpleNamespace(pw_uid=PERSON, pw_gid=PERSON, pw_name="someone")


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
        self.assertEqual([path.name for path in next((self.base / ".foreign").iterdir()).iterdir()], ["planted.json"])
        self.assertEqual(list(top.iterdir()), [], "the account gets an empty folder of its own")
        self.assertEqual(top.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.chowns, [("<top>", PERSON, PERSON, False)], "nothing planted is given to the account")

    def other_owner(self, *names):
        def other(*a, **k):
            result = REAL_STAT(*a, **k)
            return os.stat_result((*result[:4], 31337, *result[5:])) if a and a[0] in names else result
        return mock.patch.object(OWNER.os, "stat", other)

    def test_a_holder_of_somebody_else_does_not_stop_it(self):
        for name in (str(PERSON), ".foreign"):
            (self.base / name).mkdir()
        (self.base / ".foreign/theirs").write_text("x")
        with self.other_owner(str(PERSON), ".foreign"):
            self.assertEqual(self.run_repair(), "moved-aside")
        self.assertEqual(len(list((self.base / ".foreign").iterdir())), 1, "a new holder")
        self.assertEqual(len(list(self.base.glob(".untrusted-*/theirs"))), 1, "kept, not deleted")
        self.assertEqual(self.chowns, [("<top>", PERSON, PERSON, False)])

    def test_a_name_taken_again_is_moved_aside_again(self):
        top, make, left = self.base / str(PERSON), OWNER._make, [3]
        top.write_text("planted")
        def racing(*args):
            if left[0]:
                left[0] -= 1
                top.write_text("planted")
            return make(*args)
        with mock.patch.object(OWNER, "_make", racing):
            self.assertEqual(self.run_repair(), "moved-aside")
        self.assertEqual(list(top.iterdir()), [])
        self.assertEqual(len(list((self.base / ".foreign").iterdir())), 4)

    def test_a_link_in_the_place_of_the_folder_is_moved_aside(self):
        os.symlink("/etc", self.base / str(PERSON))
        self.assertEqual(self.run_repair(), "moved-aside")
        self.assertFalse((self.base / str(PERSON)).is_symlink())

    def test_the_name_is_taken_before_the_session_starts(self):
        self.assertEqual(self.run_repair(), "made")
        self.assertEqual((self.base / str(PERSON)).stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.chowns, [("<top>", PERSON, PERSON, False)])

    def test_every_shared_place_is_looked_after_at_login(self):
        places = [Path(self.tmp.name) / name for name in ("one", "two")]
        for place in places:
            place.mkdir()
        with mock.patch.object(OWNER, "BASES", tuple(map(str, places))), \
                mock.patch.object(OWNER, "LINKED", str(places[0])), mock.patch.object(OWNER, "FIRST_PERSON", 0), \
                mock.patch("pwd.getpwuid", account):
            OWNER.main(["x", str(PERSON)])
        self.assertTrue(all((place / str(PERSON)).is_dir() for place in places))
        # Every sticky place with one folder per account is in the list.
        shared = {line.split()[1] for conf in (REPO / "mkosi.extra/usr/lib/tmpfiles.d").glob("*.conf")
                  for line in conf.read_text().splitlines() if line[:2] in ("d ", "v ") and line.split()[2] == "1777"}
        looked_after = {*OWNER.BASES, OWNER.LINKED}
        self.assertEqual(shared - {"/var/lib/appmage/machines"}, looked_after)   # that one holds root's own folders
        conf = "".join(path.read_text() for path in (REPO / "mkosi.extra/usr/lib/tmpfiles.d").glob("*.conf"))
        for place in looked_after:
            self.assertIn(f"\nd {place}/.foreign 0700 root root -\n", conf)

    def test_the_identity_record_is_the_accounts_own(self):
        record = self.base / f"{PERSON}.json"
        run = lambda: OWNER.repair(PERSON, base=str(self.base), getpwuid=account, suffix=".json")
        self.assertEqual(run(), "made")
        self.assertEqual((record.read_text(), record.stat().st_mode & 0o777), ("{}\n", 0o644))
        self.assertEqual(self.chowns, [("<top>", PERSON, PERSON, False)])
        record.write_text('{"portalUserId": "planted"}')   # still the runner's file here, so not the account's
        self.assertEqual(run(), "moved-aside")
        self.assertEqual(record.read_text(), "{}\n")
        self.assertIn("planted", next((self.base / ".foreign").iterdir()).read_text())
        owned = lambda *a, **k: os.stat_result((*REAL_STAT(*a, **k)[:4], PERSON, *REAL_STAT(*a, **k)[5:]))
        with mock.patch.object(OWNER.os, "stat", owned):
            self.assertEqual(run(), "ok")

    @unittest.skipIf(ME == 0, "root owns every folder used here")
    def test_the_session_uses_only_its_own_graphics_cache(self):
        (self.base / "mine").mkdir()
        os.symlink(self.base / "mine", self.base / "link")
        for name in ("appmage-start-session", "appmage-live-session"):
            script = (REPO / "mkosi.extra/usr/local/bin" / name).read_text()
            part = script[script.index("shader_cache="):script.index("export GSK_RENDERER")]
            for folder, off in ((self.base / "mine", "false"), (self.base / "link", "true"), ("/usr/lib", "true"), (self.base / "none", "true")):
                text = part.replace("/var/lib/appmage/cache/mesa/$UID", str(folder)) + 'printf %s "$MESA_SHADER_CACHE_DISABLE"'
                self.assertEqual(subprocess.run(["bash", "-euc", text], capture_output=True, text=True, check=True).stdout, off, (name, folder))
            for line in script.splitlines():
                if "set-environment GSK_RENDERER" in line:
                    self.assertIn('MESA_SHADER_CACHE_DISABLE="$MESA_SHADER_CACHE_DISABLE"', line)

    def test_missing_place_system_and_unknown_account_do_nothing(self):
        self.assertEqual(OWNER.repair(PERSON, base=str(self.base / "none"), getpwuid=account), "absent")
        with mock.patch.object(OWNER, "FIRST_PERSON", PERSON + 1):
            self.assertEqual(self.run_repair(), "absent")
            # The live session is a desktop in use, though its UID is a system account's. Without the folder its graphics
            # driver kept nothing, and every page translated the same drawing programs again at the start.
            live = types.SimpleNamespace(pw_uid=PERSON, pw_gid=PERSON, pw_name="appmage")
            self.assertEqual(OWNER.repair(PERSON, base=str(self.base), getpwuid=lambda _uid: live), "made")
        self.assertEqual(OWNER.repair(9999, base=str(self.base), getpwuid=account), "skipped")
        self.assertEqual(OWNER.repair(0, base=str(self.base), getpwuid=account), "skipped")

    def test_the_live_accounts_cache_is_limited_because_it_is_in_memory(self):
        script = (REPO / "mkosi.extra/usr/local/bin/appmage-live-session").read_text()
        self.assertIn("export MESA_SHADER_CACHE_MAX_SIZE=64M\n", script)
        self.assertIn('MESA_SHADER_CACHE_MAX_SIZE="$MESA_SHADER_CACHE_MAX_SIZE"', next(line for line in script.splitlines() if "set-environment GSK_RENDERER" in line))

    def test_the_live_account_has_the_name_the_image_gives_it(self):
        self.assertIn(f"\nu {OWNER.LIVE_ACCOUNT} ", "\n" + (REPO / "mkosi.extra/usr/lib/sysusers.d/appmage-live.conf").read_text())

    def test_unit_runs_the_repair_before_the_session_server(self):
        unit = (REPO / "subsystems/web-runtime/apps/user-session-server/systemd/appmage-home-data@.service").read_text()
        self.assertIn("ExecStart=-/usr/lib/appmage/appmage_machines_owner.py %i", unit)
        self.assertIn("Before=user@%i.service user-session-server@%i.service", unit)
        sync = (REPO / "scripts/sync-all.sh").read_text()
        self.assertIn("mkosi.extra/usr/lib/appmage/appmage_machines_owner.py:/usr/lib/appmage/appmage_machines_owner.py", sync)


if __name__ == "__main__":
    unittest.main()
