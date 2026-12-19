"""Per-user data locations and the one-time move into the home (appmage_user_dirs.py).

A person's app data and settings live in their (possibly encrypted)
home. Spec: user-home-persistence.md section 1b."""

from __future__ import annotations

import json
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))

import appmage_user_dirs as ud  # noqa: E402


def account(uid, name, home=None, gid=None):
    return types.SimpleNamespace(pw_uid=uid, pw_gid=gid or uid, pw_name=name, pw_dir=home or f"/home/{name}")


class Machine:
    """A fake root file system with a few accounts."""

    def __init__(self, live=False):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.accounts = {
            0: account(0, "root", "/root"),
            961: account(961, "greeter", "/var/lib/greeter"),
            1000: account(1000, "alice"),
            60100: account(60100, "bob"),
            1500: account(1500, "classic"),
        }
        self.mounted = set()
        self.uuid = {"alice": "aaaa-1", "bob": "bbbb-2"}
        for name, kind in (("alice", "homedir"), ("bob", "home")):
            (self.root / f"home/{name}.{kind}").mkdir(parents=True)
            (self.root / f"home/{name}").mkdir(parents=True)
            self.mounted.add(str(self.root / f"home/{name}"))
        (self.root / "home/classic").mkdir(parents=True)
        if live:
            (self.root / "run/appmage").mkdir(parents=True)
            (self.root / "run/appmage/live-var-size").write_text("4G")
        self.env = ud.Env(root=self.root, getpwuid=self.getpwuid, ismount=lambda p: str(p) in self.mounted,
                          account_uuid=lambda name: self.uuid.get(name))

    def getpwuid(self, uid):
        if uid not in self.accounts:
            raise KeyError(uid)
        return self.accounts[uid]

    def p(self, path):
        return self.root / path.lstrip("/")

    def write(self, path, text="x"):
        target = self.p(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        return target

    def legacy(self, uid=1000):
        base = f"/var/lib/appmage/users/{uid}"
        self.write(f"{base}/config/appmage/keyring/default.db", "keyring")
        self.write(f"{base}/config/desktop-config/agent/turn-trace.jsonl", "trace")
        self.write(f"{base}/config/desktop-config/agent/turn-trace.jsonl.1", "old trace")
        self.write(f"{base}/data/appmage/chat/chat.db", "chat")
        self.write(f"{base}/data/flatpak/repo/config", "flatpak")
        self.write(f"{base}/data/waydroid/data/x", "android")
        self.write(f"{base}/state/appmage/s.json", "state")
        self.write(f"{base}/session-secret.key", "secret")
        self.write(f"{base}/agent-token", "token")
        os.chown(self.p(base), os.getuid(), os.getgid())
        return base

    def migrate(self, uid=1000, **kw):
        kw.setdefault("run_as_user", lambda acct, plan: ud.copy_as_user(plan, self.env))
        with mock.patch.object(ud, "var_root", lambda u: f"/var/lib/appmage/users/{u}"):
            return ud.migrate(uid, self.env, **kw)


class ResolveTests(unittest.TestCase):
    def setUp(self):
        self.m = Machine()
        # The fake legacy tree is owned by whoever runs the test; treat that as the account.
        self.m.accounts[1000] = account(os.getuid(), "alice") if os.getuid() == 1000 else self.m.accounts[1000]

    def test_account_classes(self):
        env = self.m.env
        self.assertEqual(ud.account_class(0, env)[0], "system")
        self.assertEqual(ud.account_class(961, env)[0], "system")
        self.assertEqual(ud.account_class(1000, env)[0], "human")  # directory home
        self.assertEqual(ud.account_class(60100, env)[0], "human")  # a pre-0.3 dev image home
        self.assertEqual(ud.account_class(1500, env)[0], "system")  # no homed backing store
        self.assertEqual(ud.account_class(4242, env)[0], "system")  # unknown uid

    def test_new_human_account_starts_in_home(self):
        info = ud.resolve(60100, self.m.env)
        self.assertEqual(info["layout"], "home")
        self.assertEqual(info["config"], "/home/bob/.config")
        self.assertEqual(info["data"], "/home/bob/.local/share")
        self.assertEqual(info["state"], "/home/bob/.local/state")
        self.assertEqual(info["appState"], "/home/bob/.local/state/appmage")

    def test_greeter_and_root_keep_var(self):
        for uid in (0, 961):
            info = ud.resolve(uid, self.m.env)
            self.assertEqual(info["layout"], "var")
            self.assertEqual(info["config"], f"/var/lib/appmage/users/{uid}/config")
            self.assertEqual(info["appState"], f"/var/lib/appmage/users/{uid}")

    def test_live_account_keeps_var_and_is_never_moved(self):
        m = Machine(live=True)
        info = ud.resolve(1000, m.env)
        self.assertEqual(info["class"], "live")
        self.assertEqual(info["layout"], "var")
        m.legacy()
        self.assertEqual(m.migrate()["status"], "skipped")
        self.assertTrue(m.p("/var/lib/appmage/users/1000/agent-token").exists())

    def test_every_cache_is_the_var_tier_and_stores_stay_in_var(self):
        # No home is encrypted on its own any more (disk-encryption-and-home-storage.md §4): every
        # account's cache is the /var tier, which a protected install encrypts with the rest.
        live = Machine(live=True)
        for env, uid in ((self.m.env, 0), (self.m.env, 961), (self.m.env, 1000), (self.m.env, 60100),
                         (self.m.env, 1500), (live.env, 1000), (live.env, 60100)):
            info = ud.resolve(uid, env)
            values = ud.environment(info)
            self.assertEqual(values["XDG_CACHE_HOME"], f"/var/cache/appmage/users/{uid}")
            self.assertEqual(info["cache"], f"/var/cache/appmage/users/{uid}")
            self.assertNotIn("homeStorage", info)
            self.assertEqual(info["flatpak"], f"/var/lib/appmage/users/{uid}/data/flatpak")
            self.assertEqual(info["waydroid"], f"/var/lib/appmage/users/{uid}/data/waydroid")

    def test_a_subvolume_or_legacy_image_home_is_a_person(self):
        self.assertTrue(ud.has_homed_home("alice", self.m.env))  # .homedir (subvolume or directory)
        self.assertTrue(ud.has_homed_home("bob", self.m.env))  # .home left by a pre-0.3 dev image
        self.assertFalse(ud.has_homed_home("classic", self.m.env))
        self.assertFalse(hasattr(ud, "home_storage"))

    def test_inactive_home_never_gets_home_paths(self):
        self.m.mounted.clear()
        info = ud.resolve(60100, self.m.env)
        self.assertFalse(info["homeActive"])
        with self.assertRaises(ud.HomeInactive):
            ud.environment(info)
        self.assertEqual(self.m.migrate(60100)["code"], "home-inactive")
        self.assertFalse(self.m.p("/home/bob/.local").exists())

    def test_env_file_format(self):
        text = ud.format_env(ud.environment(ud.resolve(60100, self.m.env)))
        self.assertIn("XDG_CONFIG_HOME=/home/bob/.config\n", text)
        self.assertIn("APPMAGE_HOME_DATA=home\n", text)
        with self.assertRaises(ValueError):
            ud.format_env({"X": "a\nB=c"})


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.m = Machine()
        self.m.accounts[1000] = account(os.getuid(), "alice")
        self.uid = os.getuid()
        if self.uid != 1000:
            self.m.accounts[self.uid] = self.m.accounts[1000]
        self.base = self.m.legacy(self.uid)
        self.home = self.m.p("/home/alice")

    def resolve(self):
        with mock.patch.object(ud, "var_root", lambda u: f"/var/lib/appmage/users/{u}"):
            return ud.resolve(self.uid, self.m.env)

    def test_pending_legacy_data_keeps_var_until_moved(self):
        self.assertEqual(self.resolve()["layout"], "var")

    def test_success_moves_everything_but_the_stores(self):
        result = self.m.migrate(self.uid)
        self.assertEqual(result["status"], "ok")
        self.assertEqual((self.home / ".config/appmage/keyring/default.db").read_text(), "keyring")
        self.assertEqual((self.home / ".local/share/appmage/chat/chat.db").read_text(), "chat")
        self.assertEqual((self.home / ".local/state/appmage/s.json").read_text(), "state")
        self.assertEqual((self.home / ".local/state/appmage/session-secret.key").read_text(), "secret")
        self.assertEqual((self.home / ".local/state/appmage/agent-token").read_text(), "token")
        self.assertFalse((self.home / ".config/desktop-config/agent/turn-trace.jsonl.1").exists(), "trace rotation trimmed")
        # Stores stay; the old copy is gone from the account's /var folder.
        self.assertTrue(self.m.p(f"{self.base}/data/flatpak/repo/config").exists())
        self.assertTrue(self.m.p(f"{self.base}/data/waydroid/data/x").exists())
        self.assertFalse(self.m.p(f"{self.base}/agent-token").exists())
        self.assertFalse(self.m.p(f"{self.base}/config").exists())
        quarantine = self.m.p("/var/lib/appmage/home-data-migrated")
        self.assertEqual(oct(quarantine.stat().st_mode & 0o777), "0o700")
        self.assertEqual(len(list(quarantine.iterdir())), 1)
        marker = json.loads((self.home / ud.MARKER).read_text())
        self.assertEqual((marker["uid"], marker["name"], marker["uuid"]), (self.uid, "alice", "aaaa-1"))
        self.assertEqual(self.resolve()["layout"], "home")
        self.assertFalse((self.home / ud.STAGING).exists())
        self.assertFalse((self.home / ud.JOURNAL).exists())

    def test_absolute_paths_in_settings_follow_the_move(self):
        store = f"/var/lib/appmage/users/{self.uid}"
        self.m.write(f"{store}/config/appmage/keyring/settings.json", json.dumps({"keyrings": [
            {"path": f"{store}/config/appmage/keyring/default.db", "isDefault": True}],
            "flatpak": f"{store}/data/flatpak", "token": f"{store}/agent-token"}))
        self.m.migrate(self.uid)
        data = json.loads((self.home / ".config/appmage/keyring/settings.json").read_text())
        self.assertEqual(data["keyrings"][0]["path"], "/home/alice/.config/appmage/keyring/default.db")
        self.assertEqual(data["flatpak"], f"{store}/data/flatpak", "stores that stay keep their path")
        self.assertEqual(data["token"], "/home/alice/.local/state/appmage/agent-token")

    def test_assistant_summaries_follow_the_move_but_transcripts_stay(self):
        import sqlite3
        store = f"/var/lib/appmage/users/{self.uid}"
        db = self.m.p(f"{store}/config/desktop-config/ai-agent/threads.db")
        db.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(db)
        con.executescript("CREATE TABLE threads(id TEXT, compacted_summary TEXT); CREATE TABLE memory_vectors(text TEXT);"
                          "CREATE TABLE messages(content TEXT);")
        old = f"{store}/data/appmage/projects/garden"
        con.execute("INSERT INTO threads VALUES ('t', ?)", (f"Built it in {old}.",))
        con.execute("INSERT INTO memory_vectors VALUES (?)", (f"project at {old}",))
        con.execute("INSERT INTO messages VALUES (?)", (f"saved to {old}",))
        con.commit(); con.close()
        self.m.migrate(self.uid)
        con = sqlite3.connect(self.home / ".config/desktop-config/ai-agent/threads.db")
        new = "/home/alice/.local/share/appmage/projects/garden"
        self.assertEqual(con.execute("SELECT compacted_summary FROM threads").fetchone()[0], f"Built it in {new}.")
        self.assertEqual(con.execute("SELECT text FROM memory_vectors").fetchone()[0], f"project at {new}")
        self.assertEqual(con.execute("SELECT content FROM messages").fetchone()[0], f"saved to {old}")

    def test_rerun_is_idempotent_and_deletes_the_old_copy_after_confirmation(self):
        self.m.migrate(self.uid)
        snapshot = sorted(str(p.relative_to(self.home)) for p in self.home.rglob("*"))
        result = self.m.migrate(self.uid)
        self.assertEqual((result["status"], result["moved"]), ("ok", 0))
        self.assertEqual(sorted(str(p.relative_to(self.home)) for p in self.home.rglob("*")), snapshot)
        self.assertEqual(list(self.m.p("/var/lib/appmage/home-data-migrated").iterdir()), [])

    def test_existing_home_file_is_kept_beside_the_moved_one(self):
        (self.home / ".config/appmage/keyring").mkdir(parents=True)
        (self.home / ".config/appmage/keyring/default.db").write_text("home copy")
        self.m.migrate(self.uid)
        self.assertEqual((self.home / ".config/appmage/keyring/default.db").read_text(), "keyring")
        self.assertEqual((self.home / ".config/appmage/keyring/default.db.pre-0.3").read_text(), "home copy")

    def test_low_space_leaves_everything_untouched_with_a_warning(self):
        tiny = types.SimpleNamespace(f_bavail=1, f_frsize=4096)
        with mock.patch.object(ud.os, "statvfs", lambda p: tiny):
            result = self.m.migrate(self.uid)
        self.assertEqual((result["status"], result["code"]), ("failed", "low-space"))
        self.assertTrue(self.m.p(f"{self.base}/config/appmage/keyring/default.db").exists())
        self.assertFalse((self.home / ".config").exists())
        info = self.resolve()
        self.assertEqual((info["layout"], info["warning"]), ("var", "low-space"))
        self.assertEqual(ud.environment(info)["APPMAGE_HOME_DATA_WARNING"], "low-space")

    def test_copy_failure_keeps_the_old_data_in_use(self):
        def boom(acct, plan):
            raise RuntimeError("disk error")
        self.assertEqual(self.m.migrate(self.uid, run_as_user=boom)["code"], "copy-failed")
        self.assertEqual(self.m.p(f"{self.base}/agent-token").read_text(), "token")
        self.assertEqual(self.resolve()["layout"], "var")

    def test_crash_midway_keeps_old_data_and_the_next_run_finishes(self):
        real = ud._merge
        calls = {"n": 0}

        def crash(*args):
            calls["n"] += 1
            if calls["n"] == 3:
                raise OSError("power cut")
            return real(*args)

        with mock.patch.object(ud, "_merge", crash):
            self.assertEqual(self.m.migrate(self.uid)["status"], "failed")
        self.assertEqual(self.m.p(f"{self.base}/config/appmage/keyring/default.db").read_text(), "keyring")
        self.assertEqual(self.m.p(f"{self.base}/agent-token").read_text(), "token")
        self.assertFalse((self.home / ud.MARKER).exists())
        self.assertEqual(self.resolve()["layout"], "var")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual(self.resolve()["layout"], "home")
        self.assertEqual(list(self.home.rglob("*.pre-0.3*")), [], "a path moved by the crashed run is replaced, not backed up")

    def test_keyring_plain_key_is_never_copied(self):
        self.m.write(f"{self.base}/config/appmage/keyring/default.key", "PLAIN")
        self.assertEqual(self.m.migrate(self.uid)["code"], "keyring-not-converted")
        self.assertFalse((self.home / ".config").exists())
        self.m.write(f"{self.base}/config/appmage/keyring/default.key.cred", "sealed")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual((self.home / ".config/appmage/keyring/default.key.cred").read_text(), "sealed")
        self.assertEqual((self.home / ".config/appmage/keyring/default.db").read_text(), "keyring")
        self.assertFalse((self.home / ".config/appmage/keyring/default.key").exists())
        self.assertEqual([p for p in self.home.rglob("*") if p.is_file() and p.read_bytes() == b"PLAIN"], [])

    def test_never_sealable_keyring_moves_with_its_key_after_one_session(self):
        self.m.write(f"{self.base}/config/appmage/keyring/default.key", "PLAIN")
        self.assertEqual(self.m.migrate(self.uid)["code"], "keyring-not-converted")
        # The session ran once and could not seal it (no TPM2, no host credential): move anyway.
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual((self.home / ".config/appmage/keyring/default.key").read_text(), "PLAIN")
        self.assertEqual(self.resolve()["layout"], "home")

    def test_data_owned_by_another_uid_is_refused(self):
        self.m.write(f"{self.base}/.owner-uuid", "someone-else")
        self.assertEqual(self.m.migrate(self.uid)["code"], "foreign-data")
        self.assertTrue(self.m.p(f"{self.base}/agent-token").exists())

    def test_account_without_uuid_still_moves(self):
        self.m.uuid.clear()
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertIsNone(json.loads((self.home / ud.MARKER).read_text())["uuid"])

    def test_new_account_gets_a_marker_without_a_copy(self):
        result = self.m.migrate(60100, run_as_user=lambda acct, plan: ud.copy_as_user(plan, self.m.env))
        self.assertEqual((result["status"], result["moved"]), ("ok", 0))
        self.assertTrue(self.m.p("/home/bob/" + ud.MARKER).exists())
        self.assertFalse(self.m.p("/var/lib/appmage/users/60100").exists(), "no stray /var copy for a new account")


class Killed(BaseException):
    """What systemd's SIGKILL at TimeoutStartSec looks like to migrate(): nothing after it runs."""


class ReviewTests(unittest.TestCase):
    """Review of homedata-03 (2026-12-16): each test fails on d0892b5c."""

    def setUp(self):
        self.m = Machine()
        self.uid = os.getuid()
        self.m.accounts[self.uid] = account(self.uid, "alice")
        self.base = self.m.legacy(self.uid)
        self.home = self.m.p("/home/alice")
        self.quarantine = self.m.p("/var/lib/appmage/home-data-migrated")

    def resolve(self):
        with mock.patch.object(ud, "var_root", lambda u: f"/var/lib/appmage/users/{u}"):
            return ud.resolve(self.uid, self.m.env)

    def held(self):
        return sorted(p.name for p in self.quarantine.iterdir()) if self.quarantine.exists() else []

    # 1. Root never follows a link the account swapped in, never opens a FIFO.
    def test_tree_swapped_for_a_link_after_the_copy_never_moves_or_deletes_its_target(self):
        victim = self.m.p("/etc/victimdir")
        (victim / "appmage").mkdir(parents=True)
        (victim / "appmage/important").write_text("system file")
        real = ud._quarantine

        def swap(uid, env, entries=None):
            store = self.m.p(self.base)
            os.rename(store / "config", store / "config.real")
            os.symlink(str(victim), store / "config")
            return real(uid, env, entries)

        with mock.patch.object(ud, "_quarantine", swap):
            self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual((victim / "appmage/important").read_text(), "system file")
        self.m.migrate(self.uid)  # next login deletes the held copy
        self.assertEqual(self.held(), [])
        self.assertEqual((victim / "appmage/important").read_text(), "system file")
        self.assertTrue(self.m.p(f"{self.base}/data/flatpak/repo/config").exists(), "stores that stay are back")

    def test_fifos_never_block_and_are_never_copied(self):
        os.mkfifo(self.m.p(f"{self.base}/data/appmage/chat/pipe"))
        os.mkfifo(self.m.p(f"{self.base}/{ud.OWNER_FILE}"))
        self.assertEqual(self.m.migrate(self.uid)["code"], "foreign-data", "a FIFO owner stamp is refused, not read")
        os.unlink(self.m.p(f"{self.base}/{ud.OWNER_FILE}"))
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertFalse(os.path.lexists(self.home / ".local/share/appmage/chat/pipe"))
        os.unlink(self.home / ud.MARKER)
        os.mkfifo(self.home / ud.MARKER)
        self.assertIsNone(ud.read_marker("/home/alice", self.uid, self.m.env), "a FIFO marker is not opened for reading")

    # 2. After the marker the home always wins.
    def test_var_data_after_the_marker_never_overwrites_the_home(self):
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        (self.home / ".local/share/appmage/chat/chat.db").write_text("NEW")
        self.m.write(f"{self.base}/data/appmage/chat/chat.db", "STALE")  # e.g. a rollback to 0.2
        result = self.m.migrate(self.uid)
        self.assertEqual((self.home / ".local/share/appmage/chat/chat.db").read_text(), "NEW")
        self.assertEqual(list(self.home.rglob("*.pre-0.3*")), [])
        recovered = self.m.p("/home/alice/" + result["recovered"])
        self.assertEqual((recovered / "data/appmage/chat/chat.db").read_text(), "STALE")
        self.assertFalse(self.m.p(f"{self.base}/data/appmage").exists())

    def test_waydroid_launchers_stay_beside_its_data(self):
        self.m.write(f"{self.base}/data/applications/waydroid.com.example.desktop", "android")
        self.m.write(f"{self.base}/data/applications/notes.desktop", "mine")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual(self.m.p(f"{self.base}/data/applications/waydroid.com.example.desktop").read_text(), "android")
        self.assertEqual((self.home / ".local/share/applications/notes.desktop").read_text(), "mine")
        self.assertEqual(self.m.migrate(self.uid).get("recovered"), None, "the launchers are not leftovers")

    def test_browser_disk_caches_are_never_copied(self):
        self.m.write(f"{self.base}/data/appmage/browser/profiles/p1/WebKitCache/blob", "cache")
        self.m.write(f"{self.base}/data/appmage/browser/profiles/p1/CacheStorage/x", "cache")
        self.m.write(f"{self.base}/data/appmage/browser/profiles/p1/cookies.db", "cookies")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        profile = self.home / ".local/share/appmage/browser/profiles/p1"
        self.assertEqual((profile / "cookies.db").read_text(), "cookies")
        self.assertFalse((profile / "WebKitCache").exists())
        self.assertFalse((profile / "CacheStorage").exists())

    def test_a_signed_out_homed_account_is_still_a_person_whose_home_is_closed(self):
        # systemd-homed reports an inactive home as "/" (found on a test VM, 2026-12-16).
        self.m.accounts[self.uid] = types.SimpleNamespace(pw_uid=self.uid, pw_gid=self.uid, pw_name="alice", pw_dir="/",
                                                          pw_shell="/usr/bin/systemd-home-fallback-shell")
        self.m.mounted.clear()
        info = self.resolve()
        self.assertEqual((info["class"], info["home"], info["homeActive"]), ("human", "/home/alice", False))
        self.assertEqual(self.m.migrate(self.uid)["code"], "home-inactive")
        self.m.mounted.add(str(self.home))
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")

    def test_a_held_account_never_moves_until_released(self):
        ud.hold_migration(self.uid, self.m.env)
        self.assertEqual(self.m.migrate(self.uid, run_as_user=lambda a, p: self.fail("moved while held"))["status"], "held")
        self.assertEqual(self.m.p(f"{self.base}/agent-token").read_text(), "token")
        self.assertEqual(self.resolve()["layout"], "var")
        ud.retry_migration(self.uid, self.m.env)
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")

    def test_a_login_with_a_closed_home_keeps_the_last_real_status(self):
        # Found on a test VM (2026-12-16): a login while homed had not opened the home yet overwrote
        # "interrupted" with "pending/home-inactive", so the next login retried the move unasked
        # (and dropped the attempt count).
        def killed(acct, plan):
            raise Killed()

        with self.assertRaises(Killed):
            self.m.migrate(self.uid, run_as_user=killed)
        self.assertEqual(self.m.migrate(self.uid)["code"], "interrupted")
        self.m.mounted.discard(str(self.home))
        self.assertEqual(self.m.migrate(self.uid)["code"], "interrupted")
        self.m.mounted.add(str(self.home))
        result = self.m.migrate(self.uid, run_as_user=lambda a, p: self.fail("retried without --retry-migration"))
        self.assertEqual((result["code"], result.get("attempts")), ("interrupted", 1))
        self.assertEqual(self.resolve()["warning"], "interrupted")

    # 4. A long move never blocks every login.
    def test_a_killed_move_is_not_retried_at_login_until_asked(self):
        def killed(acct, plan):
            raise Killed()

        with self.assertRaises(Killed):
            self.m.migrate(self.uid, run_as_user=killed)
        self.assertEqual(ud.read_status(self.uid, self.m.env)["status"], "in-progress")
        calls = []
        result = self.m.migrate(self.uid, run_as_user=lambda acct, plan: calls.append(plan))
        self.assertEqual((result["status"], result["code"], calls), ("failed", "interrupted", []))
        self.assertEqual(self.m.migrate(self.uid, run_as_user=lambda a, p: calls.append(p))["code"], "interrupted")
        info = self.resolve()
        self.assertEqual((info["layout"], info["warning"]), ("var", "interrupted"))
        self.assertEqual(self.m.p(f"{self.base}/agent-token").read_text(), "token")
        ud.retry_migration(self.uid, self.m.env)
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")

    def test_a_move_estimated_too_long_is_not_started(self):
        with mock.patch.object(ud, "MOVE_BYTES_PER_SECOND", 1):
            result = self.m.migrate(self.uid, run_as_user=lambda a, p: self.fail("copy started"))
        self.assertEqual(result["code"], "too-large")
        self.assertEqual(self.resolve()["warning"], "too-large")
        self.assertLess(ud.COPY_TIMEOUT, 30 * 60, "the copy is killed inside the unit's 30 min")

    # 5. Power loss after the marker.
    def test_whole_file_system_is_flushed_before_the_marker(self):
        seen = []
        with mock.patch.object(ud, "_syncfs", lambda path: seen.append((self.home / ud.MARKER).exists())):
            self.m.migrate(self.uid)
        self.assertEqual(seen[0], False, "syncfs ran before the marker existed")
        marker = json.loads((self.home / ud.MARKER).read_text())
        self.assertIn(".local/state/appmage/agent-token", marker["moved"])

    def test_old_copy_is_kept_when_a_moved_folder_is_missing(self):
        self.m.migrate(self.uid)
        import shutil
        shutil.rmtree(self.home / ".local/share/appmage")  # lost in a power cut after the marker
        self.m.migrate(self.uid)
        self.assertEqual(len(self.held()), 1)

    def test_crash_while_moving_the_old_copy_aside_is_finished_next_time(self):
        real = ud._restore_stays
        with mock.patch.object(ud, "_restore_stays", side_effect=OSError("power cut")):
            result = self.m.migrate(self.uid)
        self.assertEqual((result["status"], result["code"]), ("ok", "old-copy-pending"))
        self.assertTrue(self.held()[0].endswith(".pending"))
        self.assertEqual(self.resolve()["layout"], "home")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertTrue(self.m.p(f"{self.base}/data/flatpak/repo/config").exists())
        self.assertTrue(self.m.p(f"{self.base}/data/waydroid/data/x").exists())
        self.assertEqual(self.held(), [], "finished, then deleted after the confirmed marker")
        del real

    # 7. The owner stamp is written, and a reused uid is refused.
    def test_store_is_stamped_and_a_reused_uid_is_refused(self):
        self.m.migrate(self.uid)
        self.assertEqual(self.m.p(f"{self.base}/{ud.OWNER_FILE}").read_text().strip(), "aaaa-1")
        self.m.uuid["alice"] = "new-account"
        import shutil
        shutil.rmtree(self.home / ".local")  # a new account record on the same uid, fresh home
        self.m.write(f"{self.base}/agent-token", "old account's token")
        self.assertEqual(self.m.migrate(self.uid)["code"], "foreign-data")
        self.assertFalse((self.home / ".local/state/appmage/agent-token").exists())

    # 8. An encrypted home leaves no plaintext cache in /var.
    def test_a_persons_var_cache_is_kept_and_created(self):
        # The per-home (LUKS) cache move is gone: the cache tier stays for every account.
        self.m.accounts[self.uid] = account(self.uid, "bob")
        self.home = self.m.p("/home/bob")
        self.m.write(f"/var/cache/appmage/users/{self.uid}/webkit/x", "cached")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")
        self.assertEqual(self.m.p(f"/var/cache/appmage/users/{self.uid}/webkit/x").read_text(), "cached")
        ud.ensure_var_cache(961, self.m.env)
        self.assertTrue(self.m.p("/var/cache/appmage/users/961").is_dir())
        self.assertFalse(hasattr(ud, "_drop_plain_cache"))

    # 9. A deferred keyring and low space never alternate.
    def test_keyring_deferral_survives_a_low_space_login(self):
        self.m.write(f"{self.base}/config/appmage/keyring/default.key", "PLAIN")
        self.assertEqual(self.m.migrate(self.uid)["code"], "keyring-not-converted")
        tiny = types.SimpleNamespace(f_bavail=1, f_frsize=4096)
        with mock.patch.object(ud.os, "statvfs", lambda p: tiny):
            self.assertEqual(self.m.migrate(self.uid)["code"], "low-space")
        self.assertEqual(self.m.migrate(self.uid)["status"], "ok")

    # 11. The web shell keeps GTK's ~/.config for every class.
    def test_shell_environment_is_only_cache_and_data(self):
        for uid in (961, 0):
            values = ud.shell_environment(ud.resolve(uid, self.m.env))
            self.assertEqual(sorted(values), ["XDG_CACHE_HOME", "XDG_DATA_HOME"])

    # 12. Whole path parts only.
    def test_rewrite_matches_whole_path_parts(self):
        store, home = "/var/lib/appmage/users/1000", "/home/alice"
        text = ud._rewrite_text(f'"{store}/config" "{store}/configuration/x" "{store}/data/flatpakx" "{store}/data/flatpak/y"', store, home)
        self.assertEqual(text, '"/home/alice/.config" "/home/alice/.local/state/appmage/configuration/x" '
                               '"/home/alice/.local/share/flatpakx" "/var/lib/appmage/users/1000/data/flatpak/y"')


class MountTableTests(unittest.TestCase):
    """homed's directory homes are bind mounts of /home on the same file system."""

    def test_a_same_device_bind_mount_counts_as_mounted(self):
        with tempfile.TemporaryDirectory() as tmp:
            table = pathlib.Path(tmp) / "mountinfo"
            table.write_text(
                "29 1 0:30 /root / rw,noatime - btrfs /dev/vda4 rw,subvol=/root\n"
                "88 29 0:30 /home/hdtest-new.homedir /home/hdtest-new rw,nosuid shared:5 - btrfs /dev/vda4 rw\n"
                "89 29 0:30 /home/a\\040b.homedir /home/a\\040b rw - btrfs /dev/vda4 rw\n",
                encoding="utf-8")
            self.assertTrue(ud.is_mount_point("/home/hdtest-new", mountinfo=table))
            self.assertTrue(ud.is_mount_point("/home/hdtest-new/", mountinfo=table))
            self.assertTrue(ud.is_mount_point("/home/a b", mountinfo=table))
            self.assertFalse(ud.is_mount_point("/home/other", mountinfo=table))
            self.assertFalse(ud.is_mount_point("/home", mountinfo=table))

    def test_the_default_check_reads_the_mount_table(self):
        self.assertIs(ud.Env().ismount, ud.is_mount_point)


if __name__ == "__main__":
    unittest.main()
